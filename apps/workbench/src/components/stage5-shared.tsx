import { ApiError } from '../api';
import { Source } from './shared';
import type { SignalEvidence } from '../types';

const labels: Record<string, string> = {
  exact: '身份链已核实', candidate: '候选关联', unresolved: '尚未关联',
  'manual-feedback': '人工反馈', health: '固定健康回读', log: '日志观测', metric: '指标观测', alert: '告警观测',
  'real-observation': '实际观测', synthetic: '合成场景', 'local-rehearsal': '本机演练',
  local: '本机', test: '测试环境', production: '生产环境', 'external-report': '外部执行报告', collector: '固定采集器',
  open: '待处理', resolved: '技术处理已有依据', reproduction: '旧版场景复现', 'repair-validation': '新版本场景复验',
  'effect-readback': '当前结果回读', reproduced: '已复现', 'not-reproduced': '未复现', passed: '通过',
  failed: '失败', unknown: '未知', unavailable: '暂不可用', ok: '已读取', succeeded: '成功',
  queued: '等待中', running: '执行中', cancelled: '已取消', blocked: '受阻', pending: '待执行',
  held: '占用中', released: '已释放', interrupted: '已中断',
  reported: '人工已登记', 'machine-observation': '机器观测', 'kubernetes-runtime': '云端运行观测',
  'browser-execution': '本机浏览器实测',
  ready: '已固定，待执行',
};

export const factLabel = (value: string | null | undefined) => value ? labels[value] || value : '未知';
export const stage5Error = (cause: unknown) => cause instanceof Error ? cause.message : '请求未完成，请核对原记录。';
export const unknownResponse = (cause: unknown) => cause instanceof ApiError
  && (cause.status === 0 || cause.status >= 500 || cause.code === 'INVALID_RESPONSE');

export function FactStatus({ state }: { state: string | null | undefined }) {
  const tone = ['passed', 'succeeded', 'ok'].includes(state || '') ? 'pass'
    : state === 'failed' ? 'fail' : 'unverified';
  return <span className={`result result-${tone}`}>{factLabel(state)}</span>;
}

export function EvidenceReferences({ evidence }: { evidence: SignalEvidence[] }) {
  return <ul className="investigation-evidence">{evidence.map((item, index) => <li key={`${item.reference}-${index}`}>
    <Source value={item.reference} /><code>{item.sha256 || '未提供指纹'}</code>
  </li>)}</ul>;
}

export function Facts({ facts }: { facts: Record<string, unknown> }) {
  const names: Record<string, string> = {
    viewportWidth: '视口宽度', scrollWidth: '内容宽度', clientWidth: '布局宽度', httpStatus: 'HTTP 状态',
    revisionId: '成果版本', artifactDigest: '产物指纹', available: '当前可访问',
  };
  return <dl className="engineering-facts">{Object.entries(facts).map(([key, value]) => <div key={key}>
    <dt>{names[key] || key}</dt><dd>{typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? String(value) : value === null ? '未知' : JSON.stringify(value)}</dd>
  </div>)}</dl>;
}

export function loadSaved<T>(key: string): T | null {
  try { return JSON.parse(sessionStorage.getItem(key) || 'null') as T | null; } catch { return null; }
}

export function clearSaved(key: string) {
  try { sessionStorage.removeItem(key); } catch {
    // 服务端已确认记录后，浏览器缓存清理失败不能否认实际回执。
  }
}
