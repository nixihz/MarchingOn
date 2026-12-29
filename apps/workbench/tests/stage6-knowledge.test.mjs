import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, writeFile, rm, symlink, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContextSources } from '../server/context-sources.mjs';
import { createKnowledgeStore } from '../server/knowledge-store.mjs';
import { createKnowledgeManager } from '../server/knowledge-manager.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'marchingon-knowledge-'));
  const sourcePath = join(root, 'guide.md');
  await writeFile(sourcePath, '已登记的真实资料 v1\n');
  let db = new DatabaseSync(join(root, 'knowledge.sqlite'));
  let clock = new Date('2026-11-16T00:00:00.000Z');
  const contextSources = createContextSources({ projectRoot: root, catalog: [
    { id: 'guide', title: '试点指南', path: 'guide.md', root, origin: 'project' },
    { id: 'missing', title: '待补指南', path: 'missing.md', root, origin: 'project' },
  ] });
  const store = { knowledge: createKnowledgeStore(db), refs: [], listBundleSourceReferences(id) { return this.refs.filter(ref => ref.sourceId === id); } };
  let manager = createKnowledgeManager({ store, contextSources, now: () => clock });
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  return {
    root, sourcePath, store, contextSources,
    get manager() { return manager; },
    setClock(value) { clock = new Date(value); },
    restart() {
      db.close(); db = new DatabaseSync(join(root, 'knowledge.sqlite'));
      store.knowledge = createKnowledgeStore(db);
      manager = createKnowledgeManager({ store, contextSources, now: () => clock });
    },
  };
}

async function approve(f, overrides = {}) {
  const source = (await f.manager.list()).sources.find(item => item.id === 'guide');
  const capture = await f.manager.capture('guide', { version: source.version, requestId: `capture_${source.version}` });
  return f.manager.review('guide', {
    version: capture.source.version, requestId: `review_${capture.source.version}`, observationId: capture.observation.id,
    decision: 'approved', maintainer: '试点维护者声明', reviewer: '本地核查者声明',
    reason: '已对照实际项目入口核对当前内容。', expiresAt: '2026-12-16T00:00:00.000Z', ...overrides,
  });
}

test('来源捕获与评审绑定真实内容，当前来源可供模板精确打包且记录不保存正文', async t => {
  const f = await fixture(t);
  const initial = (await f.manager.list()).sources[0];
  assert.equal(initial.status, 'unreviewed');
  assert.equal(initial.maintainer, null);
  await assert.rejects(f.manager.assertReusable(['guide']), { code: 'knowledge_not_reusable' });
  const approved = await approve(f);
  assert.equal(approved.source.status, 'current');
  assert.equal(approved.review.actorKind, 'local-declaration');
  const bindings = await f.manager.assertReusable(['guide']);
  const sources = await f.manager.snapshotPinned(bindings);
  assert.equal(sources[0].content, await readFile(f.sourcePath, 'utf8'));
  assert.equal(sources[0].sha256, bindings[0].sha256);
  assert.equal(bindings[0].reviewId, approved.review.id);
  const exported = JSON.stringify(f.store.knowledge.exportData());
  assert.equal(exported.includes('已登记的真实资料'), false);
  assert.equal(exported.includes('fingerprint'), false);
});

test('文件实际变化使旧评审和模板失效，旧包影响与任务范围状态分别保留', async t => {
  const f = await fixture(t);
  const approved = await approve(f);
  const bindings = await f.manager.assertReusable(['guide']);
  f.store.refs = [
    { taskId: 'task-a', bundleId: 'bundle-a', bundleCreatedAt: '2026-11-15T00:00:00Z', sourceId: 'guide',
      savedSha256: bindings[0].sha256, path: 'guide.md', scopeStale: false },
    { taskId: 'task-b', bundleId: 'bundle-b', bundleCreatedAt: '2026-11-15T00:00:00Z', sourceId: 'other',
      savedSha256: bindings[0].sha256, path: 'guide.md', scopeStale: true },
  ];
  await writeFile(f.sourcePath, '真实资料已修订 v2\n');
  assert.equal((await f.manager.list()).sources[0].status, 'changed');
  await assert.rejects(f.manager.assertPinned(bindings), { code: 'knowledge_not_reusable' });
  await assert.rejects(f.manager.review('guide', {
    version: approved.source.version, requestId: 'review_stale_hash', observationId: approved.review.observationId,
    decision: 'approved', maintainer: '声明', reviewer: '声明', reason: '试图重用旧指纹', expiresAt: '2026-12-16T00:00:00Z',
  }), { code: 'knowledge_source_changed' });
  const impact = await f.manager.impact('guide');
  assert.equal(impact.references.length, 1);
  assert.equal(impact.references[0].sourceStale, true);
  assert.equal(impact.references[0].scopeStale, false);
  assert.equal(impact.references[0].savedSha256, bindings[0].sha256);
  assert.equal((await f.manager.list()).sources[0].reviews[0].id, approved.review.id);
});

