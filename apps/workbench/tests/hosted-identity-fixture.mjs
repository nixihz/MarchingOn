import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.mjs';
import { createContextSources } from '../server/context-sources.mjs';
import { createContextRetrieval } from '../server/project-context.mjs';
import { createContextAssemblyManager } from '../server/context-assembly-manager.mjs';
import { createKnowledgeManager } from '../server/knowledge-manager.mjs';
import { createProjectSetupManager } from '../server/project-setup-manager.mjs';
import { createHostedIdentity } from '../server/hosted-identity.mjs';
import { openStore } from '../server/store.mjs';

export const issuer = 'https://apps.example.com';
export const hostedOrigin = 'https://marching-on.example.com';
export const avatarUrl = `${issuer}/api/avatars/test.png?v=1`;
const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64url');

async function loopback(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise(done => server.close(done));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

export async function start(t, { hosted = true, publishKeys = () => true, distDir, enableProjectImports = false, enableRootKnowledge = false, volume, projectRoot, accessConfig, mcpGroups, legacyOwnerActor, teamBootstrapSubject } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const kid = 'test-signing-key';
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'EdDSA' };
  const jwks = await loopback(t, createServer((_, res) => {
    res.writeHead(publishKeys() ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ keys: [jwk] }));
  }));
  const root = await mkdtemp(join(tmpdir(), 'marchingon-profile-'));
  const dbPath = join(volume ?? root, 'workbench.sqlite');
  const store = openStore({ projectRoot: projectRoot ?? root, dbPath, accessConfig });
  const env = { MARCHINGON_IDENTITY_ISSUER: issuer, MARCHINGON_IDENTITY_AUDIENCE: 'marching-on',
    MARCHINGON_IDENTITY_JWKS_URL: `${jwks}/.well-known/jwks.json`, MARCHINGON_IDENTITY_VERSION: '1' };
  const projectSetupManager = enableProjectImports ? createProjectSetupManager({ store, registry: { list: () => [] } }) : null;
  const contextSources = enableProjectImports || enableRootKnowledge ? createContextSources({ projectRoot: root, catalog: [],
    ...(enableRootKnowledge && { knowledge: store.knowledge }) }) : undefined;
  const knowledgeManager = enableRootKnowledge ? createKnowledgeManager({ store, contextSources }) : undefined;
  const contextAssemblyManager = enableProjectImports ? createContextAssemblyManager({ store, contextSources, projectSetupManager,
    retrieval: createContextRetrieval({ targets: [], projectImports: store.projectImports }) }) : null;
  const app = createApp({ store, mcpGroups, legacyOwnerActor, teamBootstrapSubject, distDir: distDir ?? root, contextSources, contextAssemblyManager, projectSetupManager, knowledgeManager,
    ...(hosted ? { hostedOrigin, hostedIdentity: createHostedIdentity(env) } : {}),
  });
  const origin = await loopback(t, app);
  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    app.closeAllConnections();
    if (app.listening) await new Promise(done => app.close(done));
    store.close();
  }
  t.after(async () => { await stop(); await rm(root, { recursive: true, force: true }); });
  function signed(target, claims = {}) {
    const iat = Math.floor(Date.now() / 1000);
    const body = encoded({ ver: 1, iss: issuer, aud: 'marching-on', sub: 'hosted-user:733fcb24-fc26-5706-9e57-88d36271eff7',
      username: 'fixture', email: 'fixture@example.test', display_name: '平台测试用户', avatar_url: avatarUrl,
      groups: ['fixture-group'], htm: 'GET', target, iat, exp: iat + 60, jti: 'test-request', ...claims });
    const signingInput = `${encoded({ alg: 'EdDSA', typ: 'JWT', kid })}.${body}`;
    return `${signingInput}.${sign(null, Buffer.from(signingInput), privateKey).toString('base64url')}`;
  }
  return { url: path => `${origin}${path}`, projectId: store.project.id, signed, dbPath, root, store, stop };
}

export const headersFor = token => ({ 'x-marchingon-identity': token });
