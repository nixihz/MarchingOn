import { placeholder } from './mono-setup.mjs';
import { createHash } from 'node:crypto';
import { importLimits } from '../contracts/project-imports.ts';
import { contextSourceReader, FILE_LIMIT } from './context-sources.mjs';
import { checkedImportSnapshot } from './project-import-store.mjs';
import { AppError } from './errors.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');

function readLink({ imports, id, digest }) {
  const snapshot = imports.snapshot(id);
  if (snapshot.id !== id || snapshot.digest !== digest)
    throw new AppError(409, 'context_import_changed', '只读资料与关联时的版本不一致，请核对来源。');
  return snapshot;
}

function fileSource(snapshot, { path, content }) {
  // 同路径的不同快照是不同知识来源，不能沿用上一份资料的评审。
  const base = { id: `${snapshot.id}-${sha256(path)}`, origin: 'project', path,
    title: `${snapshot.name} · ${path} · ${snapshot.digest.slice(0, 8)}` };
  const bytes = Buffer.byteLength(content);
  if (bytes > FILE_LIMIT) return { ...base, available: false, sha256: null, bytes: null,
    error: '单份资料超过 64 KiB，请拆分后登记。', failure: 'unavailable' };
  return { ...base, available: true, sha256: sha256(content), bytes, error: null, content };
}

export function workspaceMaterials(store, linkedImports) {
  const local = store.projectImports;

  // 不保留跨请求的来源句柄或正文，也不枚举来源项目的其他记录。
  function *activeLinks(selected) {
    for (const link of linkedImports()) {
      if (selected && !selected.has(link.id)) continue;
      try { yield readLink(link); }
      catch (error) {
        // 已撤回、丢失或指纹不符时从可用目录移除；按目标读取时仍返回具体错误。
        if (!(error instanceof AppError) || ![404, 409].includes(error.status)) throw error;
      }
    }
  }
  function linkedMetadata() {
    return Array.from(activeLinks(), ({ files, ...metadata }) => metadata);
  }
  function snapshot(id) {
    const link = linkedImports().find(item => item.id === id);
    return link ? readLink(link) : local.snapshot(id);
  }
  const projectImports = {
    list(subject) {
      return [...local.list(subject), ...linkedMetadata().map(item => ({ ...item, disabledAt: null, canDisable: false }))];
    },
    listActive() { return [...local.listActive(), ...linkedMetadata()]; },
    snapshot,
    assertActive(id) { snapshot(id); },
    // 写入、回执和停用从不转交给关联来源，即使操作者就是原上传人。
    create(subject, requestId, input) {
      return local.create(subject, requestId, input, importLimits.records - importLimits.activeProjects);
    },
    receipt: local.receipt, disable: local.disable,
  };

  const contextSources = contextSourceReader(ids => {
    const selected = ids && new Set(ids.map(id => id.slice(0, id.lastIndexOf('-'))));
    const sources = new Map();
    function collect(item) {
      for (const file of item.files) {
        const source = fileSource(item, file);
        sources.set(source.id, source);
      }
    }
    for (const { id } of local.listActive()) if (!selected || selected.has(id)) collect(local.snapshot(id));
    for (const item of activeLinks(selected)) collect(item);
    return ids ? ids.map(id => sources.get(id)).filter(Boolean) : [...sources.values()];
  }, store.knowledge);
  return { projectImports, contextSources };
}

// 仅在新项目创建时初始化。后续关联只增加可选来源，不改动已发布的手册或流程。
export function initializeWorkspaceMono(store, snapshot) {
  if (store.mono.read()) return;
  const entries = [];
  if (snapshot) {
    checkedImportSnapshot(snapshot, snapshot.id, snapshot.digest);
    for (const file of snapshot.files) {
      if (!file.path.endsWith('.md')) continue;
      const source = fileSource(snapshot, file);
      if (!source.available) continue;
      entries.push({ id: `doc-${sha256(file.path).slice(0, 20)}`, summary: file.path,
        scope: `只读资料 · ${snapshot.digest.slice(0, 8)}`, sourceId: source.id, path: file.path, sha256: source.sha256 });
      if (entries.length === 20) break;
    }
  }
  if (!entries.length) {
    const content = placeholder;
    entries.push({ id: 'overview', summary: '项目说明', scope: '项目目标、范围与开发约定',
      path: '手册 / 项目说明', content, sha256: sha256(content) });
  }
  const workflow = {
    id: 'develop', version: 1, title: '功能开发', appliesTo: '在项目中实现已明确的需求',
    keywords: ['开发', '实现', '新增', '增加', '功能', '改造'], inputs: ['需求与验收条件'],
    steps: [{ id: 'step-1', instruction: '核对项目资料和需求范围，明确验收条件。按授权实施变更，验证成功与失败路径。',
      entries: entries.map(item => item.id), dependsOn: [], capabilities: [], branches: [],
      outputs: ['变更引用', '验证结果'], decisions: ['由负责人确认业务验收。'] }],
    completion: '提供可定位的变更与验证记录，交给负责人验收。',
  };
  store.mono.append({ revision: 1, manualVersion: 1, entries, workflows: [workflow],
    change: '初始化项目手册与流程', publishedAt: new Date().toISOString() });
}
