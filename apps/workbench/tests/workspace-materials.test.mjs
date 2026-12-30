import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { importLimits, projectImportsSchema } from '../contracts/project-imports.ts';
import { createProjectImportManager } from '../server/features/project-imports/index.mjs';
import { createProjectImportStore } from '../server/project-import-store.mjs';
import { createContextRetrieval } from '../server/project-context.mjs';
import { createKnowledgeManager } from '../server/knowledge-manager.mjs';
import { createKnowledgeStore } from '../server/knowledge-store.mjs';
import { createMonoStore } from '../server/mono-store.mjs';
import { monoRequest } from '../server/mono.mjs';
import { initializeWorkspaceMono, workspaceMaterials } from '../server/workspace-materials.mjs';

const actor = 'uploader';
const original = { path: 'AGENTS.md', content: '# 开发规范\n使用专属权限检查。' };
function upload(imports, files = [original], requestId = randomUUID()) {
  return createProjectImportManager(imports).create(actor, {
    name: 'platform-admin', source: '测试资料', shared: true, requestId, files,
  });
}

function fixture(t) {
  const source = new DatabaseSync(':memory:');
  const target = new DatabaseSync(':memory:');
  t.after(() => { source.close(); target.close(); });
  const imports = createProjectImportStore(source);
  const store = { project: { id: randomUUID(), name: 'platform-admin' }, projectImports: createProjectImportStore(target),
    mono: createMonoStore(target), knowledge: createKnowledgeStore(target) };
  const links = [];
  const { projectImports, contextSources } = workspaceMaterials(store, () => links);
  function link(files, requestId) {
    const { project: { id, digest } } = upload(imports, files, requestId);
    links.push({ id, digest, imports });
    return imports.snapshot(id);
  }
  function read(operation, params) {
    const query = new URLSearchParams({ project: store.project.id, ...params });
    return monoRequest({ store, sources: contextSources, method: 'GET', url: new URL(`/api/mono/${operation}?${query}`, 'http://localhost') });
  }
  function edit(base, item) {
    return monoRequest({ store, sources: contextSources, method: 'POST', url: new URL(`/api/mono/${store.project.id}`, 'http://localhost'),
      readBody: () => ({ base, existing: false, item }) });
  }
  return { store, source, imports, links, link, read, edit, projectImports, contextSources };
}

test('目标项目仅引用指定快照，目录、知识和装配逐次复核来源权限', async t => {
  const { store, imports, links, link, read, projectImports, contextSources } = fixture(t);
  const other = upload(imports, [{ path: 'other.md', content: '无关项目' }]).project;
  const selected = link([original, { path: 'lib.ts', content: 'export const version = 1;' }], 'original-import');
  initializeWorkspaceMono(store, selected);
  assert.deepEqual(store.projectImports.list(actor), []);
  assert.equal(projectImports.receipt(actor, 'original-import'), null);
  const list = projectImportsSchema.parse({ projects: projectImports.list(actor) }).projects;
  assert.deepEqual(list.map(item => [item.id, item.digest, item.canDisable]), [[selected.id, selected.digest, false]]);
  assert.throws(() => projectImports.disable(actor, selected.id), { status: 404 });
  assert.throws(() => projectImports.snapshot(other.id), { status: 404 });
  assert.deepEqual(imports.snapshot(selected.id), selected);
  const publication = store.mono.read();
  assert.equal(publication.entries.length, 1);
  assert.doesNotMatch(JSON.stringify(publication), /专属权限检查|MarchingOn/);
  const [entry] = publication.entries;
  assert.equal((await read('discover', { goal: '开发权限功能' })).candidates[0].id, 'develop');
  assert.deepEqual((await read('workflow', { id: 'develop', version: 1 })).steps[0].entries, [entry.id]);
  const document = () => read('entry', { id: entry.id, version: 1 });
  assert.equal((await document()).content, original.content);
  const sources = await contextSources.list();
  assert.deepEqual(sources.map(source => source.path), ['AGENTS.md', 'lib.ts']);
  assert.ok(sources.every(source => source.origin === 'project' && !('content' in source)));
  assert.equal((await contextSources.projectSource('project-product')).status, 'denied');
  const bundle = { sources: await contextSources.snapshot([entry.sourceId]) };
  assert.equal(bundle.sources[0].sha256, entry.sha256);
  assert.equal(await contextSources.assertFresh(bundle), true);
  const knowledge = createKnowledgeManager({ store, contextSources });
  const capture = await knowledge.capture(entry.sourceId, { version: 1, requestId: 'capture-source' });
  assert.equal(capture.observation.sha256, entry.sha256);
  const retrieval = createContextRetrieval({ targets: [], projectImports });
  const proposal = await retrieval.assemble(selected.id, { title: '新增检查', goal: '开发权限检查', acceptance: '权限生效' });
  assert.equal(proposal.catalogDigest, selected.digest);
  assert.ok(proposal.sources.some(item => item.content.includes('专属权限检查')));

  const previous = links.pop();
  assert.deepEqual(projectImports.list(actor), []);
  assert.deepEqual(await retrieval.listTargets(), []);
  assert.deepEqual((await knowledge.list()).sources, []);
  assert.equal((await document()).status, 'denied');
  assert.throws(() => projectImports.assertActive(selected.id), { status: 404 });
  await assert.rejects(contextSources.assertFresh(bundle));
  await assert.rejects(retrieval.assertFresh(proposal), { status: 404 });
  links.push(previous);
  assert.equal(await contextSources.assertFresh(bundle), true);
  imports.disable(actor, selected.id);
  assert.deepEqual(projectImports.listActive(), []);
  assert.equal((await document()).content, undefined);
  await assert.rejects(retrieval.assertFresh(proposal), { code: 'context_import_disabled' });
  assert.deepEqual(store.mono.read(1), publication);
  assert.equal(bundle.sources[0].content, original.content);
});

