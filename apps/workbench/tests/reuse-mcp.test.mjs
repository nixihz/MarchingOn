import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { headersFor, hostedOrigin, issuer, start } from './hosted-identity-fixture.mjs';

const script = fileURLToPath(new URL('../scripts/harness-mcp.mjs', import.meta.url));
const member = { sub: 'hosted-user:e359019c-f108-5628-baa3-fa883bfe4b72', groups: ['engineering'] };
const accessConfig = { issuer, bootstrapOwner: 'ops', groups: [
  { id: 'ops', name: '负责人', claim: 'fixture-group' }, { id: 'dev', name: '开发组', claim: 'engineering' },
] };
const taskDefaults = { title: '核对发布条件', goal: '检查是否涉及存储卷', acceptance: '提供受影响清单与证据' };
const builder = { builderName: '试点成员', builderRole: '研发' };
const reason = '核对测试项目中的发布规范';
const document = { title: '发布前检查', content: '记录存储卷变更范围。' };
const approval = { decision: 'approved', reason, reviewer: '评审声明', maintainer: '维护声明',
  expiresAt: new Date(Date.now() + 86400000).toISOString() };

async function environment(context, hosted = false) {
  const fixture = await start(context, { hosted, enableProjectImports: true, ...(hosted ? {
    accessConfig, mcpGroups: async (_issuer, subject) => subject === member.sub ? member.groups : ['fixture-group'],
  } : {}) });
  async function post(path, input, actor = {}) {
    const response = await fetch(fixture.url(path), { method: 'POST', headers: {
      ...(hosted ? { ...headersFor(fixture.signed(path, { htm: 'POST', ...actor })), Origin: hostedOrigin } : {}),
      'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench',
    }, body: JSON.stringify(input) });
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result.error));
    return result;
  }
  const { project } = await post('/api/projects?project=' + fixture.projectId, {
    name: '复用试点', requestId: randomUUID(), ...(hosted ? { ownerGroupId: 'ops' } : {}),
  });
  async function connect(actor) {
    const client = new Client({ name: 'reuse-fixture', version: '1' });
    context.after(() => client.close());
    if (hosted) {
      const { token } = await post('/api/mcp-tokens', { name: '复用测试', days: '1' }, actor);
      await client.connect(new StreamableHTTPClientTransport(new URL(fixture.url('/api/mcp')), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }));
    } else {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [script, '--port', new URL(fixture.url('/')).port] }));
    }
    return async (name, input = {}, errorCode) => {
      const result = await client.callTool({ name, arguments: { project: project.id, ...input } });
      assert.equal(Boolean(result.isError), Boolean(errorCode), `${name}: ${JSON.stringify(result.content).slice(0, 400)}`);
      if (errorCode) assert.equal(result.structuredContent?.code, errorCode, JSON.stringify(result.content));
      return result.structuredContent;
    };
  }
  const grant = (version, role) => post(`/api/project-access?project=${project.id}`, {
    projectId: project.id, version, requestId: randomUUID(), groupId: 'dev', role,
  });
  return { connect, call: await connect(), grant, project, original: fixture.projectId, post };
}

async function ready(call) {
  const { observation } = await call('create_knowledge_source', { ...document, requestId: randomUUID() });
  const { sourceId, sourceVersion: version, id: observationId } = observation;
  const input = { mode: 'materials', key: 'release', name: '上线检查', sourceIds: [sourceId], capabilityVersionIds: [],
    intendedRole: '研发', taskDefaults, requestId: randomUUID() };
  const { template } = await call('create_project_template', input);
  const freeze = { action: 'ready', reason, templateId: template.id, version: template.version, requestId: randomUUID() };
  await call('transition_project_template', freeze, 'knowledge_not_reusable');
  const { source } = await call('review_knowledge_source', { ...approval, sourceId, version, observationId, requestId: randomUUID() });
  const { template: frozen } = await call('transition_project_template', freeze);
  assert.equal(frozen.usable, true);
  const ref = { templateId: frozen.id, version: frozen.version };
  return { source, input, ref, instance: { ...ref, ...builder, ...taskDefaults, requestId: randomUUID() } };
}

