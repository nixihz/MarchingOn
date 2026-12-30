const analysis = /分析|探索|调研|评估|复盘|回顾|梳理|走查|盘点|值不值得|是否值得|如何创新|如何继续推进|牵扯到|影响哪些|有什么影响|怎么推进|缺少什么功能|还缺|还有哪些问题|只看影响|有何遗漏|有何不足|还有什么问题|查漏补缺/u;
const noDevelopment = /(?:先别|暂不|不要|先不|无需|不急着|不用|别)(?:开始|直接)?(?:开发|实现|动手|写代码|改代码|实施)/u;
const past = /(?:刚才?|已经?|之前|刚刚|上次|此前|最近)(?:完成的?)?(?:实现|开发|新增|改造|修复)(?:了|过)?的?/gu;
const strip = text => text.replace(/^(?:请|帮我|先|麻烦|直接|马上|一下|\s)+/u, '');

export function isAnalysisFlow(flow) {
  return /分析|探索|调研|评估|复盘|回顾/u.test(flow.title)
    || (!/开发|修复/u.test(flow.title) && /分析影响|评估影响|判断需求范围/u.test(flow.appliesTo));
}

function choose(workflows, clause) {
  const intent = strip(clause.replace(past, ''));
  if (/^(?:别|暂不|不要|不必|无需|不用)(?:再)?(?:分析|评估|调研|回顾|修复)/u.test(intent))
    return { candidates: [] };
  const matches = workflows.map(({ id, title, appliesTo, version, keywords }) => {
    const terms = [...new Set(keywords.map(term => term.toLowerCase()))];
    return { id, title, appliesTo, version, matched: terms.filter(term => intent.includes(term)) };
  });
  const named = matches.filter(flow => intent.startsWith(flow.title.toLowerCase()));
  if (named.length) return { candidates: named };
  const leading = matches.filter(flow => flow.matched.some(term => intent.startsWith(term)));
  const exploring = analysis.test(intent)
    || (intent !== strip(clause) && /看看|问题|遗漏|检查|核对|缺口|跑一遍/u.test(intent));
  const fixing = /^(?:修好|修复|修正|解决)/u.test(intent);
  const development = /^(?:实现|开发|实施|改造|写代码)/u.test(intent);
  let pool = leading.length ? leading : matches;
  let action;
  if ((exploring && !fixing && !development) || noDevelopment.test(clause)) {
    action = '分析';
    pool = matches.filter(isAnalysisFlow);
  } else if (fixing && !leading.length) {
    action = '修复';
    pool = matches.filter(flow => /修复|修正/u.test(flow.title));
  } else if (development && !leading.length) {
    action = '开发';
    pool = matches.filter(flow => /开发|实施/u.test(flow.title));
  }
  if (action) for (const flow of pool) flow.matched.push(action + '意图');
  const best = Math.max(...pool.map(flow => flow.matched.length));
  const candidates = pool.filter(flow => best > 0 && flow.matched.length === best);
  return { candidates, action };
}

export function selectWorkflows(workflows, goal) {
  const [first, later] = goal.split(/然后|之后再|接着再|[，,。；;\s]*再(?=开发|实现|修复|分析|评估|实施|上线)/u, 2);
  const parts = first.split(/还是|或者|或是|同时|并且|[或并和、，,](?=(?:直接)?(?:分析|开发|实现|评估|修复|实施))/u);
  const choices = parts.map(part => choose(workflows, part));
  const candidates = [...new Map(choices.flatMap(item => item.candidates).map(flow => [flow.id, flow])).values()];
  const missing = choices.find(item => item.action && !item.candidates.length);
  if (missing) return { candidates: [], status: 'no_match', reason: '项目缺少适用的' + missing.action + '流程，请联系维护者补充。' };
  if (!candidates.length) return { candidates, status: 'no_match', reason: '未匹配流程，请核对目标或补充流程关键词。' };
  if (candidates.length > 1) return { candidates, status: 'ambiguous', reason: '有多个适用流程，请确认顺序或选择一项。' };
  return { candidates, status: 'matched', reason: later ? '先按「' + candidates[0].title + '」处理，后续阶段另行确认。'
    : '根据本次目标匹配「' + candidates[0].title + '」。' };
}
