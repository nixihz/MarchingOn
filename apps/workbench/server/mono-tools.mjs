import * as z from 'zod';

export function registerMonoTools(tool) {
  const project = z.string().trim().min(1).max(200);
  const branch = z.string().regex(/^[\w-]{1,128}$/).optional().describe('知识分支 ID。省略时读取主干；指定时沿用分支版本。');
  const reference = { project, branch, id: z.string().regex(/^[\w-]{1,128}$/), version: z.int().positive() };
  const read = operation => (input, api) => api('/api/mono/' + operation + '?' + new URLSearchParams(input));
  tool('discover_workflows', '仅凭项目名称或 ID 和工作目标发现项目手册及候选流程。核对连接时对照 connection 和客户端实际工具清单，按版本核实原文状态。无需建任务。',
    { project, branch, goal: z.string().trim().min(1).max(1000) }, read('discover'));
  tool('get_workflow', '按发现结果中的流程 ID 和版本读取步骤、人工决定和完成条件。', reference, read('workflow'));
  tool('get_mono_entry', '用手册版本 manualVersion 和条目 ID 核对项目资料及来源。', reference, read('entry'));
}
