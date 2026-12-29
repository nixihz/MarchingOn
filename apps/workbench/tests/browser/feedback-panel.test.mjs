import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../../', import.meta.url));
const entryId = `${root}feedback-panel-browser-entry.jsx`;
const entry = `import React from 'react'; import {createRoot} from 'react-dom/client';
import {FeedbackPanel} from './src/components/FeedbackPanel.tsx'; import {api,ApiError} from './src/api.ts'; import './src/styles.css';
const f=window.fixture; const rootElement=document.getElementById('root');
Object.assign(api, {
  getIncidents:async()=>structuredClone(f.data),
  getEngineering:async()=>structuredClone(f.engineering),
  getReleases:async()=>structuredClone(f.release),
  getTask:async()=>structuredClone(f.task),
  getObservationSources:async()=>[{id:'manual-feedback',name:'人工反馈',kind:'manual-feedback',environment:'local',readOnly:true,limitations:[]}],
  getSignals:async()=>({signals:f.data.signals,associations:f.data.associations}),
  reverifyIncident:async(taskId,incidentId,input)=>{
    f.writes.push({taskId,incidentId,input});
    if(!f.reverification){
      f.task={...f.task,version:f.task.version+1};
      f.incident={...f.incident,scopeVersion:f.task.scopeVersion,stale:false};
      f.reverification={id:'reverification-1',taskId,incidentId,requestId:input.requestId,actor:input.actor,reason:input.reason,
        previousScopeVersion:1,scopeVersion:f.task.scopeVersion,createdAt:'2026-11-19T01:00:00.000Z'};
      f.data={...f.data,incidents:[f.incident],reverifications:[f.reverification]};
      throw new ApiError(0,'NETWORK_ERROR','模拟已提交但响应丢失。');
    }
    return {task:f.task,incident:f.incident,reverification:f.reverification,reused:true};
  }
});
createRoot(rootElement).render(React.createElement(FeedbackPanel,{task:f.task,onTaskUpdated:task=>{f.task=task},onOpenTask:()=>{}}));`;

const originalInvestigation = {
  id: 'old-investigation', incidentId: 'incident-1', taskId: 'task-1', scopeVersion: 1, requestId: 'old-report-001',
  kind: 'reproduction', origin: 'external-report', createdAt: '2026-11-18T01:00:00.000Z',
  revisionId: 'old-revision-123', sourceDigest: 'a'.repeat(64), buildOperationId: 'old-build-123',
  artifactDigest: 'b'.repeat(64), recipeId: 'demo-mobile-390', outcome: 'reproduced',
  facts: { viewportWidth: 390, clientWidth: 390, scrollWidth: 500 },
  evidence: [{ reference: 'old browser report', sha256: 'c'.repeat(64) }], limitations: ['旧范围报告'],
};