test('stdio 自建知识修订和删除保留请求语义，原始文件与已引用知识不可删除', async context => {
  const { call } = await environment(context);
  const create = { ...document, requestId: randomUUID() };
  const { observation } = await call('create_knowledge_source', create);
  assert.equal((await call('create_knowledge_source', create)).observation.id, observation.id);
  await call('create_knowledge_source', { ...create, content: '修改重放输入' }, 'request_id_conflict');
  const { sourceId } = observation;
  const update = { sourceId, version: observation.sourceVersion, ...document, content: '改为检查存储卷和数据库。', requestId: randomUUID() };
  const updated = await call('revise_knowledge_source', update);
  await call('revise_knowledge_source', { ...update, requestId: randomUUID() }, 'knowledge_version_conflict');
  const detail = await call('get_knowledge_source', { sourceId, content: true });
  assert.equal(detail.content, update.content);
  assert.equal(detail.source.observations.length, 2);
  assert.ok(!JSON.stringify(await call('list_knowledge_sources')).includes(update.content));
  assert.ok(!JSON.stringify(detail.source).includes(document.content));
  const remove = { sourceId, version: updated.observation.sourceVersion, reason, requestId: randomUUID() };
  await call('delete_knowledge_source', remove);
  assert.equal((await call('delete_knowledge_source', remove)).reused, true);
  assert.equal((await call('list_knowledge_sources')).total, 0);
  await call('delete_knowledge_source', { ...remove, sourceId: 'project-product', requestId: randomUUID() }, 'invalid_input');
  const { source } = await ready(call);
  await call('delete_knowledge_source', { ...remove, sourceId: source.id, version: source.version, requestId: randomUUID() }, 'knowledge_in_use');
});

test('托管 MCP 在无宿主项目冻结模板、记录成果、归档恢复并隔离个人实例与权限', async context => {
  const { call, connect, grant } = await environment(context, true);
  const { instance: input, ref, source } = await ready(call);
  const discovery = await call('get_context', { goal: '请帮我做上线检查，准备本次发布' });
  assert.deepEqual(discovery.relatedTemplates.map(item => item.id), [ref.templateId]);
  assert.equal((await call('get_context', { goal: '优化首页图片加载' })).relatedTemplates.length, 0);
  assert.equal((await call('list_tasks')).total, 0);
  const result = await call('instantiate_project_template', input);
  const { instance, task } = result;
  const resumed = await call('resume_work', { taskId: task.id });
  assert.equal(resumed.reuse.bundleId, result.bundle.id);
  assert.equal((await call(resumed.reuse.suggestedRead.tool, resumed.reuse.suggestedRead.arguments)).instance.id, instance.id);
  assert.equal((await call('instantiate_project_template', input)).task.id, task.id);
  assert.equal((await call('list_tasks')).total, 1);
  assert.equal((await call('get_project_template', { templateId: ref.templateId })).instances[0].taskId, task.id);
  const { source: snapshot } = await call('read_context', { taskId: task.id, bundleId: result.bundle.id, sourceId: source.id });
  assert.equal(snapshot.content, document.content);
  const instanceId = instance.id;
  const changes = { instanceId, version: instance.version, requestId: randomUUID(), reason, ...builder, builderRole: '值班研发' };
  const updated = await call('update_onboarding', changes);
  assert.equal(updated.instance.builderRole, '值班研发');
  await call('update_onboarding', { ...changes, requestId: randomUUID() }, 'instance_version_conflict');
  const record = await call('record_progress', { taskId: task.id, scopeVersion: task.scopeVersion, kind: 'artifact',
    text: '已核对本次变更', reference: '预检报告 v1', requestId: randomUUID() });
  const detail = await call('get_onboarding', { instanceId });
  assert.deepEqual(detail.progress.find(item => item.key === 'artifact').evidenceIds, [record.recordId]);
  assert.equal(detail.work.latest.reference, '预检报告 v1');
  await call('update_task', { taskId: task.id, version: record.task.version, status: 'completed' }, 'completion_pending');
  const pending = await call('record_progress', { taskId: task.id, scopeVersion: task.scopeVersion,
    kind: 'next_step', attention: 'acceptance', text: '请负责人核对预检报告', requestId: randomUUID() });
  const accepted = await call('record_progress', { taskId: task.id, scopeVersion: task.scopeVersion,
    kind: 'correction', replaces: pending.recordId, reason: '测试负责人已核对报告', text: '确认通过',
    resolved: true, acceptanceResult: 'passed', requestId: randomUUID() });
  assert.equal((await call('update_task', { taskId: task.id, version: accepted.task.version, status: 'completed' })).task.status, 'completed');
  const archive = { instanceId, version: updated.instance.version, action: 'archive', reason, requestId: randomUUID() };
  const archived = await call('archive_onboarding', archive);
  assert.equal((await call('list_onboarding')).total, 0);
  assert.equal((await call('resume_work', { taskId: task.id })).reuse.archived, true);
  assert.equal((await call('list_onboarding', { includeArchived: true })).instances[0].archived, true);
  assert.equal((await call('get_task', { taskId: task.id })).task.title, taskDefaults.title);
  await call('archive_onboarding', { ...archive, action: 'restore', version: archived.instance.version, requestId: randomUUID() });
  assert.equal((await call('list_onboarding')).instances[0].taskId, task.id);
  await grant(1, 'Viewer');
  const peer = await connect(member);
  assert.equal((await peer('list_project_templates')).templates[0].usable, true);
  await peer('create_knowledge_source', { ...document, requestId: randomUUID() }, 'project_forbidden');
  await peer('instantiate_project_template', input, 'project_forbidden');
  await peer('register_capability_version', { capabilityId: 'task-analysis', maintainer: '开发' }, 'project_forbidden');
  await grant(2, 'Member');
  await peer('get_onboarding', { instanceId }, 'instance_not_found');
  await peer('update_onboarding', changes, 'instance_not_found');
  assert.equal((await peer('list_onboarding')).total, 0);
  assert.deepEqual((await peer('get_project_template', { templateId: ref.templateId })).instances, []);
  assert.deepEqual((await peer('get_knowledge_source', { sourceId: source.id })).impact.references, []);
  await peer('instantiate_project_template', input, 'instance_not_found');
  const { relatedTemplates } = await peer('get_context', { goal: '核对发布条件' });
  assert.equal(relatedTemplates[0].id, ref.templateId);
  const second = await peer('instantiate_project_template', { ...input, templateId: relatedTemplates[0].id,
    builderName: '第二位成员', requestId: randomUUID() });
  assert.notEqual(second.task.id, task.id);
  assert.deepEqual((await peer('get_onboarding', { instanceId: second.instance.id })).progress
    .find(step => step.key === 'artifact').evidenceIds, []);
  await peer('record_progress', { taskId: second.task.id, scopeVersion: second.task.scopeVersion, kind: 'artifact',
    text: '第二位成员的核对结果', reference: '独立预检报告 v2', requestId: randomUUID() });
  assert.equal((await peer('get_onboarding', { instanceId: second.instance.id })).work.latest.reference, '独立预检报告 v2');
  await call('get_onboarding', { instanceId: second.instance.id }, 'instance_not_found');
});