test('关联指纹错误或源文件发生漂移时不返回原文，不暴露为可选资料', async t => {
  const { store, source, imports, links, link, projectImports, contextSources } = fixture(t);
  const selected = link();
  const [entry] = await contextSources.list();
  links[0].digest = '0'.repeat(64);
  assert.throws(() => projectImports.snapshot(selected.id), { code: 'context_import_changed' });
  assert.deepEqual(await contextSources.list(), []);
  links[0].digest = selected.digest;
  const files = [{ ...original, content: '未授权替换' }];
  source.prepare('UPDATE project_imports SET files = ? WHERE id = ?').run(JSON.stringify(files), selected.id);
  assert.throws(() => imports.snapshot(selected.id), { code: 'context_import_changed' });
  assert.throws(() => projectImports.assertActive(selected.id), { code: 'context_import_changed' });
  assert.deepEqual(projectImports.list(actor), []);
  assert.deepEqual(await contextSources.projectSource(entry.id), { status: 'denied' });
  assert.throws(() => initializeWorkspaceMono(store, { ...selected, files }), { code: 'context_import_changed' });
  assert.equal(store.mono.read(), null);
});

test('后续关联不覆盖手册，同路径的新导入与已关联资料分别维护，知识撤回保留旧引用', async t => {
  const { store, link, read, edit, projectImports, contextSources } = fixture(t);
  initializeWorkspaceMono(store, null);
  const first = store.mono.read();
  assert.equal(first.entries[0].summary, '项目说明');
  assert.deepEqual(await contextSources.list(), []);
  const selected = link();
  initializeWorkspaceMono(store, selected);
  assert.deepEqual(store.mono.read(), first);
  const [linked] = await contextSources.list();
  const value = { id: 'rules', summary: '规范', scope: '开发', sourceId: linked.id };
  await edit(1, { kind: 'entry', value });
  const local = upload(projectImports, [{ ...original, content: '目标项目原文' }], 'local-import').project;
  assert.equal(projectImports.receipt(actor, 'local-import').id, local.id);
  const all = await contextSources.list();
  assert.equal(all.length, 2);
  assert.equal(new Set(all.map(item => item.id)).size, 2);
  assert.equal((await read('entry', { id: 'rules', version: 2 })).content, original.content);
  const knowledge = createKnowledgeManager({ store, contextSources });
  const capture = await knowledge.capture(linked.id, { version: 1, requestId: randomUUID() });
  await knowledge.review(linked.id, { version: capture.source.version, requestId: randomUUID(), observationId: capture.observation.id,
    decision: 'withdrawn', reviewer: '项目负责人', reason: '旧版规范已撤回' });
  assert.equal((await read('entry', { id: 'rules', version: 2 })).status, 'denied');
  assert.equal((await knowledge.list()).sources.find(item => item.id !== linked.id).status, 'unreviewed');
  projectImports.disable(actor, local.id);
  assert.deepEqual(await contextSources.list(), [linked]);
  assert.deepEqual(store.mono.read(1), first);
});

