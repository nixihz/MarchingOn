import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mcpTokenSecretPattern } from '../contracts/mcp-token.ts';
import { AppError } from './errors.mjs';
const digest = token => createHash('sha256').update(token).digest('hex');

export function createMcpTokenStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_tokens (
      id VARCHAR(191) PRIMARY KEY, subject VARCHAR(191) NOT NULL, name VARCHAR(255) NOT NULL,
      token_digest VARCHAR(191) NOT NULL UNIQUE, created_at VARCHAR(64) NOT NULL, expires_at VARCHAR(64) NOT NULL
    );
  `);
  db.ensureIndex('mcp_tokens', 'mcp_tokens_by_subject', 'CREATE INDEX mcp_tokens_by_subject ON mcp_tokens(subject, created_at)');
  const list = db.prepare(`SELECT id, name, created_at AS createdAt, expires_at AS expiresAt
    FROM mcp_tokens WHERE subject = ? ORDER BY created_at DESC, id ASC`);
  const dropExpired = db.prepare('DELETE FROM mcp_tokens WHERE subject = ? AND expires_at <= ?');
  const countBySubject = db.prepare('SELECT COUNT(*) AS total FROM mcp_tokens WHERE subject = ?');
  const insert = db.prepare('INSERT INTO mcp_tokens (id, subject, name, token_digest, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)');
  const remove = db.prepare('DELETE FROM mcp_tokens WHERE subject = ? AND id = ?');
  const grant = db.prepare('SELECT id, subject FROM mcp_tokens WHERE token_digest = ? AND expires_at > ?');
  const active = db.prepare('SELECT 1 FROM mcp_tokens WHERE id = ? AND subject = ? AND expires_at > ?');

  return {
    list(subject) { return list.all(subject); },
    issue(subject, { name, days }) {
      const now = Date.now();
      const createdAt = new Date(now).toISOString();
      const expiresAt = new Date(now + Number(days) * 86400000).toISOString();
      const id = randomUUID();
      const token = `mo_mcp_${randomBytes(32).toString('base64url')}`;
      const ownsTransaction = !db.isTransaction;
      if (ownsTransaction) db.exec('BEGIN IMMEDIATE');
      try {
        dropExpired.run(subject, createdAt);
        if (countBySubject.get(subject).total >= 10)
          throw new AppError(409, 'mcp_token_limit', '最多可保留 10 枚有效 Token，请先撤销不用的 Token。');
        insert.run(id, subject, name, digest(token), createdAt, expiresAt);
        if (ownsTransaction) db.exec('COMMIT');
      } catch (error) {
        if (ownsTransaction && db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
      return { credential: { id, name, createdAt, expiresAt }, token };
    },
    revoke(subject, id) {
      if (!remove.run(subject, id).changes) throw new AppError(404, 'mcp_token_not_found', '找不到这枚 Token。');
    },
    authenticate(token) {
      return mcpTokenSecretPattern.test(token) ? grant.get(digest(token), new Date().toISOString()) : undefined;
    },
    isActive({ id, subject }) { return Boolean(active.get(id, subject, new Date().toISOString())); },
  };
}
