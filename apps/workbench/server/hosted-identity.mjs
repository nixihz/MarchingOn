import { createPublicKey, verify as verifySignature } from 'node:crypto';
import { AppError } from './errors.mjs';

// 请求头与签名算法由本仓库约定，部署方按同一约定签发逐请求身份令牌。
const identityHeader = 'x-marchingon-identity';
// 只接受非对称签名算法，避免 alg 被改成 none 或 HMAC 后用对称密钥伪造身份。
const algorithms = new Map([
  ['EdDSA', { kty: 'OKP', crv: 'Ed25519', digest: null }],
  ['RS256', { kty: 'RSA', digest: 'sha256' }],
  ['ES256', { kty: 'EC', crv: 'P-256', digest: 'sha256', dsaEncoding: 'ieee-p1363' }],
]);
const keysTtl = 600000;
// 随机 kid 会放大公钥服务压力，未知 kid 只按最小间隔重新拉取。
const refreshInterval = 5000;
// 签发方时钟可能略快，只容忍签发时间略晚于本机，不放宽过期判断。
const clockSkew = 5;

export function hostedIdentityUnavailable() {
  return new AppError(503, 'identity_verification_unavailable', '暂时无法验证托管登录身份，请稍后重试。');
}

function invalidIdentity() {
  return new AppError(401, 'invalid_hosted_identity', '无法确认托管登录身份，请重新登录后重试。');
}

function decodeSegment(segment) {
  try {
    const value = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function readToken(request) {
  const distinct = request.headersDistinct?.[identityHeader];
  const value = Array.isArray(distinct) ? distinct[0] : request.headers?.[identityHeader];
  return typeof value === 'string' ? value : null;
}

function signatureMatches(entry, algorithm, name, signingInput, signature) {
  const { jwk, key } = entry;
  // 公钥声明的用途与算法必须和令牌头一致，否则同一把公钥可被用于其他算法。
  if ((jwk.alg && jwk.alg !== name) || jwk.kty !== algorithm.kty || (algorithm.crv && jwk.crv !== algorithm.crv)) return false;
  try {
    return verifySignature(algorithm.digest, Buffer.from(signingInput), key, Buffer.from(signature, 'base64url'),
      algorithm.dsaEncoding ? { dsaEncoding: algorithm.dsaEncoding } : undefined);
  } catch {
    return false;
  }
}

export function createHostedIdentity(env = process.env) {
  const { MARCHINGON_IDENTITY_ISSUER: issuer, MARCHINGON_IDENTITY_AUDIENCE: audience,
    MARCHINGON_IDENTITY_JWKS_URL: jwksUrl, MARCHINGON_IDENTITY_VERSION: version } = env;
  if (!issuer || audience !== 'marching-on' || !jwksUrl || version !== '1')
    throw new Error('缺少有效的托管身份签名配置。');

  let keys = null;
  let loadedAt = 0;

  async function loadKeys(force = false) {
    if (keys && !force && Date.now() - loadedAt < keysTtl) return keys;
    try {
      const response = await fetch(jwksUrl, {
        redirect: 'error', signal: AbortSignal.timeout(3000), headers: { accept: 'application/json' },
      });
      if (!response.ok) throw new Error('jwks_unavailable');
      const document = await response.json();
      const next = new Map();
      for (const jwk of Array.isArray(document?.keys) ? document.keys : []) {
        if (!jwk || typeof jwk.kid !== 'string' || !jwk.kid || (jwk.use && jwk.use !== 'sig')) continue;
        try { next.set(jwk.kid, { jwk, key: createPublicKey({ key: jwk, format: 'jwk' }) }); }
        catch { /* 单个公钥无法解析时跳过，其余公钥仍可用于验签。 */ }
      }
      if (!next.size) throw new Error('jwks_empty');
      keys = next;
      loadedAt = Date.now();
      return keys;
    } catch {
      // 公钥服务抖动时保留旧公钥，避免轮换期间全部请求失败；从未取到公钥才报告不可用。
      if (keys) return keys;
      throw hostedIdentityUnavailable();
    }
  }

  return {
    issuer,
    async ensureReady() {
      await loadKeys();
    },
    async verify(request) {
      const token = readToken(request);
      const parts = typeof token === 'string' ? token.split('.') : [];
      if (parts.length !== 3) throw invalidIdentity();
      const [headerPart, payloadPart, signaturePart] = parts;
      const header = decodeSegment(headerPart);
      const claims = decodeSegment(payloadPart);
      if (!header || !claims) throw invalidIdentity();
      const algorithm = algorithms.get(header.alg);
      if (!algorithm || header.typ !== 'JWT' || typeof header.kid !== 'string' || !header.kid) throw invalidIdentity();

      let entry = (await loadKeys()).get(header.kid);
      if (!entry) {
        if (Date.now() - loadedAt < refreshInterval) throw invalidIdentity();
        entry = (await loadKeys(true)).get(header.kid);
        if (!entry) throw invalidIdentity();
      }
      if (!signatureMatches(entry, algorithm, header.alg, `${headerPart}.${payloadPart}`, signaturePart)) throw invalidIdentity();

      const now = Math.floor(Date.now() / 1000);
      if (claims.ver !== 1 || claims.iss !== issuer || claims.aud !== audience) throw invalidIdentity();
      if (typeof claims.sub !== 'string' || !claims.sub) throw invalidIdentity();
      // 签名绑定完整的请求目标，不能用已解析的 pathname 替代。
      if (claims.htm !== request.method || claims.target !== request.url) throw invalidIdentity();
      if (!Number.isInteger(claims.iat) || !Number.isInteger(claims.exp) || claims.exp <= now || claims.iat > now + clockSkew)
        throw invalidIdentity();
      if (typeof claims.jti !== 'string' || !claims.jti) throw invalidIdentity();
      if (claims.groups !== undefined && (!Array.isArray(claims.groups) || claims.groups.some(group => typeof group !== 'string')))
        throw invalidIdentity();
      return claims;
    },
  };
}

export function currentUserProfile(identity, issuer) {
  let avatar = null;
  try { avatar = identity.avatar_url ? new URL(identity.avatar_url) : null; } catch { /* 头像地址无效时按无头像处理。 */ }
  // 只请求平台托管的头像，避免在打开工作台时将访问记录发送给外部图片站点。
  const avatarUrl = avatar?.protocol === 'https:' && avatar.origin === issuer && avatar.pathname.startsWith('/api/avatars/')
    ? avatar.href : null;
  return { displayName: identity.display_name, avatarUrl };
}
