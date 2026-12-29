import { AppError } from './errors.mjs';

const ownership = Symbol('owned-run-ownership');

export function createLaunchTracker({ onError } = {}) {
  const owners = new Map();
  const issued = new Set();
  const jobs = new Map();
  let closing = false;

  function created(record) {
    if (typeof record?.id !== 'string' || !record.id || issued.has(record.id))
      throw new TypeError(`记录 ${record?.id ?? ''} 已生成过派发凭据。`);
    issued.add(record.id);
    const owner = Object.freeze({});
    owners.set(owner, record.id);
    return { kind: 'created', record, [ownership]: owner };
  }

  function consume(value) {
    if (!value || value.kind !== 'created' || !value[ownership]) throw new TypeError('只有本次存储事务创建的记录可以派发执行。');
    const id = owners.get(value[ownership]);
    if (!id || id !== value.record?.id) throw new TypeError('执行所有权无效或已经使用。');
    owners.delete(value[ownership]);
    return value.record;
  }

  function dispatch(value, perform, { canStart = () => true } = {}) {
    const record = consume(value);
    if (jobs.has(record.id)) throw new TypeError(`记录 ${record.id} 已经派发执行。`);
    const job = Promise.resolve().then(async () => {
      if (closing) throw new AppError(409, 'host_interrupted', '服务正在停止，本次执行没有开始。');
      if (!canStart()) throw new AppError(409, 'run_stopped', '记录已停止，本次执行没有开始。');
      await perform(record);
    }).catch(error => {
      if (!onError) throw error;
      return onError(error, record);
    }).finally(() => jobs.delete(record.id));
    void job.catch(() => {});
    jobs.set(record.id, job);
    return job;
  }

  async function drain() {
    while (jobs.size) await Promise.allSettled([...jobs.values()]);
  }

  return {
    created,
    dispatch,
    async wait(id) { await jobs.get(id); },
    drain,
    beginClose() { closing = true; },
    has(id) { return jobs.has(id); },
    size() { return jobs.size; },
  };
}
