import { isAnalysisFlow } from './workflow-intent.mjs';

export const placeholder = '# 项目说明\n\n请补充本项目的目标、范围与开发约定。已有只读资料可在编辑文档时选择为正文来源。';

export const unmaintained = entry => entry.content?.trim() === placeholder;

export function manualSetup(publication) {
  const pending = publication.entries.filter(unmaintained).map(entry => entry.id);
  const missingAnalysis = !publication.workflows.some(isAnalysisFlow);
  const entries = publication.entries.filter(entry => !unmaintained(entry)).map(entry => entry.id);
  if (!missingAnalysis || !entries.length) return { pending, missingAnalysis };
  let id = 'analysis';
  for (let n = 2; publication.workflows.some(flow => flow.id === id); n++) id = 'analysis-' + n;
  return { pending, missingAnalysis, analysisDraft: {
    id, title: '需求分析', appliesTo: '分析需求影响或回顾已有成果，列出待确认范围',
    keywords: ['分析', '影响', '评估', '回顾', '调研'], inputs: ['需求目标或已有成果'],
    steps: [{ id: 'impact', entries, dependsOn: [], capabilities: [], branches: [],
      instruction: '逐项核对仓库职责和业务规则，追踪受影响的入口与依赖。注明手册条目、版本和来源，缺少依据时先向维护者核实。',
      outputs: ['影响范围与依据', '验收建议与待确认问题'], decisions: ['请负责人确认纳入本次需求的范围和例外情况。'] }],
    completion: '列出有依据的影响和未决问题，交由负责人确认。' } };
}

export async function materialCoverage(store, sources, publication) {
  const initial = store.mono.read(1);
  const used = new Set(publication.entries.map(entry => entry.sourceId));
  const original = new Set(initial.entries.map(entry => entry.sourceId));
  const snapshotId = id => id.slice(0, id.lastIndexOf('-'));
  const initialImports = new Set([...original].filter(Boolean).map(snapshotId));
  const files = (await sources.list()).filter(source => source.id.startsWith('import-'));
  return files.map(({ id, title, path, available, error }) => {
    const included = used.has(id);
    let reason = '后续关联或导入，需编辑手册引用';
    if (!available) reason = error || '来源不可读，请核对权限';
    else if (included) reason = '已引用';
    else if (original.has(id)) reason = '当前版本已不再引用';
    else if (!path.endsWith('.md')) reason = '仅自动纳入 .md 文件';
    else if (initial.entries.length === 20 && initialImports.has(snapshotId(id)))
      reason = '初始化最多纳入 20 份 Markdown';
    return { id, title, included, reason };
  });
}