test('冲突建议阻断已冻结模板，撤回和停用保留历史，修订号与请求不可混用', async context => {
  const { call } = await environment(context);
  const { input, ref, instance, source } = await ready(call);
  const created = await call('instantiate_project_template', instance);
  const revise = { ...input, ...ref, name: '新版检查', requestId: randomUUID() };
  const { template } = await call('revise_project_template', revise);
  assert.equal(template.revision, 2);
  await call('revise_project_template', { ...revise, requestId: randomUUID() }, 'template_version_conflict');
  const remove = { action: 'delete', reason, version: template.version, templateId: template.id, requestId: randomUUID() };
  await call('transition_project_template', remove);
  assert.equal((await call('transition_project_template', remove)).reused, true);
  assert.equal((await call('list_project_templates')).total, 1);
  await call('transition_project_template', { ...remove, ...ref, requestId: randomUUID() }, 'template_in_use');
  const { source: captured, observation } = await call('capture_knowledge_source', { sourceId: source.id, version: source.version, requestId: randomUUID() });
  const change = { sourceId: source.id, observationId: observation.id, version: captured.version, kind: 'conflict',
    summary: '生产备份条件与正式规范不一致', requestId: randomUUID() };
  const proposal = await call('propose_knowledge_change', change);
  assert.equal(proposal.source.status, 'conflict');
  assert.equal((await call('list_project_templates')).templates[0].usable, false);
  assert.deepEqual((await call('get_context', { goal: '开始上线检查' })).relatedTemplates, []);
  await call('instantiate_project_template', { ...instance, requestId: randomUUID() }, 'knowledge_not_reusable');
  await call('review_knowledge_source', { sourceId: source.id, observationId: observation.id, version: proposal.source.version,
    decision: 'withdrawn', reason, reviewer: '测试评审', requestId: randomUUID() });
  await call('get_knowledge_source', { sourceId: source.id, content: true }, 'knowledge_not_reusable');
  await call('transition_project_template', { ...ref, action: 'retire', reason, requestId: randomUUID() });
  assert.equal((await call('get_onboarding', { instanceId: created.instance.id })).progress.find(item => item.key === 'context').status, 'blocked');
  assert.equal((await call('list_tasks')).total, 1);
});

