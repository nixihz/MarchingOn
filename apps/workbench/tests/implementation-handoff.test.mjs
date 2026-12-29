import test from 'node:test';
import assert from 'node:assert/strict';
import {
  prepareImplementationHandoff, readImplementationInstruction,
  saveImplementationInstruction, consumeImplementationInstruction,
} from '../src/implementation-handoff.ts';
import {
  clearPendingImplementation, readPendingImplementation, restorePendingImplementation, savePendingImplementation,
} from '../src/implementation-session.ts';
import { saveRepairDraft, readRepairDraft } from '../src/repair-draft.ts';

const task = { id: 'task-1', scopeVersion: 2 };
const run = {
  id: 'applied-run', taskId: 'task-1', scopeVersion: 2, bundleId: 'input-bundle',
  targetId: 'actual-copy', summary: '清空失败列表并防止离页后的旧请求回写',
  status: 'succeeded', applyStatus: 'applied', stale: false,
  appliedAt: '2026-11-16T04:00:00.000Z',
};

test('实现交接绑定已应用的真实运行，旧范围和未知应用不能生成当前成果依据', () => {
  const handoff = prepareImplementationHandoff(task, run);
  assert.deepEqual(handoff, {
    taskId: 'task-1', scopeVersion: 2, runId: 'applied-run', bundleId: 'input-bundle',
    targetId: 'actual-copy', summary: '清空失败列表并防止离页后的旧请求回写',
    appliedAt: '2026-11-16T04:00:00.000Z',
  });
  for (const change of [
    { taskId: 'another-task' }, { scopeVersion: 1 }, { stale: true },
    { status: 'running' }, { status: 'failed' }, { applyStatus: 'pending' },
    { applyStatus: 'applying' }, { applyStatus: 'unknown' }, { applyStatus: 'failed' },
  ]) assert.equal(prepareImplementationHandoff(task, { ...run, ...change }), undefined);
});

function withStorage(callback, kind = 'sessionStorage') {
  const storage = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, kind);
  Object.defineProperty(globalThis, kind, { configurable: true, value: {
    getItem: key => storage.get(key) || null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } });
  try { callback(storage); } finally {
    if (original) Object.defineProperty(globalThis, kind, original);
    else delete globalThis[kind];
  }
}

test('旧标签页的应用标识迁入浏览器存储，关闭标签页仍能核对', () => {
  const command = { kind: 'apply', runId: 'implementation-01', requestId: 'apply-request-01' };
  withStorage(persistent => {
    withStorage(tab => {
      tab.set(`marchingon.pending-implementation.v1.${task.id}`, JSON.stringify(command));
      assert.deepEqual(restorePendingImplementation(task.id), command);
      assert.equal(tab.size, 0);
    });
    withStorage(() => {
      assert.deepEqual(readPendingImplementation(task.id), command);
      assert.deepEqual([...persistent.values()].map(value => JSON.parse(value)), [command]);
      clearPendingImplementation(task.id, command);
      assert.equal(readPendingImplementation(task.id), null);
    });
  }, 'localStorage');
});

test('迟到的应用回执不会清除另一运行或另一请求', () => {
  const command = { kind: 'apply', runId: 'implementation-01', requestId: 'apply-request-01' };
  withStorage(() => {
    for (const newer of [
      { ...command, requestId: 'apply-request-02' },
      { ...command, runId: 'implementation-02' },
    ]) {
      savePendingImplementation(task.id, newer);
      clearPendingImplementation(task.id, command);
      assert.deepEqual(readPendingImplementation(task.id), newer);
    }
  }, 'localStorage');
});

test('普通草稿按任务与范围恢复，新的返修交接优先且不改写原来源', () => withStorage(() => {
  saveImplementationInstruction('task-1', 2, { text: '保留筛选条件，只修复错误状态', repairSource: '' });
  assert.equal(readImplementationInstruction('task-1', 2).text, '保留筛选条件，只修复错误状态');
  assert.equal(readImplementationInstruction('task-1', 3).text, '');
  assert.equal(readImplementationInstruction('other-task', 2).text, '');
  saveRepairDraft('task-1', '固定回归发现卸载后旧请求写回');
  const imported = readImplementationInstruction('task-1', 2);
  assert.equal(imported.text, '固定回归发现卸载后旧请求写回');
  saveImplementationInstruction('task-1', 2, { ...imported, text: `${imported.text}\n保留其他功能` });
  assert.equal(readRepairDraft('task-1'), '固定回归发现卸载后旧请求写回');
  assert.equal(readImplementationInstruction('task-1', 2).text, '固定回归发现卸载后旧请求写回\n保留其他功能');
}));

test('确认登记后清理本次正文，切页与新范围都不会重新带入旧返修稿', () => withStorage(() => {
  saveRepairDraft('task-1', '修复旧请求');
  const draft = readImplementationInstruction('task-1', 2);
  saveImplementationInstruction('task-1', 2, { ...draft, text: '修复旧请求\n保留搜索' });
  assert.equal(consumeImplementationInstruction('task-1', 2, '修复旧请求\n保留搜索', draft.repairSource)?.text, '');
  assert.equal(readImplementationInstruction('task-1', 2).text, '');
  assert.equal(readImplementationInstruction('task-1', 3).text, '');
  saveRepairDraft('task-1', '新场景发现移动端错误');
  assert.equal(readImplementationInstruction('task-1', 2).text, '新场景发现移动端错误');
}));

test('迟到的登记回执不能清掉更新后的手工稿或新返修来源', () => withStorage(() => {
  saveRepairDraft('task-1', '旧问题');
  const draft = readImplementationInstruction('task-1', 2);
  saveImplementationInstruction('task-1', 2, { ...draft, text: '旧问题，加上补充条件' });
  assert.equal(consumeImplementationInstruction('task-1', 2, '旧问题', draft.repairSource), null);
  assert.equal(readImplementationInstruction('task-1', 2).text, '旧问题，加上补充条件');
  saveRepairDraft('task-1', '新的失败报告');
  assert.equal(consumeImplementationInstruction('task-1', 2, '旧问题，加上补充条件', draft.repairSource), null);
  assert.equal(readRepairDraft('task-1'), '新的失败报告');
  assert.equal(readImplementationInstruction('task-1', 2).text, '新的失败报告');
}));

test('原回执不能消费内容相同但重新保存的草稿', () => withStorage(() => {
  const text = '保留原筛选条件';
  saveImplementationInstruction('task-1', 2, { text, repairSource: '', revision: 'submitted-draft' });
  saveImplementationInstruction('task-1', 2, { text, repairSource: '', revision: 'replacement-draft' });
  assert.equal(consumeImplementationInstruction('task-1', 2, text, '', 'submitted-draft'), null);
  assert.equal(readImplementationInstruction('task-1', 2).text, text);
  assert.equal(consumeImplementationInstruction('task-1', 2, text, '', 'replacement-draft')?.text, '');
}));

test('损坏缓存不会填入任意对象，显式清空的有效草稿仍能恢复', () => withStorage(storage => {
  const key = 'marchingon.implementation-instruction.v1.task-1.2';
  storage.set(key, '{"text":{"unexpected":true},"repairSource":""}');
  assert.deepEqual(readImplementationInstruction('task-1', 2), { text: '', repairSource: '' });
  saveRepairDraft('task-1', '已检查的返修依据');
  const draft = readImplementationInstruction('task-1', 2);
  saveImplementationInstruction('task-1', 2, { ...draft, text: '' });
  assert.equal(readImplementationInstruction('task-1', 2).text, '');
}));