test('来源删除、符号链接与超限文件不可用，不能沿用历史评审冒充可复用知识', async t => {
  const f = await fixture(t);
  await approve(f);
  const bindings = await f.manager.assertReusable(['guide']);
  await rm(f.sourcePath);
  assert.equal((await f.manager.list()).sources[0].status, 'unavailable');
  await writeFile(join(f.root, 'elsewhere.md'), '其他内容');
  await symlink(join(f.root, 'elsewhere.md'), f.sourcePath);
  await assert.rejects(f.manager.assertPinned(bindings), { code: 'knowledge_not_reusable' });
  await rm(f.sourcePath);
  await writeFile(f.sourcePath, 'x'.repeat(65537));
  assert.equal((await f.manager.list()).sources[0].available, false);
  const current = (await f.manager.list()).sources[0];
  const capture = await f.manager.capture('guide', { version: current.version, requestId: 'unavailable_capture' });
  assert.equal(capture.observation.available, false);
  assert.equal(capture.observation.sha256, null);
  await assert.rejects(f.manager.review('guide', {
    version: capture.source.version, requestId: 'unavailable_review', observationId: capture.observation.id,
    decision: 'needs-update', reason: '不能核实内容', reviewer: '本地声明',
  }), { code: 'knowledge_source_unavailable' });
});

test('过期与撤回均阻止新复用，历史评审和来源记录在重启后保留', async t => {
  const f = await fixture(t);
  const approved = await approve(f);
  const bindings = await f.manager.assertReusable(['guide']);
  f.setClock('2026-12-16T00:00:00.000Z');
  assert.equal((await f.manager.list()).sources[0].status, 'expired');
  await assert.rejects(f.manager.assertPinned(bindings), { code: 'knowledge_not_reusable' });
  const withdrawn = await f.manager.review('guide', {
    version: approved.source.version, requestId: 'withdraw_review', observationId: approved.review.observationId,
    decision: 'withdrawn', reason: '维护责任待重新落实。', reviewer: '本地声明',
  });
  assert.equal(withdrawn.source.status, 'withdrawn');
  f.restart();
  const persisted = (await f.manager.list()).sources[0];
  assert.equal(persisted.status, 'withdrawn');
  assert.equal(persisted.reviews.length, 2);
  assert.equal(persisted.reviews[1].id, approved.review.id);
  await assert.rejects(f.manager.assertPinned(bindings), { code: 'knowledge_not_reusable' });
});

test('未知响应重试返回原操作，修订冲突与同请求异内容均不能覆盖记录', async t => {
  const f = await fixture(t);
  const request = { version: 1, requestId: 'capture_retry' };
  const first = await f.manager.capture('guide', request);
  await writeFile(f.sourcePath, '后续内容');
  const retry = await f.manager.capture('guide', request);
  assert.equal(retry.observation.id, first.observation.id);
  assert.equal(retry.reused, true);
  assert.equal(retry.source.observations.length, 1);
  await assert.rejects(f.manager.capture('guide', { version: 1, requestId: 'capture_conflict' }), { code: 'knowledge_version_conflict' });
  await assert.rejects(f.manager.capture('missing', request), { code: 'request_id_conflict' });
  assert.equal((await f.manager.list()).sources[0].version, first.source.version);
});

test('维护建议绑定采集事实，允许登记缺口但不会改写来源或伪造身份', async t => {
  const f = await fixture(t);
  const capture = await f.manager.capture('missing', { version: 1, requestId: 'capture_missing' });
  const proposed = await f.manager.propose('missing', {
    version: capture.source.version, requestId: 'propose_missing', observationId: capture.observation.id,
    kind: 'missing', summary: '缺少项目入口说明。', evidence: '本次固定来源读取失败。',
  });
  assert.equal(proposed.proposal.status, 'open');
  assert.equal(proposed.proposal.proposalKind, 'missing');
  assert.equal(proposed.proposal.sha256, null);
  assert.equal(proposed.source.status, 'unavailable');
  await assert.rejects(readFile(join(f.root, 'missing.md')), { code: 'ENOENT' });
  await assert.rejects(f.manager.propose('missing', {
    version: proposed.source.version, requestId: 'write_arbitrary', observationId: capture.observation.id,
    kind: 'missing', summary: '不能写入', path: '/path/to/workspace/README.md',
  }), { status: 400 });
  await assert.rejects(f.manager.capture('/path/to/workspace/README.md', { version: 1, requestId: 'unknown_path' }), { status: 400 });
});

