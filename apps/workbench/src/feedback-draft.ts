import type { BrowserVerificationReport } from './implementation-api';
import type { ReleaseManifest } from './types';
import { projectArtifact, projectKey } from './project-scope.ts';

export interface BrowserFeedbackDraft {
  schemaVersion: 1;
  taskId: string;
  reportId: string;
  sourceEventId: string;
  occurredAt: string;
  reference: string;
  sha256: string;
  scopeVersion: number;
  scenarioId: BrowserVerificationReport['scenarioId'];
  targetId: string;
  revisionId: string;
  buildOperationId: string;
  sourceDigest: string;
  artifactDigest: string;
  title: string;
  summary: string;
  scenario: string;
  expected: string;
  actual: string;
}

const key = (taskId: string) => projectKey(`marchingon.browser-feedback.v1.${taskId}`);
const reportPath = (taskId: string, reportId: string) =>
  `/api/tasks/${encodeURIComponent(taskId)}/browser-verifications/${encodeURIComponent(reportId)}/artifacts/report.json`;
const digestPattern = /^[a-f0-9]{64}$/;
const scenarioNames = {
  'demo-list-recovery': '列表失败、恢复与空结果',
  'demo-mobile-layout': '390px 手机布局',
};
function fact(value: unknown): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const fields = value as Record<string, unknown>;
    const summary = [
      typeof fields.rowCount === 'number' ? `列表 ${fields.rowCount} 条` : '',
      fields.totalVisible === false ? '总数已隐藏' : fields.total != null ? `总数 ${fields.total}` : '',
      typeof fields.responseStatus === 'number' ? `请求状态 ${fields.responseStatus}` : '',
      typeof fields.viewportWidth === 'number' ? `视口宽度 ${fields.viewportWidth}px` : '',
      typeof fields.clientWidth === 'number' ? `可用宽度 ${fields.clientWidth}px` : '',
      typeof fields.scrollWidth === 'number' ? `内容宽度 ${fields.scrollWidth}px` : '',
      typeof fields.maximumScrollWidth === 'number' ? `内容宽度不超过 ${fields.maximumScrollWidth}px` : '',
    ].filter(Boolean);
    if (summary.length) return summary.join('；');
  }
  return (typeof value === 'string' ? value : JSON.stringify(value)) || '未记录';
}

export async function prepareBrowserFeedbackDraft(
  report: BrowserVerificationReport,
  fetchReport: typeof fetch = fetch,
): Promise<BrowserFeedbackDraft> {
  if (report.evidenceUse.kind !== 'task') throw new Error('此报告用途不能带入任务反馈。');
  const reference = reportPath(report.taskId, report.id);
  const response = await fetchReport(projectArtifact(reference), { cache: 'no-store', redirect: 'error' });
  if (!response.ok) throw new Error('原始浏览器报告读取失败，请刷新报告后重试。');
  const bytes = await response.arrayBuffer();
  const raw = JSON.parse(new TextDecoder().decode(bytes)) as BrowserVerificationReport & { schemaVersion: number; mode: string };
  const identity = ['id', 'taskId', 'scopeVersion', 'targetId', 'revisionId', 'buildOperationId',
    'previewOperationId', 'sourceDigest', 'artifactDigest', 'scenarioId'] as const;
  if ((raw.schemaVersion !== 1 && raw.schemaVersion !== 2) || raw.mode !== 'local-fixture'
    || JSON.stringify(raw.purpose) !== JSON.stringify(report.purpose)
    || identity.some(field => raw[field] !== report[field])
    || raw.status !== 'failed' || raw.outcome !== 'failed' || raw.errorCode
    || !raw.finishedAt || !Number.isFinite(Date.parse(raw.finishedAt))
    || !Array.isArray(raw.checks) || !Array.isArray(raw.screenshots) || !raw.screenshots.length) {
    throw new Error('原始报告与当前记录不一致，或尚未形成完整失败场景，不能带入反馈。');
  }
  const failures = raw.checks.filter(check => check.passed === false);
  if (!failures.length) throw new Error('报告没有失败断言，不能登记为失败场景反馈。');
  const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map(value => value.toString(16).padStart(2, '0')).join('');
  const label = scenarioNames[raw.scenarioId];
  return {
    schemaVersion: 1, taskId: raw.taskId, reportId: raw.id,
    sourceEventId: `browser-report:${raw.id}`, occurredAt: raw.finishedAt,
    reference, sha256, scopeVersion: raw.scopeVersion, scenarioId: raw.scenarioId,
    targetId: raw.targetId, revisionId: raw.revisionId, buildOperationId: raw.buildOperationId,
    sourceDigest: raw.sourceDigest, artifactDigest: raw.artifactDigest,
    title: `本机开发预览反馈：${label}`,
    summary: `本机浏览器实际运行「${label}」，${raw.checks.length} 项断言中 ${failures.length} 项未通过。来源为开发预览，不代表线上故障。`,
    scenario: `本机开发预览 /asset/interfaces · ${label}（${raw.scenarioId}）`,
    expected: failures.map(check => `${check.label}：${fact(check.expected)}`).join('\n').slice(0, 5000),
    actual: failures.map(check => `${check.label}：${fact(check.actual)}`).join('\n').slice(0, 5000),
  };
}

export function saveBrowserFeedbackDraft(draft: BrowserFeedbackDraft) {
  sessionStorage.setItem(key(draft.taskId), JSON.stringify(draft));
}

export function readBrowserFeedbackDraft(taskId: string): BrowserFeedbackDraft | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(key(taskId)) || 'null');
    const textFields = ['reportId', 'sourceEventId', 'occurredAt', 'reference', 'targetId', 'revisionId',
      'buildOperationId', 'title', 'summary', 'scenario', 'expected', 'actual'];
    if (value?.schemaVersion !== 1 || value.taskId !== taskId
      || textFields.some(field => typeof value[field] !== 'string' || !value[field].trim() || value[field].length > 5000)
      || !['demo-list-recovery', 'demo-mobile-layout'].includes(value.scenarioId)
      || !Number.isInteger(value.scopeVersion) || value.scopeVersion < 1
      || !Number.isFinite(Date.parse(value.occurredAt))
      || ['sha256', 'sourceDigest', 'artifactDigest'].some(field => !digestPattern.test(value[field]))
      || value.reference !== reportPath(taskId, value.reportId)
      || value.sourceEventId !== `browser-report:${value.reportId}`) return null;
    return value;
  } catch {
    // 会话缓存只承载草稿，损坏时不能据此填充来源声明。
    return null;
  }
}

export function clearBrowserFeedbackDraft(taskId: string, sourceEventId: string) {
  if (readBrowserFeedbackDraft(taskId)?.sourceEventId !== sourceEventId) return;
  try { sessionStorage.removeItem(key(taskId)); } catch { /* 已保存反馈不因浏览器缓存清理失败而重发。 */ }
}

export function matchesBrowserFeedbackManifest(draft: BrowserFeedbackDraft, manifest: ReleaseManifest) {
  // 发布目标与工程目标属于不同登记表，通过同一成果和构建关联。
  return manifest.taskId === draft.taskId && manifest.scopeVersion === draft.scopeVersion
    && manifest.revisionId === draft.revisionId
    && manifest.buildOperationId === draft.buildOperationId
    && manifest.sourceDigest === draft.sourceDigest && manifest.artifactDigest === draft.artifactDigest;
}
