const manual = [
  ['product', '产品定义', '目标、用户与完成体验', 'project-product'],
  ['glossary', '领域术语', '统一概念与协作语言', 'project-glossary'],
  ['architecture', '系统架构', '模块边界和版本约定', 'project-architecture'],
  ['repository', '仓库地图', '定位实现、测试和文档', 'project-repository'],
  ['rules', '开发规范', '项目协作与开发约定', 'project-rules'],
  ['decisions', '架构决策', '证据、幂等与配置边界', 'project-decisions'],
  ['design', '界面规范', '布局、色彩与可访问性', 'project-design'],
  ['protocol', '接入指南', '发布和读取项目资料', 'project-mono'],
].map(([id, summary, scope, sourceId]) => ({ id, summary, scope, sourceId }));

function flow(id, title, appliesTo, keywords, inputs, steps, completion) {
  return { id, title, appliesTo, keywords, inputs, completion,
    ...(id === 'analysis' ? { instructions: '先明确用户目标，优先复用已有决定。探索阶段只交付分析。',
      outputFormat: '按目标、依据、方案取舍、验收建议、待确认事项组织结果。',
      notes: '引用项目原文，区分已核实事实与推断。' } : {}),
    steps: steps.map(([instruction, entries, outputs, decisions = []], index) => ({
      id: 'step-' + (index + 1), instruction, entries, outputs, decisions,
      dependsOn: index ? ['step-' + index] : [],
    })) };
}

export const initialPublication = { base: 0, manual, workflows: [
  flow('analysis', '需求分析', '判断需求范围、影响与验收方式', ['需求分析', '分析', '影响', '调研', '评估'], ['用户目标'], [
    ['依据产品定义和术语，说明谁遇到了什么问题，列出尚未确认的前提。', ['product', 'glossary'], ['用户场景与约束']],
    ['对照仓库地图和架构，追踪入口、数据归属、外部工具与受影响的调用方。', ['repository', 'architecture'], ['影响范围与来源']],
    ['给出可观察的验收条件与失败情形。列出需要负责人决定的取舍。', ['decisions'], ['验收建议', '待确认问题'], ['哪些场景纳入本次交付？']],
  ], '交付有来源的影响分析、验收建议与待确认项。'),
  flow('develop', '功能开发', '在外部开发环境实现已明确的目标', ['开发', '实现', '新增', '增加', '功能', '改造'], ['需求与验收条件'], [
    ['核对产品边界和改动入口，写出能从公开接口观察的验收条件。', ['product', 'repository', 'rules'], ['范围和验收清单']],
    ['在外部工作区实现最小改动。涉及界面时按界面规范处理桌面和窄屏。', ['architecture', 'design', 'decisions'], ['变更引用']],
    ['通过正常入口验证成功与失败路径，提供可复核的结果。', ['rules'], ['测试记录', '成果或预览位置'], ['交由负责人判断业务目标是否达成。']],
  ], '变更可定位、验证结果可复核，交给负责人验收。'),
  flow('fix', 'Bug 修复', '复现异常并验证修复', ['修复', '故障', '异常', 'bug', '报错', '排查'], ['异常现象与复现条件'], [
    ['从公开入口复现，记录版本、预期与实际结果。', ['repository'], ['复现步骤']],
    ['定位首次偏离预期的位置，先建立能复现的回归用例，再在外部工具中修复。', ['architecture', 'decisions', 'rules'], ['根因和修改依据']],
    ['对比修复前后的结果，验证相邻路径。', ['rules'], ['回归证据']],
  ], '原问题可复现，修复后同一验证通过。'),
  flow('review', '代码审查', '对照需求与规范检查变更', ['审查', '评审', 'review', '审核'], ['变更范围', '原始需求'], [
    ['核对变更基线、调用入口与原始要求。', ['repository', 'product'], ['审查范围']],
    ['检查错误处理、版本兼容、并发与证据归属，复核缺失的验收场景。', ['rules', 'decisions'], ['问题位置、复现条件与影响']],
  ], '交付按影响排序的发现及尚未验证的风险。'),
  flow('release', '发布检查', '核对外部发布的交接材料', ['发布', '部署', '上线', '回滚'], ['目标环境', '成果版本'], [
    ['确认目标版本、变更范围、验证证据与恢复方案。', ['architecture', 'repository'], ['发布检查清单']],
    ['核对验收结论、批准人和外部系统记录，标明未知项。', ['glossary', 'decisions'], ['交接材料与阻塞项'], ['发布负责人是否已批准指定版本和环境？']],
  ], '交付检查结论。实际发布由有权人员在外部系统操作。'),
] };
