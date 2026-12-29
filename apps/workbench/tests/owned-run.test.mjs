import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createLaunchTracker } from '../server/owned-run.mjs';

test('只有新建记录可以派发一次，重放结果和关闭中的新建记录都不会触发外部动作', async () => {
  let calls = 0;
  const errors = [];
  const launches = createLaunchTracker({ onError(error, record) { errors.push({ code: error.code, id: record.id }); } });
  const created = launches.created({ id: 'run-1' });
  const job = launches.dispatch(created, async () => { calls += 1; });
  await job;
  assert.equal(calls, 1);
  assert.throws(() => launches.dispatch(created, async () => { calls += 1; }), /已经使用/);
  assert.throws(() => launches.created({ id: 'run-1' }), /已生成过派发凭据/);
  assert.throws(() => launches.dispatch({ kind: 'reused', record: { id: 'run-1' } }, async () => { calls += 1; }), /本次存储事务创建/);

  launches.beginClose();
  await launches.dispatch(launches.created({ id: 'run-2' }), async () => { calls += 1; });
  assert.equal(calls, 1);
  assert.deepEqual(errors, [{ code: 'host_interrupted', id: 'run-2' }]);
});

test('派发前状态已停止时不启动，同步异常和异步拒绝都进入同一失败收口', async () => {
  const errors = [];
  const launches = createLaunchTracker({ onError(error) { errors.push(error.message); } });
  await launches.dispatch(launches.created({ id: 'stopped' }), async () => { throw new Error('不应执行'); }, { canStart: () => false });
  await launches.dispatch(launches.created({ id: 'sync' }), () => { throw new Error('同步失败'); });
  await launches.dispatch(launches.created({ id: 'async' }), async () => { await delay(1); throw new Error('异步失败'); });
  assert.deepEqual(errors, ['记录已停止，本次执行没有开始。', '同步失败', '异步失败']);
  assert.equal(launches.has('sync'), false);
  assert.equal(launches.has('async'), false);
});
