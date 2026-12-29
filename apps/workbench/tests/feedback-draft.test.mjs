import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  prepareBrowserFeedbackDraft, saveBrowserFeedbackDraft, readBrowserFeedbackDraft,
  clearBrowserFeedbackDraft, matchesBrowserFeedbackManifest,
} from '../src/feedback-draft.ts';

const report = {
  evidenceUse: { kind: 'task', source: 'manual-current' },
  schemaVersion: 1, mode: 'local-fixture', id: 'failed-report', taskId: 'task-1',
  scopeVersion: 2, targetId: 'rehearsal-copy', revisionId: 'old-revision',
  buildOperationId: 'old-build', previewOperationId: 'old-preview',
  sourceDigest: 'a'.repeat(64), artifactDigest: 'b'.repeat(64),
  scenarioId: 'demo-list-recovery', status: 'failed', outcome: 'failed',
  createdAt: '2026-11-16T03:00:00.000Z', startedAt: '2026-11-16T03:00:01.000Z',
  finishedAt: '2026-11-16T03:00:05.123Z', errorCode: null,
  checks: [
    { id: 'initial-list', label: '初始列表', passed: true, expected: '存在记录', actual: { rows: 20 } },
    { id: 'business-error', label: '业务错误后清空旧数据', passed: false, expected: { rowCount: 0, total: '0 或隐藏' }, actual: { rowCount: 20, total: 40, rows: ['原始行内容只留在报告中'] } },
  ],
  screenshots: [{ fileName: '01.png', sha256: 'c'.repeat(64), bytes: 100, label: '业务错误' }],
};
const fetchReport = value => async () => new Response(`${JSON.stringify(value, null, 2)}\n`);

test('反馈草稿使用原始报告字节摘要并保留实际时间、失败事实与版本', async () => {
  const body = `${JSON.stringify(report, null, 2)}\n`;
  const requests = [];
  const draft = await prepareBrowserFeedbackDraft(report, async (url, options) => {
    requests.push({ url, options });
    return new Response(body);
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/tasks/task-1/browser-verifications/failed-report/artifacts/report.json');
  assert.equal(requests[0].options.cache, 'no-store');
  assert.equal(requests[0].options.redirect, 'error');
  assert.equal(draft.sha256, createHash('sha256').update(body).digest('hex'));
  assert.notEqual(draft.sha256, createHash('sha256').update(JSON.stringify(report)).digest('hex'));
  assert.equal(draft.occurredAt, '2026-11-16T03:00:05.123Z');
  assert.equal(draft.expected, '业务错误后清空旧数据：列表 0 条；总数 0 或隐藏');
  assert.equal(draft.actual, '业务错误后清空旧数据：列表 20 条；总数 40');
  assert.equal(draft.actual.includes('原始行内容'), false);
  assert.match(draft.summary, /本机浏览器.*不代表线上故障/);
  assert.equal(draft.sourceEventId, 'browser-report:failed-report');
  assert.equal(draft.revisionId, 'old-revision');
  assert.equal(draft.buildOperationId, 'old-build');
});

test('原始报告漂移、尚未完成或基础设施失败时拒绝生成反馈草稿', async () => {
  for (const changed of [
    { taskId: 'another-task' }, { revisionId: 'new-revision' }, { sourceDigest: 'd'.repeat(64) },
    { artifactDigest: 'e'.repeat(64) }, { buildOperationId: 'new-build' }, { previewOperationId: 'another-preview' },
    { scopeVersion: 3 }, { scenarioId: 'demo-mobile-layout' }, { mode: 'external-report' },
    { status: 'running' }, { outcome: 'passed' }, { errorCode: 'browser_failed' }, { finishedAt: null },
    { screenshots: [] },
  ]) {
    await assert.rejects(prepareBrowserFeedbackDraft(report, fetchReport({ ...report, ...changed })), /不一致|完整失败场景/);
  }
  await assert.rejects(prepareBrowserFeedbackDraft(report, fetchReport({ ...report, checks: [] })), /没有失败断言/);
  await assert.rejects(prepareBrowserFeedbackDraft(report, async () => new Response('', { status: 404 })), /读取失败/);
});

test('草稿只接受同任务内部来源，保存成功只清理同一反馈事件', async () => {
  const storage = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: key => storage.get(key) || null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } });
  try {
    const draft = await prepareBrowserFeedbackDraft(report, fetchReport(report));
    saveBrowserFeedbackDraft(draft);
    assert.equal(readBrowserFeedbackDraft('task-1').reportId, 'failed-report');
    assert.equal(readBrowserFeedbackDraft('another-task'), null);
    clearBrowserFeedbackDraft('task-1', 'unrelated-event');
    assert.ok(readBrowserFeedbackDraft('task-1'));
    for (const change of [
      { taskId: 'another-task' }, { reference: 'https://example.com/report.json' },
      { reference: 'javascript:alert(1)' }, { sourceEventId: 'fabricated-source' },
      { sha256: 'invalid' }, { sourceDigest: null }, { occurredAt: 'unknown' },
    ]) {
      storage.set('marchingon.browser-feedback.v1.task-1', JSON.stringify({ ...draft, ...change }));
      assert.equal(readBrowserFeedbackDraft('task-1'), null);
    }
    saveBrowserFeedbackDraft(draft);
    clearBrowserFeedbackDraft('task-1', draft.sourceEventId);
    assert.equal(readBrowserFeedbackDraft('task-1'), null);
  } finally {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else delete globalThis.sessionStorage;
  }
});

test('清单候选按同一任务、范围、成果、构建及两个指纹匹配，工程与发布目标分别保留', async () => {
  const draft = await prepareBrowserFeedbackDraft(report, fetchReport(report));
  const manifest = {
    taskId: 'task-1', scopeVersion: 2, targetId: 'local-release-target',
    revisionId: 'old-revision', buildOperationId: 'old-build',
    sourceDigest: 'a'.repeat(64), artifactDigest: 'b'.repeat(64), stale: true,
  };
  assert.equal(matchesBrowserFeedbackManifest(draft, manifest), true);
  for (const change of [
    { taskId: 'another-task' }, { scopeVersion: 3 },
    { revisionId: 'new-revision' }, { buildOperationId: 'new-build' },
    { sourceDigest: 'd'.repeat(64) }, { artifactDigest: 'e'.repeat(64) },
  ]) assert.equal(matchesBrowserFeedbackManifest(draft, { ...manifest, ...change }), false);
});


test('证明与不可用报告不能产生反馈草稿，下载用途变化也不能带入', async () => {
  for (const evidenceUse of [
    { kind: 'proof', candidateId: 'candidate', proofId: 'proof', side: 'broken' },
    { kind: 'unusable', reason: '未知用途' },
  ]) await assert.rejects(prepareBrowserFeedbackDraft({ ...report, evidenceUse }, fetchReport(report)), /用途不能/);
  for (const purpose of [null, { kind: 'future-use' }, { kind: 'check-proof', candidateId: 'candidate', proofId: 'proof', side: 'broken' }])
    await assert.rejects(prepareBrowserFeedbackDraft(report, fetchReport({ ...report, purpose })), /不一致/);
});