test('反馈面板 UI：窄屏按当前范围重新核实，保留旧调查并恢复未知回执', async t => {
  const output = await build({
    root, configFile: false, logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    esbuild: { jsx: 'automatic' },
    plugins: [{
      name: 'feedback-panel-fixture',
      resolveId(source) { if (source === entryId) return entryId; },
      load(source) { if (source === entryId) return entry; },
    }],
    build: { write: false, minify: false, lib: { entry: entryId, formats: ['es'], fileName: 'test' } },
  });
  const chunks = (Array.isArray(output) ? output : [output]).flatMap(result => result.output);
  const script = chunks.find(chunk => chunk.type === 'chunk').code;
  const css = chunks.find(chunk => chunk.fileName.endsWith('.css')).source;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 800 } });
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => t.diagnostic(error.stack));
  const incident = {
    id: 'incident-1', signalId: 'signal-1', associationId: 'association-1', createdAt: '2026-11-18T01:00:00.000Z',
    originTaskId: 'task-1', originRevisionId: 'old-revision-123', originManifestId: 'old-manifest-1',
    originScopeVersion: 1, taskId: 'task-1', route: 'original-task', scopeVersion: 1,
    title: '旧范围反馈', expected: '390px 页面不横溢', actual: '页面宽度超出视口', scenario: '在手机宽度打开列表',
    status: 'open', resolutionRevisionId: null, verificationId: null, repairValidationId: null, resolvedAt: null, stale: true,
  };
  const task = {
    id: 'task-1', projectId: 'project-1', title: '当前任务', goal: '修复移动端列表', acceptance: '390px 页面不横溢',
    owner: 'Builder', source: '', status: 'active', version: 2, scopeVersion: 2,
    createdAt: '2026-11-18T01:00:00.000Z', updatedAt: '2026-11-18T01:00:00.000Z',
    contexts: [], evidence: [], decisions: [], events: [], inspection: null,
  };
  const signal = {
    id: 'signal-1', sourceId: 'manual-feedback', sourceEventId: 'event-1', requestId: 'signal-request-1',
    observedAt: '2026-11-18T01:00:00.000Z', occurredAt: '2026-11-18T01:00:00.000Z',
    kind: 'manual-feedback', environment: 'local-rehearsal', classification: 'real-observation',
    origin: 'external-report', title: '旧范围反馈', summary: '报告记录移动端页面横溢',
    severity: 'warning', state: 'reported', scenario: incident.scenario, expected: incident.expected, actual: incident.actual,
    facts: {}, evidence: [{ reference: 'original report', sha256: 'd'.repeat(64) }], versionHint: {},
    digest: 'e'.repeat(64), limitations: ['外部报告'],
  };
  const fixture = {
    task, incident, data: {
      incidents: [incident], signals: [signal],
      associations: [{ id: 'association-1', signalId: signal.id, createdAt: signal.observedAt, status: 'exact',
        taskId: task.id, manifestId: 'old-manifest-1', revisionId: 'old-revision-123',
        sourceDigest: 'a'.repeat(64), artifactDigest: 'b'.repeat(64), basis: [], limitations: [] }],
      investigations: [originalInvestigation], reverifications: [],
    },
    engineering: { revisions: [], operations: [], feedback: [] },
    release: { manifests: [], links: [], preflights: [], observations: [] }, writes: [],
  };
  await page.route('http://localhost/feedback-fixture', route => route.fulfill({
    contentType: 'text/html', body: '<meta charset="utf-8"><div id="root"></div>',
  }));
  await page.goto('http://localhost/feedback-fixture');
  await page.evaluate(value => { window.fixture = value; }, fixture);
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ type: 'module', content: script });
  await page.getByRole('button', { name: '刷新记录' }).waitFor();
  await page.getByRole('button', { name: '按当前范围重新核实' }).waitFor();
  const reopen = page.getByRole('button', { name: '按当前范围重新核实' });
  const investigation = page.getByRole('article').filter({ hasText: '工作台未托管这次浏览器操作' });
  await page.getByText('范围已变化', { exact: true }).waitFor();
  await investigation.getByText('old-revision-123', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByLabel('重新核实人（本机声明）').fill('Builder');
  await page.getByLabel('为何仍适用于当前范围').fill('当前目标仍包含相同的 390px 页面场景。');
  await reopen.click();
  await page.getByText('原请求回执需要核对').waitFor();
  const evidenceDir = process.env.MARCHINGON_UI_EVIDENCE_DIR;
  if (evidenceDir) await page.screenshot({ path: join(evidenceDir, 'feedback-pending-320.png'), fullPage: true });
  await page.getByRole('button', { name: '核对同一次请求' }).click();
  await page.getByRole('status').filter({ hasText: '已记录范围 2 的重新核实' }).waitFor();
  await page.getByText('查看重新核实历史').click();
  await reopen.waitFor({ state: 'detached' });
  await investigation.getByText('old-revision-123', { exact: true }).waitFor();
  await investigation.getByText('范围 1 · 历史依据', { exact: true }).waitFor();
  await page.getByText('当前结果回读与外部 390px 报告', { exact: true }).click();
  await page.getByLabel('调查动作').selectOption('repair-validation');
  assert.deepEqual(await page.getByLabel('原场景复现依据').locator('option').allTextContents(), ['需要在当前范围登记原版复现']);
  await page.getByText('当前目标仍包含相同的 390px 页面场景。', { exact: true }).waitFor();
  const writes = await page.evaluate(() => window.fixture.writes);
  assert.equal(writes.length, 2);
  const [write, replay] = writes;
  assert.deepEqual(replay, write);
  assert.equal(write.taskId, 'task-1');
  assert.equal(write.incidentId, 'incident-1');
  assert.equal(write.input.version, 2);
  assert.match(write.input.requestId, /^[A-Za-z0-9_-]{8,128}$/);
  assert.equal(write.input.actor, 'Builder');
  assert.equal(write.input.reason, '当前目标仍包含相同的 390px 页面场景。');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  if (evidenceDir) await page.screenshot({ path: join(evidenceDir, 'feedback-recovered-320.png'), fullPage: true });
});
