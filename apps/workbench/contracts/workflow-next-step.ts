export type ImplementationEntry = { kind: 'run'; runId: string } | { kind: 'receipt'; runId?: string };

export type WorkflowStageState = 'done' | 'pending' | 'running' | 'blocked' | 'unknown' | 'available';

type WorkflowStage = {
  id: string;
  state: WorkflowStageState;
  needsDecision?: boolean;
  needsReverification?: boolean;
  implementationEntry?: ImplementationEntry;
};

export function feedbackStageState(input: { unknown: boolean; open: number; staleOpen: number; total: number }) {
  const state: WorkflowStageState = input.unknown ? 'unknown'
    : input.open || input.staleOpen ? 'blocked' : input.total ? 'done' : 'available';
  const label = input.unknown ? '待核实' : input.staleOpen ? '待范围复核'
    : input.open ? '待调查' : input.total ? '已闭环' : '持续观察';
  return { state, label };
}

export function selectWorkflowNextStep<T extends WorkflowStage>(stages: T[]): {
  suggested: T | undefined;
  earlierPending: T[];
} {
  const receipt = stages.find(stage => stage.implementationEntry?.kind === 'receipt');
  const foundation = stages.find(stage => ['goal', 'context'].includes(stage.id) && stage.state !== 'done');
  const decision = stages.find(stage => stage.needsDecision);
  const implementation = stages.find(stage => stage.implementationEntry?.kind === 'run');
  const unknown = stages.find(stage => stage.state === 'unknown');
  const running = [...stages].reverse().find(stage => stage.state === 'running');
  const reverification = stages.find(stage => stage.needsReverification);
  const upstreamBlocked = stages.find(stage => ['plan', 'build', 'verify', 'acceptance'].includes(stage.id) && stage.state === 'blocked');
  const downstreamBlocked = stages.find(stage => stage.state === 'blocked');
  const acceptance = stages.find(stage => stage.id === 'acceptance');
  const verification = stages.find(stage => stage.id === 'verify');
  const readyToVerify = stages.some(stage => ['build', 'acceptance', 'release'].includes(stage.id) && stage.state === 'done');
  const requiredVerification = verification?.state === 'pending' && readyToVerify ? verification : undefined;
  const businessAcceptance = acceptance?.state === 'pending' && verification?.state === 'done'
    ? acceptance : undefined;
  // 下游的真实成果允许接续工作，但不能替早期缺失记录生成完成结论。
  let lastRecordedIndex = -1;
  for (let index = 0; index < stages.length; index += 1) {
    if (stages[index].state === 'done' && !['feedback', 'reuse'].includes(stages[index].id)) lastRecordedIndex = index;
  }
  const continuation = stages.find((stage, index) => index > lastRecordedIndex && stage.state === 'pending');
  const suggested = receipt || foundation || decision || implementation || unknown || running || reverification || upstreamBlocked || requiredVerification
    || businessAcceptance || downstreamBlocked || continuation
    || stages.find(stage => stage.id === 'feedback')
    || stages.find(stage => stage.state === 'available')
    || stages[0];
  const suggestedIndex = suggested ? stages.indexOf(suggested) : -1;
  const earlierPending = stages.filter((stage, index) => index < suggestedIndex && stage.state === 'pending');
  return { suggested, earlierPending };
}
