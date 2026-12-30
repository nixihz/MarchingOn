export async function workflowMethods(flow, { reuseManager, evaluationManager }) {
  const requirements = flow.steps.flatMap(step => step.capabilities.map(requirement => ({ stepId: step.id, requirement })));
  const catalog = requirements.length && evaluationManager ? await evaluationManager.catalog().catch(() => null) : null;
  const capabilities = requirements.map(item => {
    if (!catalog && evaluationManager) return { ...item, status: 'unavailable' };
    const matches = catalog?.capabilities.filter(cap => [cap.id, cap.title, cap.name].includes(item.requirement)
      || cap.registeredVersions.some(version => version.id === item.requirement)) ?? [];
    if (matches.length !== 1) return { ...item, status: matches.length ? 'ambiguous' : 'unregistered' };
    const [cap] = matches;
    const exact = cap.registeredVersions.find(version => version.id === item.requirement);
    const versions = (exact ? [exact] : cap.registeredVersions).filter(version => version.status === 'enabled' && !version.stale && version.enabledEvalId);
    return { ...item, capabilityId: cap.id, status: !cap.available ? 'unavailable' : versions.length === 1 ? 'available' : versions.length ? 'ambiguous' : 'unverified',
      ...(cap.available && versions.length === 1 ? { versionId: versions[0].id } : {}) };
  });
  if (!flow.templateId) return { capabilities };
  let template;
  try { template = (await reuseManager?.getTemplate(flow.templateId))?.template; }
  catch (error) { if (error.status !== 404) throw error; }
  if (!template) return { capabilities, template: { id: flow.templateId, usable: false, blockers: [{ message: '当前项目没有这个模板版本，请联系流程维护者。' }] } };
  const { id, name, mode, revision, version, usable, blockers, taskDefaults } = template;
  return { capabilities, template: { id, name, mode, revision, version, usable, blockers, taskDefaults } };
}
