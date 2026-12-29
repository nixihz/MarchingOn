import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    revision: { type: 'string' },
    'artifact-digest': { type: 'string' },
  },
});
const url = new URL(values.url);
assert.equal(url.hostname, '127.0.0.1', '只验证本机预览地址。');
assert.equal(url.protocol, 'http:', '预览必须使用本机 HTTP。');
assert.ok(!url.username && !url.password, '预览地址不能携带凭据。');
assert.ok(values.revision && values['artifact-digest'], '必须给出预期成果及产物指纹。');
const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
assert.equal(response.status, 200, '预览页面必须可访问。');
assert.equal(response.headers.get('x-marchingon-revision'), values.revision, '成果版本不一致。');
assert.equal(response.headers.get('x-marchingon-artifact-digest'), values['artifact-digest'], '产物指纹不一致。');
assert.match(response.headers.get('content-security-policy'), /connect-src 'self'/, '缺少网络边界。');
assert.match(await response.text(), /MarchingOn 本地预览/, '缺少预览版本说明。');
const healthResponse = await fetch(new URL('/__marchingon/health', url), { redirect: 'error', signal: AbortSignal.timeout(5000) });
const health = await healthResponse.json();
assert.equal(health.status, 'ok', '预览健康状态不正确。');
assert.equal(health.revisionId, values.revision);
assert.equal(health.artifactDigest, values['artifact-digest']);
console.log(JSON.stringify({ checkedAt: new Date().toISOString(), url: url.href, ...health }));
