import test from 'node:test';
import assert from 'node:assert/strict';
import { feedbackStageState, selectWorkflowNextStep } from '../contracts/workflow-next-step.ts';

function stages(overrides = {}) {
  const states = {
    goal: 'done', context: 'done', plan: 'pending', build: 'pending',
    verify: 'pending', acceptance: 'pending', release: 'pending', feedback: 'available', reuse: 'available',
    ...overrides,
  };
  return Object.entries(states).map(([id, state]) => ({ id, state }));
}

test('已有交付回读时继续观察反馈，同时保留新上下文缺少的方案记录', () => {
  const input = stages({ build: 'done', verify: 'done', acceptance: 'done', release: 'done' });
  const result = selectWorkflowNextStep(input);
  assert.equal(result.suggested.id, 'feedback');
  assert.deepEqual(result.earlierPending.map(stage => stage.id), ['plan']);
  assert.equal(input.find(stage => stage.id === 'plan').state, 'pending');
});

test('当前回归失败和浏览器运行优先于早期未补齐的方案', () => {
  const failed = selectWorkflowNextStep(stages({ build: 'blocked' }));
  assert.equal(failed.suggested.id, 'build');
  assert.deepEqual(failed.earlierPending.map(stage => stage.id), ['plan']);
  const running = selectWorkflowNextStep(stages({ build: 'done', verify: 'running' }));
  assert.equal(running.suggested.id, 'verify');
});

test('并行运行和既有交付不能遮住待作出的业务决定', () => {
  const input = stages({ plan: 'running', build: 'running', release: 'done' });
  input.find(stage => stage.id === 'plan').needsDecision = true;
  const result = selectWorkflowNextStep(input);
  assert.equal(result.suggested.id, 'plan');
  assert.equal(result.suggested.state, 'running');
});

test('目标和上下文缺失时，保留后续成果但先修复基础缺口', () => {
  for (const id of ['goal', 'context']) {
    const input = stages({ plan: 'done', build: 'done', verify: 'done', release: 'done', [id]: 'pending' });
    const result = selectWorkflowNextStep(input);
    assert.equal(result.suggested.id, id);
    assert.equal(input.find(stage => stage.id === 'release').state, 'done');
    assert.deepEqual(result.earlierPending, []);
  }
});

test('读取未知不会被已有成功记录或正在运行的操作跳过', () => {
  for (const id of ['context', 'plan', 'verify', 'release', 'feedback']) {
    const input = stages({ plan: 'done', build: 'running', verify: 'done', release: 'done', [id]: 'unknown' });
    const result = selectWorkflowNextStep(input);
    assert.equal(result.suggested.id, id);
    assert.equal(result.suggested.state, 'unknown');
  }
});

test('首次任务按顺序推进，已有预览后直接进入场景验证', () => {
  assert.equal(selectWorkflowNextStep(stages()).suggested.id, 'plan');
  const previewReady = selectWorkflowNextStep(stages({ build: 'done' }));
  assert.equal(previewReady.suggested.id, 'verify');
  assert.deepEqual(previewReady.earlierPending.map(stage => stage.id), ['plan']);
});

test('反馈技术关闭后仍保留观察入口，不自动宣称业务验收或沉淀完成', () => {
  const result = selectWorkflowNextStep(stages({
    plan: 'done', build: 'done', verify: 'done', acceptance: 'done', release: 'done', feedback: 'done',
  }));
  assert.equal(result.suggested.id, 'feedback');
  assert.deepEqual(result.earlierPending, []);
  assert.deepEqual(selectWorkflowNextStep([]), { suggested: undefined, earlierPending: [] });
});

test('技术验证通过后优先完成业务验收，再进入反馈观察', () => {
  for (const release of ['done', 'blocked']) {
    const result = selectWorkflowNextStep(stages({
      plan: 'done', build: 'done', verify: 'done', acceptance: 'pending', release, feedback: 'blocked',
    }));
    assert.equal(result.suggested.id, 'acceptance');
  }
});

test('过期未关闭问题显示待范围复核并接续反馈处理', () => {
  const feedback = feedbackStageState({ unknown: false, open: 0, staleOpen: 1, total: 1 });
  assert.equal(feedback.state, 'blocked');
  assert.equal(feedback.label, '待范围复核');
  const input = stages({
    plan: 'done', build: 'done', verify: 'done', acceptance: 'pending',
    release: 'blocked', feedback: feedback.state,
  });
  input.find(stage => stage.id === 'feedback').needsReverification = true;
  assert.equal(selectWorkflowNextStep(input).suggested.id, 'feedback');
});

test('后续交付阻塞也不能跳过当前未完成的技术验证', () => {
  for (const release of ['done', 'blocked']) {
    const result = selectWorkflowNextStep(stages({
      plan: 'done', build: 'done', verify: 'pending', acceptance: 'pending', release, feedback: 'available',
    }));
    assert.equal(result.suggested.id, 'verify');
  }
});

test('开发反馈已关闭不能成为跳过尚未交付阶段的依据', () => {
  const result = selectWorkflowNextStep(stages({
    plan: 'done', build: 'done', verify: 'done', acceptance: 'done', feedback: 'done',
  }));
  assert.equal(result.suggested.id, 'release');
});
