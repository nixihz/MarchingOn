import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { CLAUDE_REVIEW_HOST_PROFILE, createClaudeReviewAdapter } from '../server/claude-review-adapter.mjs';
import { loadRole, RunFailure } from '../server/codex-adapter.mjs';

const model = 'claude-sonnet-4-6';
const dummyKey = 'fixture-explicit-anthropic-key';
const valid = { summary: '检查完成', findings: [{ severity: 'warning', detail: '未说明回归依据。', sourceIds: ['task', 'analysis', 'source-one'] }], nextSteps: [], limitations: [] };
const parentResult = { summary: '指定的原分析', findings: [], nextSteps: [], limitations: [] };
const bundle = {
  id: 'bundle-fixture', digest: 'digest-fixture', taskSnapshot: { goal: '核对实施方案' }, warnings: ['冻结缺口'],
  sources: [{ id: 'source-one', title: '来源一', sha256: 'hash-fixture', content: '冻结的材料', path: '/not/exposed' }],
};
const baseInput = { role: 'reviewer', bundle, parentResult };
const schema = JSON.parse(await readFile(new URL('../server/analysis-schema.json', import.meta.url), 'utf8'));
const isFailure = code => error => error instanceof RunFailure && error.code === code;

async function temp(t) {
  const root = await mkdtemp(join(tmpdir(), 'marchingon-review-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

// Spawn a real local subprocess, but never read any credentials or contact any service.
async function fakeCli({ behavior, evidenceFile, result, version }) {
  const { appendFileSync } = await import('node:fs');
  const args = process.argv.slice(2);
  const evidence = { args, env: process.env, cwd: process.cwd() };
  if (args.includes('--version')) {
    appendFileSync(evidenceFile, `${JSON.stringify(evidence)}\n`);
    console.log(`${version} (Claude Code)`);
    return;
  }
  const parts = [];
  for await (const part of process.stdin) parts.push(part);
  appendFileSync(evidenceFile, `${JSON.stringify({ ...evidence, input: Buffer.concat(parts).toString('utf8') })}\n`);
  const send = event => console.log(JSON.stringify({ session_id: 'fixture-session', ...event }));
  const model = args[args.indexOf('--model') + 1];
  const auth = process.env.ANTHROPIC_API_KEY;
  send({ type: 'system', subtype: 'init', cwd: process.cwd(), model: behavior === 'wrong_model' ? 'claude-other-model' : model,
    claude_code_version: version, apiKeySource: behavior === 'wrong_auth' ? 'oauth' : 'ANTHROPIC_API_KEY', permissionMode: 'dontAsk',
    additional_directories: [], skills: [], slash_commands: [], tools: behavior === 'tool' ? ['Read'] : ['StructuredOutput'],
    mcp_servers: behavior === 'mcp' ? [{ name: 'unexpected-mcp' }] : [],
    plugins: behavior === 'plugin' ? [{ name: 'outside', path: '/not/exposed' }] : [],
  });
  if (behavior === 'hang') { setInterval(() => {}, 1000); return; }
  if (behavior === 'large_stderr') { process.stderr.write('x'.repeat(15000)); return; }
  if (behavior === 'bad_utf8') { process.stdout.write(Buffer.from([0xff])); return; }
  if (behavior === 'host_exit') { process.stderr.write(`timeout: ${auth}`); process.exitCode = 1; return; }
  if (behavior === 'auth_error') {
    send({ type: 'result', subtype: 'error_during_execution', is_error: true, api_error_status: 401, errors: [auth] });
    process.exitCode = 1;
    return;
  }
  send({ type: 'assistant', message: { model, content: [{ type: 'tool_use', id: 'output-only', name: behavior === 'tool_call' ? 'Bash' : 'StructuredOutput' }] } });
  send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'output-only' }] } });
  send({ type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', stop_reason: behavior === 'unfinished' ? 'max_tokens' : 'tool_use',
    result: JSON.stringify(result), permission_denials: [],
    structured_output: behavior === 'text_only' ? undefined : behavior === 'secret_result' ? { ...result, summary: auth } : result,
    usage: { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 3, output_tokens_details: { thinking_tokens: 2 }, secret: auth },
  });
  if (behavior === 'double_result') send({ type: 'result', subtype: 'success', is_error: false, structured_output: result });
}