test('知识修订后即使恢复原文也需要新的评审，已有 Issue 仍能回读原快照', async context => {
  const { call } = await environment(context);
  const { source, instance, ref } = await ready(call);
  const created = await call('instantiate_project_template', instance);
  const revise = (version, content) => call('revise_knowledge_source', {
    sourceId: source.id, version, title: document.title, content, requestId: randomUUID(),
  });
  const changed = await revise(source.version, '新增预检条件。');
  const reverted = await revise(changed.observation.sourceVersion, document.content);
  assert.equal((await call('get_knowledge_source', { sourceId: source.id })).source.status, 'changed');
  await call('instantiate_project_template', { ...instance, requestId: randomUUID() }, 'knowledge_not_reusable');
  const approvalInput = { ...approval, sourceId: source.id, version: reverted.observation.sourceVersion, requestId: randomUUID() };
  await call('review_knowledge_source', { ...approvalInput, observationId: source.observationId }, 'knowledge_source_changed');
  await call('review_knowledge_source', { ...approvalInput, observationId: reverted.observation.id });
  assert.equal((await call('get_project_template', { templateId: ref.templateId })).template.usable, false);
  const original = await call('read_context', { taskId: created.task.id, bundleId: created.bundle.id, sourceId: source.id });
  assert.equal(original.source.content, document.content);
  assert.equal(original.bundle.stale, true);
});

test('托管 MCP 可维护人工方法，拒绝在新项目借用自动执行器', async context => {
  const { call } = await environment(context, true);
  const catalog = await call('list_capabilities');
  const method = catalog.capabilities.find(item => item.id === 'marchingon-release-delivery');
  assert.equal(method.available, false);
  const { capabilityVersion } = await call('register_capability_version', { capabilityId: method.id, maintainer: '测试' });
  const ref = { versionId: capabilityVersion.id, version: capabilityVersion.version };
  const updated = await call('update_capability_version', { ...ref, maintainer: '值班人', notes: '只在预检时使用' });
  await call('delete_capability_version', ref, 'version_conflict');
  const detail = await call('get_capability_version', { versionId: ref.versionId });
  assert.equal(detail.capabilityVersion.maintainer, '值班人');
  await call('start_evaluation', { versionId: ref.versionId, requestId: randomUUID() }, 'capability_unavailable');
  await call('register_capability_version', { capabilityId: 'task-analysis', maintainer: '测试' }, 'evaluation_unavailable');
  await call('delete_capability_version', { ...ref, version: updated.capabilityVersion.version });
  assert.equal((await call('list_capabilities')).total, 0);
});

test('托管 MCP 普通成员可提交公开缺口，观察者和撤权成员不能提交', async context => {
  const { call, connect, grant } = await environment(context, true);
  await grant(1, 'Member');
  const peer = await connect(member);
  const { observation } = await call('create_knowledge_source', { ...document, requestId: randomUUID() });
  const report = { sourceId: observation.sourceId, version: observation.sourceVersion, kind: 'missing',
    confirmed: true, summary: '发布检查还缺存储卷的确认条件。', requestId: randomUUID() };
  await peer('capture_knowledge_source', { sourceId: report.sourceId, version: report.version, requestId: randomUUID() }, 'project_forbidden');
  const saved = await peer('propose_knowledge_change', report);
  assert.equal((await peer('propose_knowledge_change', report)).proposal.id, saved.proposal.id);
  assert.equal((await call('get_knowledge_source', { sourceId: report.sourceId })).source.proposals.length, 1);
  const viewer = await grant(2, 'Viewer');
  assert.equal(viewer.role, 'Viewer');
  await peer('propose_knowledge_change', report, 'project_forbidden');
  await grant(3, null);
  await peer('get_knowledge_source', { sourceId: report.sourceId, content: true }, 'project_forbidden');
});

