import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads';

const WORKER_TIMEOUT_MS = 60000;
let workerState = null;

function ensureWorker() {
  if (workerState) return workerState;
  const signalBuffer = new SharedArrayBuffer(4);
  const signal = new Int32Array(signalBuffer);
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL('./mysql-worker.mjs', import.meta.url), {
    // 过滤 --input-type，避免主进程以 --input-type=module -e 启动时文件型 Worker 报 ERR_INPUT_TYPE_NOT_ALLOWED。
    execArgv: process.execArgv.filter((arg, index, list) =>
      !arg.startsWith('--input-type') && list[index - 1] !== '--input-type'),
    workerData: { signalBuffer, replyPort: port2 },
    transferList: [port2],
  });
  // 允许主进程在所有业务句柄关闭后正常退出，不被单例通信线程挂住。
  worker.unref();
  port1.unref();
  const state = { worker, signal, replyPort: port1, error: null };
  const wakeOnFailure = error => {
    state.error = error;
    Atomics.store(signal, 0, -1);
    Atomics.notify(signal, 0, 1);
    if (workerState === state) workerState = null;
  };
  worker.once('error', wakeOnFailure);
  worker.once('exit', code => {
    wakeOnFailure(state.error ?? new Error(`MySQL 工作线程意外退出（code=${code}）。`));
  });
  workerState = state;
  return state;
}

function callWorker(op, payload) {
  const state = ensureWorker();
  const { worker, signal, replyPort } = state;
  Atomics.store(signal, 0, 0);
  worker.postMessage({ op, payload });
  const waitResult = Atomics.wait(signal, 0, 0, WORKER_TIMEOUT_MS);
  if (waitResult === 'timed-out') {
    throw new Error(`MySQL 操作超时（${op}）。`);
  }
  if (Atomics.load(signal, 0) < 0) {
    throw state.error ?? new Error('MySQL 工作线程异常中断。');
  }
  const packet = receiveMessageOnPort(replyPort)?.message;
  if (!packet) throw new Error('MySQL 工作线程未返回执行结果。');
  if (!packet.ok) {
    const error = new Error(packet.error?.message || 'MySQL 执行失败。');
    if (packet.error?.code) error.code = packet.error.code;
    if (packet.error?.errno) error.errno = packet.error.errno;
    if (packet.error?.sqlState) error.sqlState = packet.error.sqlState;
    throw error;
  }
  return packet.value;
}

function parsePort(value, fallback = 3306) {
  const port = Number(value ?? fallback);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`无效的 MySQL 端口：${String(value)}`);
  }
  return port;
}