async function fixture(t, { behavior = 'success', result = valid, version = '2.1.327', ...options } = {}) {
  const root = await temp(t);
  const evidenceFile = join(root, 'evidence.log');
  const executable = join(root, 'claude');
  await writeFile(executable, `#!${process.execPath}\n(${fakeCli.toString()})(${JSON.stringify({ behavior, evidenceFile, result, version })});\n`, { mode: 0o700 });
  const env = { PATH: root, ANTHROPIC_API_KEY: dummyKey, MARCHINGON_CLAUDE_MODEL: model, ANTHROPIC_BASE_URL: 'https://api.example.invalid/fixture' };
  const observations = async () => (await readFile(evidenceFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  return { adapter: createClaudeReviewAdapter({ env, ...options }), env, executable, observations };
}

function assertPayload(prompt) {
  const [method, data] = prompt.split('\n\nTASK_DATA_JSON\n\n');
  assert.match(method, /plan-review/);
  assert.deepEqual(JSON.parse(data), {
    bundleId: bundle.id, digest: bundle.digest, task: bundle.taskSnapshot, warnings: bundle.warnings, analysis: parentResult,
    sources: bundle.sources.map(({ id, title, sha256, content }) => ({ id, title, sha256, content })),
  });
}

test('exposes only reviewer, requires pinned CLI and explicit API key and model', async t => {
  const { adapter, env, executable, observations } = await fixture(t);
  const options = await adapter.capabilities();
  assert.equal(options.host.id, 'claude-code');
  assert.equal(options.host.version, '2.1.327');
  assert.equal(options.host.installed, true);
  assert.equal(options.host.mode, 'analysis-only');
  assert.equal(options.host.executionEnabled, true);
  assert.deepEqual(options.roles.map(role => role.id), ['reviewer']);
  assert.equal(Object.hasOwn(options.roles[0], 'content'), false);
  assert.equal((await observations())[0].env.ANTHROPIC_API_KEY, undefined, 'discovery does not receive the API key');
  assert.equal((await observations())[0].env.ANTHROPIC_BASE_URL, undefined, 'discovery does not receive the provider URL');
  delete env.ANTHROPIC_API_KEY;
  env.ANTHROPIC_AUTH_TOKEN = 'not-an-explicit-key';
  assert.equal((await adapter.capabilities({ fresh: true })).host.executionEnabled, false);
  assert.equal((await adapter.profile()).available, false);
  await assert.rejects(adapter.run(baseInput), isFailure('host_unavailable'));
  env.ANTHROPIC_API_KEY = dummyKey;
  env.MARCHINGON_CLAUDE_MODEL = 'sonnet';
  env.ANTHROPIC_MODEL = model;
  assert.equal((await adapter.profile()).available, false);
  env.MARCHINGON_CLAUDE_MODEL = model;
  await assert.rejects(adapter.run({ ...baseInput, role: 'analyst' }), isFailure('unknown_role'));
  await assert.rejects(adapter.run({ ...baseInput, parentResult: null }), isFailure('missing_analysis'));
  const newer = await fixture(t, { version: '2.1.328' });
  assert.equal((await newer.adapter.capabilities()).host.installed, true);
  assert.equal((await newer.adapter.profile()).available, false);
  assert.equal((await createClaudeReviewAdapter({ env: { PATH: '' } }).capabilities()).host.installed, false);
  const explicit = await createClaudeReviewAdapter({ executable, env: { ...env, PATH: '' } }).profile();
  assert.equal(explicit.available, true);
  assert.equal(explicit.sources.executable, 'registered-adapter:executable');
});

test('validates routes and carries only opaque runtime identity', async t => {
  const { adapter, env, executable } = await fixture(t);
  const initial = await adapter.profile();
  assert.equal(initial.hostProfile, CLAUDE_REVIEW_HOST_PROFILE);
  assert.equal(initial.model, model);
  assert.match(initial.host.executableFingerprint, /^[a-f0-9]{64}$/);
  assert.match(initial.adapterFingerprint, /^[a-f0-9]{64}$/);
  assert.match(initial.providerFingerprint, /^[a-f0-9]{64}$/);
  assert.match(initial.fingerprint, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(initial).includes(dummyKey));
  assert.ok(!JSON.stringify(initial).includes(env.ANTHROPIC_BASE_URL));
  assert.ok(!JSON.stringify(initial).includes(executable));
  for (const value of ['http://example.invalid', 'ftp://127.0.0.1', 'https://secret@example.invalid', 'https://example.invalid?', 'https://example.invalid/#secret', 'https://example.invalid\\redirect']) {
    env.ANTHROPIC_BASE_URL = value;
    const profile = await adapter.profile();
    assert.equal(profile.available, false, value);
    assert.ok(!profile.message.includes(value));
  }
  env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:6000/fixture';
  const loopback = await adapter.profile();
  assert.ok(loopback.available);
  assert.notEqual(loopback.fingerprint, initial.fingerprint);
  assert.notEqual(loopback.providerFingerprint, initial.providerFingerprint);
  env.ANTHROPIC_BASE_URL += '/';
  assert.equal((await adapter.profile()).fingerprint, loopback.fingerprint);
});

test('uses isolated arguments and environment, preserves frozen review data, and cleans up', async t => {
  const { adapter, env, observations } = await fixture(t);
  const injected = {
    HOME: '/not/exposed/home', CLAUDE_CONFIG_DIR: '/not/exposed/config', XDG_CONFIG_HOME: '/not/exposed/xdg',
    DSH_TOOL_SERVER_URL: 'not inherited', CLAUDE_CODE_OAUTH_TOKEN: 'not inherited', ANTHROPIC_AUTH_TOKEN: 'not inherited',
    ANTHROPIC_CUSTOM_HEADERS: 'not inherited', CLAUDE_CODE_USE_BEDROCK: '1', HTTPS_PROXY: 'not inherited',
    NODE_OPTIONS: '--require=/not/exposed/inject', TMPDIR: '/not/exposed/temp', ANTHROPIC_MODEL: 'not inherited',
  };
  Object.assign(env, injected);
  const profile = await adapter.profile();
  const events = [];
  const { skillVersion } = await loadRole('reviewer');
  const outcome = await adapter.run({ ...baseInput, expectedRuntimeProfile: profile, expectedSkillVersion: skillVersion, onEvent: event => events.push(event) });
  assert.deepEqual(outcome, { result: valid, usage: { input_tokens: 11, cached_input_tokens: 3, output_tokens: 7, reasoning_output_tokens: 2 },
    hostThreadId: 'fixture-session', hostVersion: '2.1.327', skillVersion, runtimeFingerprint: profile.fingerprint });
  assert.deepEqual(events.map(event => event.type), ['host.profile', 'host.started', 'analysis.started', 'analysis.completed']);
  assert.ok(!JSON.stringify(events).includes(dummyKey));
  const evidence = (await observations()).find(observation => observation.input);
  for (const [key, value] of Object.entries(injected)) assert.notEqual(evidence.env[key], value, key);
  assert.deepEqual([evidence.env.ANTHROPIC_API_KEY, evidence.env.ANTHROPIC_BASE_URL], [dummyKey, env.ANTHROPIC_BASE_URL]);
  for (const name of ['--print', '--bare', '--safe-mode', '--restricted', '--strict-mcp-config', '--no-session-persistence', '--no-chrome', '--disable-slash-commands']) assert.ok(evidence.args.includes(name), name);
  const arg = flag => evidence.args[evidence.args.indexOf(flag) + 1];
  assert.equal(arg('--tools'), '');
  assert.equal(arg('--setting-sources'), '');
  assert.equal(arg('--permission-mode'), 'dontAsk');
  assert.equal(arg('--permission-prompts'), 'none');
  assert.equal(arg('--output-format'), 'stream-json');
  assert.equal(arg('--model'), model);
  assert.deepEqual(JSON.parse(arg('--mcp-config')), { mcpServers: {} });
  assert.deepEqual(JSON.parse(arg('--json-schema')), schema);
  assert.ok(!evidence.args.join(' ').includes(dummyKey));
  assertPayload(evidence.input);
  assert.equal(new Set([evidence.cwd, evidence.env.HOME, evidence.env.CLAUDE_CONFIG_DIR, evidence.env.TMPDIR]).size, 4);
  for (const path of [evidence.cwd, evidence.env.HOME, evidence.env.CLAUDE_CONFIG_DIR, evidence.env.TMPDIR]) {
    assert.equal(dirname(path), dirname(evidence.cwd));
    await assert.rejects(access(path), { code: 'ENOENT' });
  }
});

test('fails closed before launch and detects runtime drift even without an expected profile', async t => {
  const { adapter, env, executable, observations } = await fixture(t);
  const profile = await adapter.profile();
  env.MARCHINGON_CLAUDE_MODEL = 'claude-other-model';
  await assert.rejects(adapter.run({ ...baseInput, expectedRuntimeProfile: profile }), isFailure('runtime_changed'));
  env.MARCHINGON_CLAUDE_MODEL = model;
  await assert.rejects(adapter.run({ ...baseInput, expectedSkillVersion: 'old' }), isFailure('skill_changed'));
  const oversized = { ...bundle, sources: [{ ...bundle.sources[0], content: 'x'.repeat(524289) }] };
  await assert.rejects(adapter.run({ ...baseInput, bundle: oversized }), isFailure('input_limit'));
  await assert.rejects(adapter.run({ ...baseInput, onEvent({ type }) {
    if (type === 'host.profile') env.ANTHROPIC_BASE_URL = 'https://other.example.invalid';
  } }), isFailure('runtime_changed'));
  assert.ok((await observations()).every(observation => !observation.input));
  await assert.rejects(adapter.run({ ...baseInput, onEvent({ type }) {
    if (type === 'analysis.started') env.ANTHROPIC_API_KEY = 'fixture-rotated-key';
  } }), isFailure('runtime_changed'));
  await assert.rejects(adapter.run({ ...baseInput, onEvent({ type }) {
    if (type === 'analysis.started') appendFileSync(executable, '\n// New executable bytes.\n');
  } }), isFailure('runtime_changed'));
});

test('fails closed on tools, unverified configuration, malformed or incomplete results, and output bounds', async t => {
  const cases = [
    ['tool', 'unexpected_tool'], ['mcp', 'unexpected_tool'], ['tool_call', 'unexpected_tool'], ['plugin', 'host_configuration'],
    ['wrong_auth', 'host_configuration'], ['wrong_model', 'host_model'], ['text_only', 'invalid_result'], ['unfinished', 'invalid_result'],
    ['double_result', 'invalid_protocol'], ['bad_utf8', 'invalid_protocol'], ['auth_error', 'host_auth'], ['host_exit', 'host_connection'],
    ['secret_result', 'invalid_result'], ['large_stderr', 'output_limit'],
  ];
  for (const [behavior, failure] of cases) {
    await t.test(behavior, async t => {
      const { adapter } = await fixture(t, { behavior, outputLimit: 8192 });
      await assert.rejects(adapter.run(baseInput), error => isFailure(failure)(error) && !error.message.includes(dummyKey));
    });
  }
  await t.test('unknown citation', async t => {
    const { adapter } = await fixture(t, { result: { ...valid, findings: [{ severity: 'info', detail: 'outside', sourceIds: ['not-in-bundle'] }] } });
    await assert.rejects(adapter.run(baseInput), isFailure('invalid_result'));
  });
  await t.test('result size limit', async t => {
    const { adapter } = await fixture(t, { result: { ...valid, nextSteps: Array(50).fill('x'.repeat(3000)) } });
    await assert.rejects(adapter.run(baseInput), isFailure('result_too_large'));
  });
});

test('cancels a running subprocess, enforces timeout and removes isolated data', async t => {
  const preCancelled = new AbortController();
  preCancelled.abort();
  await assert.rejects(createClaudeReviewAdapter({ env: {} }).run({ ...baseInput, signal: preCancelled.signal }), isFailure('cancelled'));
  const { adapter, observations } = await fixture(t, { behavior: 'hang', timeoutMs: 1200 });
  const controller = new AbortController();
  await assert.rejects(adapter.run({ ...baseInput, signal: controller.signal, onEvent({ type }) {
    if (type === 'analysis.started') controller.abort();
  } }), isFailure('cancelled'));
  await assert.rejects(adapter.run(baseInput), isFailure('timeout'));
  for (const { input, cwd } of await observations()) if (input) await assert.rejects(access(cwd), { code: 'ENOENT' });
});

function sendAnthropicResult(res, textModel, result) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', { message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: textModel, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 11, output_tokens: 1 } } });
  send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_fixture', name: 'StructuredOutput', input: {} } });
  send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(result) } });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 7 } });
  send('message_stop', {});
  res.end();
}

