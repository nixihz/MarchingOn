import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { configuredModel, loadRole } from './codex-adapter.mjs';
import { evaluationSuite } from './evaluation-cases.mjs';
import { AppError } from './errors.mjs';

const hash = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
export const CLAUDE_REVIEW_CAPABILITY_ID = 'plan-review-claude';
const definitions = [
  { id: 'task-analysis', name: '任务分析', role: 'analyst', kind: 'agent', executionMode: 'analysis-only', description: '使用真实分析宿主核对目标、证据与实施依赖。', skillPath: '../skills/task-analysis/SKILL.md' },
  { id: 'plan-review', name: '独立方案检查', role: 'reviewer', kind: 'agent', executionMode: 'analysis-only', description: '使用真实分析宿主独立检查同一输入中的方案。', skillPath: '../skills/plan-review/SKILL.md' },
  { id: CLAUDE_REVIEW_CAPABILITY_ID, name: '独立方案检查 · Claude Code 试点', role: 'reviewer', kind: 'agent', executionMode: 'analysis-only', pilotOnly: true, description: '复用同一方案检查 Skill、固定案例和评分标准；仅进行本机试点评测，不可作为模板能力启用。', skillPath: '../skills/plan-review/SKILL.md' },
  { id: 'marchingon-engineering-loop', name: '研发闭环方法', role: null, kind: 'workflow-skill', executionMode: 'manual-only', description: '登记工程闭环方法；当前分析宿主不执行其工程工具。', skillPath: '../../../.agents/skills/marchingon/references/engineering.md' },
  { id: 'marchingon-release-delivery', name: '发布交付方法', role: null, kind: 'workflow-skill', executionMode: 'manual-only', description: '登记发布核对方法；不能以分析评测授予真实发布能力。', skillPath: '../../../.agents/skills/marchingon/references/release.md' },
  { id: 'marchingon-feedback-loop', name: '反馈返修方法', role: null, kind: 'workflow-skill', executionMode: 'manual-only', description: '登记反馈闭环方法；实际复现和修复仍由原模块提供证据。', skillPath: '../../../.agents/skills/marchingon/references/feedback.md' },
];

export const evaluationDefinitions = () => definitions.map(({ skillPath, ...item }) => ({ ...item }));
export const workflowMethods = () => definitions.filter(item => item.executionMode === 'manual-only')
  .map(({ id, name, skillPath }) => ({ id, name, path: fileURLToPath(new URL(skillPath, import.meta.url)) }));

export async function currentEvaluationProfile(capabilityId, adapter, { reviewAdapter } = {}) {
  const definition = definitions.find(item => item.id === capabilityId);
  if (!definition) throw new AppError(404, 'capability_not_found', '没有登记这项能力。');
  const { skillPath, ...capability } = definition;
  const loaded = definition.role ? await loadRole(definition.role) : null;
  const content = loaded?.content ?? await readFile(fileURLToPath(new URL(skillPath, import.meta.url)), 'utf8');
  const skillVersion = loaded?.skillVersion ?? `${definition.id}@sha256:${hash(content)}`;
  const skill = { content, sha256: hash(content), version: skillVersion };
  if (definition.pilotOnly && !reviewAdapter) throw new AppError(409, 'pilot_disabled', '本机未开启 Claude Code 独立方案检查试点。');
  const runtime = definition.pilotOnly ? await reviewAdapter.profile() : null;
  const host = runtime ? null : (await adapter.capabilities()).host;
  const model = runtime ? runtime.model : definition.role ? await configuredModel() : null;
  const adapterSha256 = runtime ? runtime.adapterFingerprint : hash(await readFile(new URL('./codex-adapter.mjs', import.meta.url)));
  const schemaSha256 = hash(await readFile(new URL('./analysis-schema.json', import.meta.url)));
  const suite = evaluationSuite(definition.role);
  const runtimeSha256 = hash(await Promise.all(['evaluation-catalog.mjs', 'evaluation-cases.mjs', 'evaluation-manager.mjs', 'evaluation-store.mjs']
    .map(async path => hash(await readFile(new URL(path, import.meta.url))))));
  const identity = {
    capabilityId, role: definition.role, executionMode: definition.executionMode, skillVersion,
    skillSha256: skill.sha256, adapterSha256, schemaSha256, runtimeSha256,
    hostProfile: runtime?.hostProfile ?? 'codex-analysis-v2', hostVersion: runtime ? runtime.host.version : host.version,
    ...(runtime ? { hostId: runtime.host.id, hostFingerprint: runtime.fingerprint } : {}),
    model, suiteDigest: suite?.digest ?? null,
  };
  return { capability, skill, suite, profile: { ...identity, profileDigest: hash(identity) },
    available: runtime ? runtime.available && Boolean(model) : definition.executionMode === 'analysis-only' && host.executionEnabled && Boolean(model),
    availabilityMessage: runtime ? runtime.message : definition.executionMode === 'manual-only'
      ? '仅登记工作方法，当前没有自动执行和评测适配。'
      : !model ? '未显式固定模型，不能建立可重查的评测版本。' : host.message };
}