test('手选资料与手册遵守单份和总量限制，不接受未登记路径和重复标识', async t => {
  const { store, link, contextSources } = fixture(t);
  const files = Array.from({ length: 4 }, (_, index) => ({ path: `${index}.md`, content: 'a'.repeat(65536) }));
  const snapshot = link([...files, { path: 'extra.md', content: '大'.repeat(22000) }]);
  initializeWorkspaceMono(store, snapshot);
  const sources = await contextSources.list();
  const ids = store.mono.read().entries.map(item => item.sourceId);
  assert.equal(ids.length, 4);
  assert.equal((await contextSources.snapshot(ids.slice(0, 3))).length, 3);
  await assert.rejects(contextSources.snapshot(ids), /192 KiB/);
  const extra = sources.find(item => !item.available);
  await assert.rejects(contextSources.snapshot([extra.id]), { code: 'source_unavailable' });
  assert.equal((await contextSources.projectSource(extra.id)).status, 'unavailable');
  await assert.rejects(contextSources.snapshot(['../AGENTS.md']), { status: 400 });
  await assert.rejects(contextSources.snapshot([ids[0], ids[0]]), { status: 400 });
});

test('目标项目为关联资料保留目录名额，达到本地上限时仍能重放原回执', t => {
  const { link, projectImports } = fixture(t);
  const limit = importLimits.records - importLimits.activeProjects;
  for (let index = 0; index < limit; index++) {
    const { project } = upload(projectImports, [original], `import-${index}`);
    projectImports.disable(actor, project.id);
  }
  assert.throws(() => upload(projectImports), { code: 'project_import_limit' });
  assert.equal(upload(projectImports, [original], 'import-0').reused, true);
  for (let index = 0; index < importLimits.activeProjects; index++) link();
  const list = projectImportsSchema.parse({ projects: projectImports.list(actor) });
  assert.equal(list.projects.length, importLimits.records);
});

test('逐文件回读纳入结果，超限、非 Markdown、后续关联及撤权均有边界', async t => {
  const { store, link, links, read } = fixture(t);
  const files = Array.from({ length: 21 }, (_, i) => ({ path: 'doc-' + String(i).padStart(2, '0') + '.md', content: '规则' }));
  initializeWorkspaceMono(store, link([...files, { path: 'large.md', content: '大'.repeat(22000) },
    { path: 'client.ts', content: 'export {}' }]));
  link([{ path: 'later.md', content: '后来补充' }]);
  const coverage = async () => (await read(store.project.id, { materials: 1 })).files;
  const rows = await coverage();
  assert.equal(rows.filter(item => item.included).length, 20);
  for (const [path, why] of [['doc-20.md', /20 份/], ['large.md', /64 KiB/], ['client.ts', /\.md/], ['later.md', /后续关联/]]) {
    const row = rows.find(item => item.title.includes(path));
    assert.equal(row.included, false);
    assert.match(row.reason, why);
  }
  const entry = store.mono.read().entries[0];
  links.shift();
  assert.equal((await coverage()).length, 1);
  const denied = await read('entry', { id: entry.id, version: 1 });
  assert.equal(denied.status, 'denied');
  assert.equal(denied.content, undefined);
  assert.equal(denied.change, 'access_lost');
  const gap = (await read('discover', { goal: '开发新功能' })).gaps.find(item => item.id === entry.id);
  assert.equal(gap.change, 'access_lost');
  assert.deepEqual(gap.steps.map(step => step.stepId), ['step-1']);
  assert.equal(gap.resolution.suggestedRead, undefined);
  assert.equal(gap.currentSha256, undefined);
});