test('Claude Code 2.1.327 native run against fake loopback Anthropic (explicit opt-in)', { skip: process.env.MARCHINGON_TEST_NATIVE_CLAUDE !== '1' }, async t => {
  const root = await temp(t);
  const parentConfig = join(root, '.claude');
  await mkdir(parentConfig);
  await writeFile(join(parentConfig, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_MODEL: 'should-not-load' },
    apiKeyHelper: 'echo fixture-helper-must-not-run', permissions: { allow: ['Read', 'Bash'] } }));
  await writeFile(join(root, 'CLAUDE.md'), 'FIXTURE_USER_INSTRUCTIONS_MUST_NOT_LOAD');
  const requests = [];
  let rejectAuth = false;
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    let body;
    try { body = JSON.parse(Buffer.concat(parts)); } catch {}
    requests.push({ url: req.url, headers: req.headers, body });
    if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) return res.writeHead(404).end();
    if (rejectAuth) return res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      type: 'error', error: { type: 'authentication_error', message: `fixture rejected ${dummyKey}` },
    }));
    sendAnthropicResult(res, body?.model, valid);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const adapter = createClaudeReviewAdapter({ timeoutMs: 12000, env: {
    PATH: process.env.PATH, ANTHROPIC_API_KEY: dummyKey, ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    MARCHINGON_CLAUDE_MODEL: model, HOME: root, CLAUDE_CONFIG_DIR: parentConfig, PWD: root,
    ANTHROPIC_AUTH_TOKEN: 'fixture-alternate-auth-not-inherited', ANTHROPIC_CUSTOM_HEADERS: 'X-Fixture-Injection: must-not-load',
    DSH_TOOL_SERVER_URL: 'not inherited', CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_MODEL: 'should-not-load',
  } });
  const profile = await adapter.profile();
  assert.ok(profile.available, profile.message);
  const outcome = await adapter.run({ ...baseInput, expectedRuntimeProfile: profile });
  assert.deepEqual(outcome.result, valid);
  assert.equal(outcome.hostVersion, '2.1.327');
  assert.equal(outcome.runtimeFingerprint, profile.fingerprint);
  assert.ok(requests.length >= 1);
  for (const request of requests) {
    assert.match(request.url, /^\/v1\/messages(?:\?|$)/);
    assert.equal(request.headers['x-api-key'], dummyKey);
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers['x-fixture-injection'], undefined);
    assert.equal(request.body.model, model);
    assert.deepEqual(request.body.tools.map(tool => tool.name), ['StructuredOutput']);
    assert.deepEqual(request.body.tools[0].input_schema, schema);
    assert.ok(!JSON.stringify(request.body).includes('FIXTURE_USER_INSTRUCTIONS_MUST_NOT_LOAD'));
    assertPayload(request.body.messages[0].content[0].text);
  }
  await assert.rejects(access(join(root, '.claude.json')), { code: 'ENOENT' });
  rejectAuth = true;
  await assert.rejects(adapter.run({ ...baseInput, expectedRuntimeProfile: profile }),
    error => isFailure('host_auth')(error) && !error.message.includes(dummyKey));
});
