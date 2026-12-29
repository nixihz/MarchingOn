import { createServer } from 'node:http';
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { demoDemandFixture } from './preview-fixture.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

function safeId(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[^\x21-\x7e]/.test(value)) {
    throw new TypeError(`${label} 必须是不含空白的可打印 ASCII 标识，长度不超过 256。`);
  }
  return value;
}

function inside(root, target) {
  const path = relative(root, target);
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

async function regularDirectory(directory) {
  if (!isAbsolute(directory)) throw new TypeError('preview directory 必须是绝对路径。');
  const root = await realpath(directory);
  const info = await stat(root);
  if (!info.isDirectory()) throw new Error('预览目录不是目录。');
  const index = resolve(root, 'index.html');
  const indexInfo = await stat(index);
  if (!indexInfo.isFile()) throw new Error('预览目录缺少 index.html。');
  if (await realpath(index) !== index) throw new Error('预览入口不能是符号链接。');
  return root;
}

async function snapshotFiles(root) {
  const files = new Map();
  let total = 0;
  async function visit(directory) {
    for (const entry of await readdir(directory)) {
      const path = resolve(directory, entry);
      const info = await lstat(path);
      if (info.isSymbolicLink()) throw new Error('预览产物不能包含符号链接。');
      if (info.isDirectory()) { await visit(path); continue; }
      if (!info.isFile()) throw new Error('预览产物只能包含普通文件。');
      total += info.size;
      if (total > 100 * 1024 * 1024 || files.size >= 10000) throw new Error('预览产物超过大小或文件数量上限。');
      files.set(`/${relative(root, path).replaceAll('\\', '/')}`, await readFile(path));
    }
  }
  await visit(root);
  return files;
}

function snapshotDigest(files) {
  const hash = value => createHash('sha256').update(value).digest('hex');
  const entries = Array.from(files, ([path, data]) => [path.slice(1), hash(data)]);
  return hash(JSON.stringify(entries.sort((a, b) => a[0].localeCompare(b[0]))));
}

function escapeHtml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function addVersionBanner(content, revisionId, artifactDigest, fixture, displayMode) {
  const label = displayMode === 'rehearsal' ? '本地发布演练（非 Shipyard 发布）' : '本地预览';
  const text = `MarchingOn ${label} · 成果 ${revisionId.slice(0, 12)} · 产物 ${artifactDigest.slice(0, 12)}`;
  const detail = fixture === 'demo-demand-list'
    ? ' · 固定测试数据，不连接业务后端。名称输入“业务错误”或“网络错误”复现失败，输入“恢复”重试成功。'
    : ' · 此预览绑定构建快照，不代表业务验收或发布。';
  const banner = `<aside aria-label="预览版本与数据说明" style="position:relative;z-index:2147483647;background:#fff5dd;color:#59431f;padding:8px 14px;font:12px/1.5 system-ui;box-shadow:0 -1px 0 #d8c294">${escapeHtml(text + detail)}</aside>`;
  const html = content.toString('utf8');
  return Buffer.from(html.includes('</body>') ? html.replace('</body>', `${banner}</body>`) : html + banner);
}

function responseHeaders(revisionId, artifactDigest, contentType) {
  return {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'X-MarchingOn-Revision': revisionId,
    'X-MarchingOn-Artifact-Digest': artifactDigest,
  };
}

/**
 * 提供版本绑定的本机静态预览。目录由服务端登记，不接受浏览器传入的路径。
 */
export async function createPreview({ directory, revisionId, artifactDigest, host = '127.0.0.1', port = 0, fixture = null, displayMode = 'preview', assertAuthorized = null } = {}) {
  safeId(revisionId, 'revisionId');
  safeId(artifactDigest, 'artifactDigest');
  if (host !== '127.0.0.1') throw new TypeError('预览只允许绑定 127.0.0.1。');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TypeError('预览端口无效。');
  if (fixture !== null && fixture !== 'demo-demand-list') throw new TypeError('未知的预览数据配置。');
  if (!['preview', 'rehearsal'].includes(displayMode)) throw new TypeError('未知的预览展示范围。');
  const root = await regularDirectory(directory);
  // 固定内存快照避免构建目录后续变化悄悄改变已登记预览。
  const files = await snapshotFiles(root);
  // 核对实际服务的字节，避免归档检查后、读取前变化导致版本头失真。
  if (snapshotDigest(files) !== artifactDigest) throw new Error('预览快照与登记的产物指纹不一致，请重新构建。');
  files.set('/index.html', addVersionBanner(files.get('/index.html'), revisionId, artifactDigest, fixture, displayMode));

  const server = createServer(async (request, response) => {
    const baseHeaders = responseHeaders(revisionId, artifactDigest, 'text/plain; charset=utf-8');
    try {
      const actualPort = server.address()?.port;
      if (request.headers.host !== `${host}:${actualPort}`) {
        response.writeHead(403, baseHeaders);
        return response.end('只允许通过登记的本机预览地址访问。\n');
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { ...baseHeaders, Allow: 'GET, HEAD' });
        return response.end('只支持预览读取。\n');
      }
      const url = new URL(request.url, `http://${host}`);
      let pathname;
      try { pathname = decodeURIComponent(url.pathname); } catch {
        response.writeHead(400, baseHeaders);
        return response.end('页面地址无效。\n');
      }
      if (pathname.includes('\0') || pathname.includes('\\')) {
        response.writeHead(400, baseHeaders);
        return response.end('页面地址无效。\n');
      }
      if (pathname === '/__marchingon/health') {
        const body = JSON.stringify({ status: 'ok', revisionId, artifactDigest, fixture,
          ...(displayMode === 'rehearsal' ? { mode: 'local-rehearsal' } : {}) });
        response.writeHead(200, responseHeaders(revisionId, artifactDigest, 'application/json; charset=utf-8'));
        return response.end(request.method === 'HEAD' ? undefined : body);
      }
      if (pathname.startsWith('/api/')) {
        const result = fixture === 'demo-demand-list' ? demoDemandFixture(url) : null;
        response.writeHead(result?.status ?? 404, responseHeaders(revisionId, artifactDigest, 'application/json; charset=utf-8'));
        return response.end(request.method === 'HEAD' ? undefined : JSON.stringify(result?.body ?? { errors: { details: '未登记这个测试接口。' } }));
      }
      const candidate = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
      if (!inside(root, candidate)) {
        response.writeHead(404, baseHeaders);
        return response.end('找不到这个预览资源。\n');
      }
      const requestedPath = `/${relative(root, candidate).replaceAll('\\', '/')}`;
      const fallback = !extname(requestedPath) && !requestedPath.split('/').some(part => part.startsWith('.'));
      const target = files.has(requestedPath) ? requestedPath : fallback ? '/index.html' : requestedPath;
      const body = files.get(target);
      if (!body) throw new Error('not-file');
      response.writeHead(200, responseHeaders(revisionId, artifactDigest, MIME[extname(target)] ?? 'application/octet-stream'));
      return response.end(request.method === 'HEAD' ? undefined : body);
    } catch {
      response.writeHead(404, baseHeaders);
      response.end('找不到这个预览资源。\n');
    }
  });

  assertAuthorized?.();
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolveListen);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  let closed = false;
  return {
    url: `http://${host}:${actualPort}/`,
    revisionId,
    artifactDigest,
    port: actualPort,
    root,
    health() {
      return { running: !closed, revisionId, artifactDigest, url: `http://${host}:${actualPort}/` };
    },
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      server.closeAllConnections?.();
      return new Promise(resolveClose => server.close(() => resolveClose()));
    },
  };
}