test('第二个会话从流程采用已评审的影响分析方法，停用保留原成果且不公开私人 Issue', async t => {
  const { call, connect, grant, project, post, original } = await environment(t, true);
  await grant(1, 'Member');
  const ownerIssue = (await call('record_progress', { title: '甲的未公开排期', goal: '分析渠道筛选', text: '尚未公开的交付日期',
    kind: 'progress', requestId: randomUUID() })).task;
  const title = '渠道筛选影响分析方法';
  const shared = '检查订单列表、筛选参数和渠道服务。核实历史订单中的停用渠道是否仍需显示。';
  const { observation } = await call('create_knowledge_source', { title, content: shared, requestId: randomUUID() });
  const ref = { sourceId: observation.sourceId, observationId: observation.id, version: observation.sourceVersion };
  await call('review_knowledge_source', { ...ref, ...approval, requestId: randomUUID() });
  const defaults = { title: '渠道筛选影响分析', goal: '评估订单列表引入渠道筛选', acceptance: '列明仓库、受影响入口、历史数据和未决口径' };
  const { template: draft } = await call('create_project_template', { mode: 'materials', key: 'channel-analysis', name: title,
    sourceIds: [ref.sourceId], capabilityVersionIds: [], intendedRole: '研发', taskDefaults: defaults, requestId: randomUUID() });
  const { template } = await call('transition_project_template', { templateId: draft.id, version: draft.version, action: 'ready', reason: '已核对公开文本', requestId: randomUUID() });
  const flow = { id: 'analysis', title: '需求影响分析', appliesTo: '评估渠道需求', keywords: ['分析'], inputs: ['需求与当前规则'], templateId: template.id,
    steps: [{ id: 'inspect', instruction: '核对订单规则与未决口径', entries: ['method'], capabilities: ['历史影响检查'], outputs: ['影响范围及证据'] }], completion: defaults.acceptance };
  await post(`/api/mono/${project.id}?project=${project.id}`, { base: 1,
    manual: [{ id: 'method', summary: title, scope: '渠道', sourceId: ref.sourceId }], workflows: [flow] });
  const peer = await connect(member);
  const before = await peer('get_context', { goal: '分析渠道筛选', workflowId: flow.id });
  assert.equal(before.workflow.methods.template.id, template.id);
  assert.equal(before.workflow.methods.template.revision, 1);
  assert.equal(before.workflow.methods.template.usable, true);
  assert.equal(before.workflow.methods.template.taskDefaults.acceptance, defaults.acceptance);
  assert.deepEqual(before.workflow.methods.capabilities, [{ stepId: 'inspect', requirement: '历史影响检查', status: 'unregistered' }]);
  assert.equal(before.relatedCount, 0);
  assert.equal((await peer('get_project_template', { templateId: template.id })).instances.length, 0);
  assert.equal((await peer('get_knowledge_source', { sourceId: ref.sourceId, content: true })).content, shared);
  const request = { ...builder, ...defaults, templateId: template.id, version: template.version, requestId: randomUUID() };
  const adopted = await peer('instantiate_project_template', request);
  assert.notEqual(adopted.task.id, ownerIssue.id);
  assert.equal((await peer('instantiate_project_template', request)).task.id, adopted.task.id);
  const finding = 'orders-web 的订单列表和查询参数需更新；channel-api 负责渠道状态。历史订单保留停用渠道编号，是否筛选停用渠道待负责人决定。';
  const receipt = await peer('record_progress', { taskId: adopted.task.id, scopeVersion: adopted.task.scopeVersion, kind: 'artifact',
    text: finding, reference: '渠道筛选影响清单 v1', basis: before.basis, requestId: randomUUID() });
  const continued = await (await connect(member))('resume_work', { taskId: adopted.task.id });
  assert.deepEqual(continued.artifacts.map(item => [item.id, item.text]), [[receipt.recordId, finding]]);
  assert.equal(continued.reuse.revision, 1);
  assert.doesNotMatch(JSON.stringify(continued), /甲的未公开排期|尚未公开的交付日期/);
  assert.deepEqual((await call('get_project_template', { templateId: template.id })).instances, []);
  const retired = (await call('transition_project_template', { templateId: template.id, version: template.version,
    action: 'retire', reason: '隔离演练停用', requestId: randomUUID() })).template;
  await peer('instantiate_project_template', { ...request, version: retired.version, requestId: randomUUID() }, 'template_not_ready');
  assert.equal((await peer('get_context', { goal: '分析渠道筛选', workflowId: flow.id })).workflow.methods.template.usable, false);
  assert.equal((await peer('resume_work', { taskId: adopted.task.id })).artifacts[0].id, receipt.recordId);
  await call('get_project_template', { project: original, templateId: template.id }, 'reuse_unavailable');
});
