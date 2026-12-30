import { open, realpath, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { AppError, badRequest } from './errors.mjs';

export const FILE_LIMIT = 65536;
const TOTAL_LIMIT = 196608;
const hash = value => createHash('sha256').update(value).digest('hex');
const within = (root, path) => {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

export function defaultSources(projectRoot) {
  return [
    ['project-product', '产品定义', 'PRODUCT.md'],
    ['project-glossary', '领域术语', 'GLOSSARY.md'],
    ['project-architecture', '系统架构', 'docs/architecture.md'],
    ['project-repository', '仓库地图', 'docs/repository-map.md'],
    ['project-rules', '开发规范', 'AGENTS.md'],
    ['project-decisions', '架构决策', 'docs/adr/0002-bound-repeated-decisions.md'],
    ['project-design', '界面规范', 'DESIGN.md'],
    ['project-mono', '接入指南', 'docs/mono-workflow.md'],
    ['project-blueprint', '全量建设蓝图', 'docs/full-blueprint.md'],
    ['project-api', '工作台接口', 'docs/workbench-api.md'],
    ['project-stage3', '阶段三研发闭环契约', 'docs/stage-3-contract.md'],
    ['project-stage4', '阶段四发布交付契约', 'docs/stage-4-contract.md'],
    ['project-stage5', '阶段五反馈与跨项目契约', 'docs/stage-5-contract.md'],
    ['project-stage6', '阶段六知识与复用契约', 'docs/stage-6-contract.md'],
  ].map(([id, title, path]) => ({ id, title, path, root: projectRoot, origin: 'project' })).concat([
    { id: 'workspace-readme', title: 'workspace 入口说明', path: 'README.md', root: '/path/to/workspace', origin: 'workspace' },
  ]);
}

export function createContextSources({ projectRoot, catalog = defaultSources(projectRoot), knowledge }) {
  const entries = new Map(catalog.map(item => [item.id, { ...item }]));

  async function readSource(id) {
    const source = entries.get(id);
    if (!source) throw badRequest('所选资料不在已登记来源中。');
    const publicPath = source.origin === 'project' ? source.path : resolve(source.root, source.path);
    const base = { id: source.id, title: source.title, path: publicPath, origin: source.origin };
    let file;
    try {
      const root = await realpath(source.root);
      const target = resolve(source.root, source.path);
      const info = await lstat(target);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('资料必须是普通文件，不能使用符号链接。');
      const resolved = await realpath(target);
      if (!within(root, resolved)) throw new Error('资料超出已登记目录。');
      file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const opened = await file.stat();
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) throw new Error('资料在读取前发生变化，请重试。');
      if (opened.size > FILE_LIMIT) throw new Error('单份资料超过 64 KiB，请拆分后登记。');
      const buffer = Buffer.alloc(FILE_LIMIT + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > FILE_LIMIT) throw new Error('单份资料超过 64 KiB，请拆分后登记。');
      const bytes = buffer.subarray(0, bytesRead);
      const after = await file.stat();
      if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || bytesRead !== after.size) throw new Error('资料在读取时发生变化，请重试。');
      if (bytes.includes(0)) throw new Error('资料必须是 UTF-8 文本。');
      let content;
      try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new Error('资料必须是 UTF-8 文本。'); }
      return { ...base, available: true, sha256: hash(bytes), bytes: bytesRead, content, error: null };
    } catch (error) {
      let failure = 'unavailable';
      let message = error.code ? '资料读取失败。' : error.message;
      if (error.code === 'ENOENT') {
        failure = 'missing';
        message = '资料文件不存在。';
      } else if (['EACCES', 'EPERM', 'ELOOP'].includes(error.code)) {
        failure = 'denied';
        message = '资料不可读取或链接不受支持。';
      }
      return { ...base, available: false, sha256: null, bytes: null, content: null, error: message, failure };
    } finally { await file?.close(); }
  }

  return contextSourceReader((ids = [...entries.keys()], projectOnly) => {
    if (ids.length > entries.size || ids.some(id => !entries.has(id) || (projectOnly && entries.get(id).origin !== 'project'))) return [];
    return Promise.all(ids.map(readSource));
  }, knowledge);
}

// 文件目录与只读快照共用选取、容量和新鲜度规则。提供方仅在本次调用内解析授权与来源。
export function contextSourceReader(readOriginal, knowledge) {
  async function read(ids, projectOnly) {
    if (!knowledge) return readOriginal(ids, projectOnly);
    const documents = knowledge.documents(ids);
    if (!documents.length) return readOriginal(ids, projectOnly);
    if (!ids) return [...await readOriginal(), ...documents];
    const byId = new Map(documents.map(item => [item.id, item]));
    const remaining = ids.filter(id => !byId.has(id));
    if (remaining.length) {
      for (const item of await readOriginal(remaining, projectOnly)) byId.set(item.id, item);
    }
    return ids.map(id => byId.get(id)).filter(Boolean);
  }
  return {
    async projectSource(id) {
      if (typeof id !== 'string') return { status: 'denied' };
      const [source] = await read([id], true);
      if (source?.id !== id || source?.origin !== 'project') return { status: 'denied' };
      return source.available ? { status: 'available', source } : { status: source.failure };
    },
    async list() {
      const all = await read();
      return all.map(({ content, failure, ...metadata }) => metadata);
    },
    async snapshot(sourceIds) {
      const invalid = () => badRequest('请选择至少一项已登记资料，不能重复或传入任意路径。');
      if (!Array.isArray(sourceIds) || !sourceIds.length || sourceIds.some(id => typeof id !== 'string')
        || new Set(sourceIds).size !== sourceIds.length) throw invalid();
      const ids = [...sourceIds].sort();
      const sources = await read(ids);
      if (sources.length !== ids.length || sources.some((source, index) => source.id !== ids[index])) throw invalid();
      const unavailable = sources.filter(source => !source.available);
      if (unavailable.length) throw new AppError(409, 'source_unavailable', unavailable.map(item => `${item.title}：${item.error}`).join('；'));
      if (sources.reduce((sum, source) => sum + source.bytes, 0) > TOTAL_LIMIT) throw badRequest('本次资料总量超过 192 KiB，请减少所选来源。');
      return sources.map(({ available, error, ...snapshot }) => snapshot);
    },
    async assertFresh(bundle) {
      const current = await this.snapshot(bundle.sources.map(source => source.id));
      if (current.some(source => {
        const saved = bundle.sources.find(item => item.id === source.id);
        return !saved || saved.sha256 !== source.sha256 || saved.path !== source.path;
      })) throw new AppError(409, 'bundle_sources_changed', '上下文包中的资料已经变化，请重新打包后运行。');
      return true;
    },
  };
}