export function resolveMysqlConfig(source, env = process.env) {
  const envSsl = env.MARCHINGON_MYSQL_SSL === '1' || env.MARCHINGON_MYSQL_SSL === 'true';
  if (source && typeof source === 'object') {
    return {
      host: source.host || '127.0.0.1',
      port: parsePort(source.port, 3306),
      user: source.user || 'root',
      password: source.password ?? '',
      database: source.database || 'marchingon',
      ssl: Boolean(source.ssl ?? envSsl),
    };
  }
  const urlValue = (typeof source === 'string' && /^mysql2?:\/\//i.test(source))
    ? source
    : (env.MARCHINGON_MYSQL_URL || '');
  if (urlValue) {
    const parsed = new URL(urlValue);
    const database = decodeURIComponent(parsed.pathname.replace(/^\//, '')) || env.MARCHINGON_MYSQL_DATABASE || 'marchingon';
    const urlSsl = parsed.searchParams.get('ssl');
    return {
      host: parsed.hostname || '127.0.0.1',
      port: parsePort(parsed.port || 3306),
      user: decodeURIComponent(parsed.username || 'root'),
      password: decodeURIComponent(parsed.password || ''),
      database,
      ssl: urlSsl ? ['1', 'true', 'required'].includes(urlSsl.toLowerCase()) : envSsl,
    };
  }
  if (!env.MARCHINGON_MYSQL_HOST && !env.MARCHINGON_MYSQL_DATABASE) {
    throw new Error('缺少 MySQL 连接配置，请设置 MARCHINGON_MYSQL_URL 或 MARCHINGON_MYSQL_HOST/MARCHINGON_MYSQL_DATABASE。');
  }
  return {
    host: env.MARCHINGON_MYSQL_HOST || '127.0.0.1',
    port: parsePort(env.MARCHINGON_MYSQL_PORT || 3306),
    user: env.MARCHINGON_MYSQL_USER || 'root',
    password: env.MARCHINGON_MYSQL_PASSWORD ?? '',
    database: env.MARCHINGON_MYSQL_DATABASE || 'marchingon',
    ssl: envSsl,
  };
}

export function childDatabaseName(baseDatabase, projectId) {
  const cleanId = String(projectId).replaceAll('-', '').toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(cleanId)) throw new Error('子项目标识无效。');
  const prefix = String(baseDatabase).slice(0, 28);
  return `${prefix}_ws_${cleanId}`;
}

export function dropMysqlDatabase(config, database) {
  return callWorker('dropDatabase', { config, database });
}

export function isDuplicateError(error) {
  return error?.code === 'ER_DUP_ENTRY' || String(error?.message || '').includes('Duplicate entry');
}

export function openMysqlDatabase({
  config,
  database = config.database,
  createDatabase = true,
  exclusiveCreate = false,
  mustExist = false,
}) {
  const resolved = resolveMysqlConfig(config);
  const targetDb = database || resolved.database;
  const { id } = callWorker('open', {
    config: resolved,
    database: targetDb,
    createDatabase,
    exclusiveCreate,
    mustExist,
  });
  let inTransaction = false;
  let closed = false;

  const normalizeParams = params => params.map(value => (value === undefined ? null : value));

  const db = {
    config: { ...resolved, database: targetDb },
    database: targetDb,
    get isTransaction() { return inTransaction; },
    ping() {
      callWorker('ping', { id });
      return true;
    },
    exec(sql) {
      const result = callWorker('exec', { id, sql });
      inTransaction = Boolean(result.inTransaction);
    },
    prepare(sql) {
      return {
        get: (...params) => callWorker('query', { id, sql, params: normalizeParams(params), mode: 'get' }),
        all: (...params) => callWorker('query', { id, sql, params: normalizeParams(params), mode: 'all' }),
        run: (...params) => callWorker('query', { id, sql, params: normalizeParams(params), mode: 'run' }),
      };
    },
    tableExists(name) {
      return Boolean(db.prepare(
        'SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ? LIMIT 1',
      ).get(name));
    },
    triggerExists(name) {
      return Boolean(db.prepare(
        'SELECT 1 FROM information_schema.triggers WHERE trigger_schema = DATABASE() AND trigger_name = ? LIMIT 1',
      ).get(name));
    },
    ensureIndex(tableName, indexName, createSql) {
      const exists = db.prepare(
        'SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ? LIMIT 1',
      ).get(tableName, indexName);
      if (!exists) db.exec(createSql);
    },
    getSchemaVersion() {
      const row = db.prepare("SELECT meta_value FROM _marchingon_meta WHERE meta_key = 'user_version'").get();
      return row ? Number(row.meta_value) : 0;
    },
    setSchemaVersion(version) {
      db.prepare(`INSERT INTO _marchingon_meta (meta_key, meta_value) VALUES ('user_version', ?)
        ON DUPLICATE KEY UPDATE meta_value = VALUES(meta_value)`).run(String(version));
    },
    close() {
      if (closed) return;
      closed = true;
      inTransaction = false;
      callWorker('close', { id });
    },
  };

  // 元数据表在建连阶段创建，避免事务内执行 DDL 触发 MySQL 隐式提交。
  db.exec(`CREATE TABLE IF NOT EXISTS _marchingon_meta (
    meta_key VARCHAR(64) PRIMARY KEY, meta_value VARCHAR(255) NOT NULL
  )`);

  return db;
}