test('通过必须记录维护者和复核期限，无法伪造认证身份或评审哈希', async t => {
  const f = await fixture(t);
  const capture = await f.manager.capture('guide', { version: 1, requestId: 'capture_validation' });
  const base = {
    version: capture.source.version, requestId: 'review_validation', observationId: capture.observation.id,
    decision: 'approved', reason: '核对内容', reviewer: '本地声明', maintainer: '本地声明', expiresAt: '2026-12-01T00:00:00Z',
  };
  for (const invalid of [
    { ...base, maintainer: '' }, { ...base, expiresAt: undefined }, { ...base, expiresAt: '2020-01-01T00:00:00Z' },
    { ...base, expiresAt: '2026-12-01' }, { ...base, actorKind: 'authenticated' }, { ...base, sha256: 'a'.repeat(64) },
  ]) await assert.rejects(f.manager.review('guide', invalid), { status: 400 });
  assert.equal((await f.manager.list()).sources[0].reviews.length, 0);
});

test('相同内容的新评审仍使旧模板绑定失效，不能把旧复核决定自动升级', async t => {
  const f = await fixture(t);
  const approved = await approve(f);
  const bindings = await f.manager.assertReusable(['guide']);
  const rereview = await f.manager.review('guide', {
    version: approved.source.version, requestId: 'review_again', observationId: approved.review.observationId,
    decision: 'approved', reason: '重新核对并延长复核期。', reviewer: '本地声明', maintainer: '原维护者声明',
    expiresAt: '2027-01-01T00:00:00Z',
  });
  assert.equal(rereview.source.status, 'current');
  assert.equal(rereview.review.sha256, approved.review.sha256);
  await assert.rejects(f.manager.assertPinned(bindings), { code: 'knowledge_binding_changed' });
  const currentBindings = await f.manager.assertReusable(['guide']);
  assert.equal(currentBindings[0].reviewId, rereview.review.id);
});

test('评审成功后发生内容变化或到期，重试原请求仍回读原评审且保留当前失效事实', async t => {
  const f = await fixture(t);
  const capture = await f.manager.capture('guide', { version: 1, requestId: 'capture_old_retry' });
  const payload = { version: capture.source.version, requestId: 'review_old_retry', observationId: capture.observation.id,
    decision: 'approved', reason: '当时核实', reviewer: '本地声明', maintainer: '本地声明', expiresAt: '2026-12-01T00:00:00Z' };
  const reviewed = await f.manager.review('guide', payload);
  f.setClock('2026-12-02T00:00:00Z');
  await writeFile(f.sourcePath, '已经变化');
  const retry = await f.manager.review('guide', payload);
  assert.equal(retry.review.id, reviewed.review.id);
  assert.equal(retry.reused, true);
  assert.equal(retry.source.status, 'changed');
  assert.equal(retry.source.reviews.length, 1);
  await assert.rejects(f.manager.review('guide', { ...payload, reason: '篡改原理由' }), { code: 'request_id_conflict' });
});

test('打包过程中来源漂移会拒绝，不能产出与已冻结知识绑定不同的内容', async t => {
  const f = await fixture(t);
  await approve(f);
  const bindings = await f.manager.assertReusable(['guide']);
  const wrapped = {
    list: () => f.contextSources.list(),
    async snapshot(ids) { await writeFile(f.sourcePath, '打包期间变化'); return f.contextSources.snapshot(ids); },
  };
  const manager = createKnowledgeManager({ store: f.store, contextSources: wrapped, now: () => new Date('2026-11-16T00:00:00Z') });
  await assert.rejects(manager.snapshotPinned(bindings), { code: 'knowledge_binding_changed' });
});

test('异步核查后评审被撤回，同步提交检查拒绝旧绑定且不需要重新等待文件读取', async t => {
  const f = await fixture(t);
  const approved = await approve(f);
  const bindings = await f.manager.assertReusable(['guide']);
  await f.manager.assertPinned(bindings);
  await f.manager.review('guide', {
    version: approved.source.version, requestId: 'withdraw_before_commit', observationId: approved.review.observationId,
    decision: 'withdrawn', reason: '其他操作已撤回评审。', reviewer: '本地声明',
  });
  assert.throws(() => f.manager.assertPinnedState(bindings), { code: 'knowledge_binding_changed' });
});

test('相同内容改登记路径仍使绑定失效，同步检查也重新核实到期边界', async t => {
  const f = await fixture(t);
  await approve(f);
  const bindings = await f.manager.assertReusable(['guide']);
  await writeFile(join(f.root, 'guide-copy.md'), await readFile(f.sourcePath));
  const renamedSources = createContextSources({ projectRoot: f.root, catalog: [
    { id: 'guide', title: '试点指南', path: 'guide-copy.md', root: f.root, origin: 'project' },
  ] });
  const renamed = createKnowledgeManager({ store: f.store, contextSources: renamedSources, now: () => new Date('2026-11-16T00:00:00Z') });
  assert.equal((await renamed.list()).sources[0].status, 'changed');
  await assert.rejects(renamed.assertPinned(bindings), { code: 'knowledge_not_reusable' });
  f.setClock('2026-12-16T00:00:00Z');
  assert.throws(() => f.manager.assertPinnedState(bindings), { code: 'knowledge_binding_changed' });
});
