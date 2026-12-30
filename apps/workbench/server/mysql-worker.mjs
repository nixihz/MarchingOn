import { parentPort, workerData } from 'node:worker_threads';
import mysql from 'mysql2/promise';

const { signalBuffer, replyPort } = workerData;
const signal = new Int32Array(signalBuffer);
const connections = new Map();
let nextId = 1;

const RECONNECT_CODES = new Set([
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ERR_SOCKET_CLOSED',
]);

function quoteId(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9_]{1,64}$/.test(name)) {
    throw new Error(`无效的 MySQL 标识符：${String(name)}`);
  }
  return `\`${name}\``;
}

function connectionOptions(config, database) {
  return {
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    ...(database ? { database } : {}),
    charset: 'utf8mb4',
    timezone: '+00:00',
    dateStrings: true,
    multipleStatements: true,
    // 使用 FOUND_ROWS 使 UPDATE 的 affectedRows 统计匹配行数，与乐观锁校验语义一致。
    flags: ['FOUND_ROWS'],
    enableKeepAlive: true,
    keepAliveInitialDelay: 30000,
    ...(config.ssl ? { ssl: { rejectUnauthorized: config.sslRejectUnauthorized !== false } } : { allowPublicKeyRetrieval: true }),
    connectTimeout: 10000,
  };
}

function attachErrorGuard(entry) {
  // 捕获空闲连接被服务端回收时触发的异步 error 事件，避免工作线程崩溃导致主线程等待死锁。
  entry.conn.on('error', () => {
    entry.dead = true;
  });
}

async function openConfiguredConnection(config, database) {
  const conn = await mysql.createConnection(connectionOptions(config, database));
  await conn.query("SET SESSION sql_mode = 'STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'");
  await conn.query('SET SESSION foreign_key_checks = 1');
  return conn;
}

async function createEntry({ config, database, createDatabase, exclusiveCreate, mustExist }) {
  const dbId = quoteId(database);
  if (createDatabase && !mustExist) {
    const admin = await mysql.createConnection(connectionOptions(config, null));
    try {
      const clause = exclusiveCreate ? 'CREATE DATABASE' : 'CREATE DATABASE IF NOT EXISTS';
      await admin.query(`${clause} ${dbId} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    } finally {
      await admin.end();
    }
  }
  const conn = await openConfiguredConnection(config, database);
  const id = nextId++;
  const entry = { conn, config, database, inTransaction: false, dead: false };
  attachErrorGuard(entry);
  connections.set(id, entry);
  return { id, database };
}

async function reconnect(entry) {
  try { await entry.conn.end(); } catch { /* 忽略已断连连接的关闭异常。 */ }
  entry.conn = await openConfiguredConnection(entry.config, entry.database);
  entry.inTransaction = false;
  entry.dead = false;
  attachErrorGuard(entry);
}

async function withRetry(entry, run) {
  if (entry.dead && !entry.inTransaction) await reconnect(entry);
  try {
    return await run(entry.conn);
  } catch (error) {
    if (!entry.inTransaction && (entry.dead || RECONNECT_CODES.has(error?.code))) {
      await reconnect(entry);
      return await run(entry.conn);
    }
    if (entry.inTransaction && (entry.dead || RECONNECT_CODES.has(error?.code))) {
      entry.inTransaction = false;
      entry.dead = true;
    }
    throw error;
  }
}

function getEntry(id) {
  const entry = connections.get(id);
  if (!entry) throw new Error('MySQL 连接已关闭。');
  return entry;
}

async function handleMessage({ op, payload }) {
  if (op === 'open') return createEntry(payload);
  if (op === 'close') {
    const entry = connections.get(payload.id);
    if (!entry) return { closed: true };
    connections.delete(payload.id);
    try { await entry.conn.end(); } catch { /* 连接已关闭时忽略。 */ }
    return { closed: true };
  }
  if (op === 'dropDatabase') {
    const dbId = quoteId(payload.database);
    const admin = await mysql.createConnection(connectionOptions(payload.config, null));
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${dbId}`);
      return { dropped: true };
    } finally {
      await admin.end();
    }
  }
  const entry = getEntry(payload.id);
  if (op === 'ping') {
    await withRetry(entry, conn => conn.query('SELECT 1 AS ok'));
    return { ok: true };
  }
  if (op === 'exec') {
    const trimmed = payload.sql.trim();
    const upper = trimmed.replace(/;+\s*$/, '').toUpperCase();
    if (upper === 'BEGIN' || upper === 'BEGIN IMMEDIATE' || upper === 'START TRANSACTION') {
      await withRetry(entry, conn => conn.query('START TRANSACTION'));
      entry.inTransaction = true;
      return { inTransaction: true };
    }
    if (upper === 'COMMIT') {
      await entry.conn.query('COMMIT');
      entry.inTransaction = false;
      return { inTransaction: false };
    }
    if (upper === 'ROLLBACK') {
      if (!entry.inTransaction) return { inTransaction: false };
      try {
        await entry.conn.query('ROLLBACK');
      } catch {
        // 回滚阶段连接已断开时由服务端自动回滚，避免覆盖原始业务异常。
        entry.dead = true;
      } finally {
        entry.inTransaction = false;
      }
      return { inTransaction: false };
    }
    await withRetry(entry, conn => conn.query(payload.sql));
    return { inTransaction: entry.inTransaction };
  }
  if (op === 'query') {
    const { sql, params, mode } = payload;
    const [result] = await withRetry(entry, conn => conn.query(sql, params));
    if (mode === 'get') return Array.isArray(result) ? (result[0] ?? undefined) : undefined;
    if (mode === 'all') return Array.isArray(result) ? result : [];
    return {
      changes: Number(result?.affectedRows ?? 0),
      lastInsertRowid: Number(result?.insertId ?? 0),
    };
  }
  throw new Error(`不支持的 MySQL 工作线程操作：${op}`);
}

parentPort.on('message', async message => {
  try {
    const value = await handleMessage(message);
    replyPort.postMessage({ ok: true, value });
  } catch (error) {
    replyPort.postMessage({
      ok: false,
      error: {
        message: error?.sqlMessage || error?.message || String(error),
        code: error?.code ?? null,
        errno: error?.errno ?? null,
        sqlState: error?.sqlState ?? null,
      },
    });
  } finally {
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0, 1);
  }
});
