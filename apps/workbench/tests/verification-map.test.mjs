import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { auditVerificationMap } from '../scripts/check-verification-map.mjs';

const execute = promisify(execFile);
const checker = fileURLToPath(new URL('../scripts/check-verification-map.mjs', import.meta.url));

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), 'marchingon-verification-map-'));
  const root = join(parent, 'workbench');
  await mkdir(join(root, 'server'), { recursive: true });
  await mkdir(join(root, 'tests'));
  await writeFile(join(root, 'server/entry.mjs'), 'export const value = 1;\n');
  await writeFile(join(root, 'tests/feature.test.mjs'), "import { test as verify } from 'node:test';\nthrow new Error('映射审计不应执行套件');\nverify('拒绝过期成果', () => {});\n");
  t.after(() => rm(parent, { recursive: true, force: true }));
  const feature = {
    id: 'fixed-artifact', name: '固定成果',
    acceptance: ['过期成果不能进入交付。'],
    implementation: ['server/entry.mjs'],
    verification: { mode: 'automated', suites: [{ file: 'tests/feature.test.mjs', cases: ['拒绝过期成果'] }], procedure: '运行固定套件。' },
    limitations: ['仅覆盖本机技术约束。'],
  };
  const manifest = { schemaVersion: 1, scope: '临时工程的交付约束', features: [feature] };
  return { parent, root, feature, manifest };
}

test('映射审计只解析真实声明，人工与不可用项保持待验证且不执行套件', async t => {
  const { root, manifest, feature } = await fixture(t);
  for (const mode of ['manual', 'unavailable']) {
    manifest.features.push({
      ...feature, id: mode, verification: { mode, suites: [], procedure: `${mode} 需实际负责人核实。` },
    });
  }
  const report = await auditVerificationMap(manifest, { root });
  assert.equal(report.status, 'valid');
  assert.equal(report.executionStatus, 'not-run');
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.gaps.map(gap => gap.mode), ['manual', 'unavailable']);
});

test('测试被删除或只在注释和字符串保留名称时，原自动化映射失效', async t => {
  const { root, manifest } = await fixture(t);
  const suitePath = join(root, 'tests/feature.test.mjs');
  await writeFile(suitePath, "import test from 'node:test';\n// test('拒绝过期成果', () => {});\nconst old = \"test('拒绝过期成果', () => {})\";\ntest('新的无关用例', () => {});\n");
  let report = await auditVerificationMap(manifest, { root });
  assert.equal(report.status, 'invalid');
  assert.match(report.errors.map(error => error.message).join('\n'), /用例未声明或已删除/);
  await rm(suitePath);
  report = await auditVerificationMap(manifest, { root });
  assert.equal(report.status, 'invalid');
  assert.match(report.errors.map(error => error.message).join('\n'), /引用文件缺失/);
});

test('跳过、待办、限定执行和缺少实现的用例不能继续充当自动化依据', async t => {
  const { root, manifest } = await fixture(t);
  const declarations = [
    "test.skip('拒绝过期成果', () => {});",
    "test.todo('拒绝过期成果', () => {});",
    "test.only('拒绝过期成果', () => {});",
    "test('拒绝过期成果', { skip: true }, () => {});",
    "test('拒绝过期成果', { 'sk\\u0069p': true }, () => {});",
    "test('拒绝过期成果', { to\\u0064o: true }, () => {});",
    "test('拒绝过期成果', { todo: '尚未实现' }, () => {});",
    "test('拒绝过期成果', { ['skip']: true }, () => {});",
    "test('拒绝过期成果', { ...options }, () => {});",
    "test('拒绝过期成果');",
  ];
  for (const declaration of declarations) {
    await writeFile(join(root, 'tests/feature.test.mjs'), `import test from 'node:test';\n${declaration}\n`);
    const report = await auditVerificationMap(manifest, { root });
    assert.equal(report.status, 'invalid', declaration);
    assert.ok(report.errors.some(error => error.message.includes('不是可直接核实的静态声明')), declaration);
  }
});

test('实现或套件引用越界、伪装扩展名及符号链接不能通过文件核实', async t => {
  const { parent, root, manifest, feature } = await fixture(t);
  await writeFile(join(parent, 'external.mjs'), 'export const outside = true;\n');
  await symlink(join(parent, 'external.mjs'), join(root, 'server/linked.mjs'));
  for (const file of ['server/../tests/feature.test.mjs', '../external.mjs', 'server\\entry.mjs', 'server/linked.mjs']) {
    feature.implementation = [file];
    const report = await auditVerificationMap(manifest, { root });
    assert.equal(report.status, 'invalid', file);
    assert.ok(report.errors.some(error => error.location.includes('implementation')), file);
  }
  feature.implementation = ['server/entry.mjs'];
  feature.verification.suites[0].file = 'server/entry.mjs';
  const report = await auditVerificationMap(manifest, { root });
  assert.equal(report.status, 'invalid');
  assert.ok(report.errors.some(error => error.location.endsWith('.file')));
});

test('重复功能、空验收、未知字段和缺少自动化入口均给出具体缺口', async t => {
  const { root, manifest, feature } = await fixture(t);
  manifest.features.push(structuredClone(feature));
  feature.acceptance = [];
  feature.verification.suites = [];
  feature.verification.status = 'passed';
  const report = await auditVerificationMap(manifest, { root });
  assert.equal(report.status, 'invalid');
  assert.ok(report.errors.some(error => error.message.includes('功能 ID 重复')));
  assert.ok(report.errors.some(error => error.location.endsWith('.acceptance')));
  assert.ok(report.errors.some(error => error.location.endsWith('.status')));
  assert.ok(report.errors.some(error => error.message.includes('至少一个现有套件')));
});

test('共享契约可登记为实现，但契约文件缺失或链接越界时映射失效', async t => {
  const { parent, root, manifest, feature } = await fixture(t);
  await mkdir(join(root, 'contracts'));
  const contractPath = join(root, 'contracts/acceptance.ts');
  await writeFile(contractPath, 'export const verdicts = ["pass", "fail"] as const;\n');
  feature.implementation = ['contracts/acceptance.ts'];
  assert.equal((await auditVerificationMap(manifest, { root })).status, 'valid');
  await rm(contractPath);
  assert.equal((await auditVerificationMap(manifest, { root })).status, 'invalid');
  await writeFile(join(parent, 'outside.ts'), 'export const external = true;\n');
  await symlink(join(parent, 'outside.ts'), contractPath);
  const report = await auditVerificationMap(manifest, { root });
  assert.equal(report.status, 'invalid');
  assert.ok(report.errors.some(error => error.location.endsWith('implementation[0]') && error.message.includes('实际路径越界')));
});

test('套件语法损坏或相同名称重复声明时，不能仅凭文本匹配保持映射有效', async t => {
  const { root, manifest } = await fixture(t);
  for (const body of [
    "test('拒绝过期成果', () => {",
    "test('拒绝过期成果', () => {}); test('拒绝过期成果', () => {});",
  ]) {
    await writeFile(join(root, 'tests/feature.test.mjs'), `import test from 'node:test';\n${body}\n`);
    const report = await auditVerificationMap(manifest, { root });
    assert.equal(report.status, 'invalid');
    assert.ok(report.errors.some(error => /语法错误|重复声明/.test(error.message)));
  }
});

test('CLI 从其他目录输出可解析 JSON 并对未知参数返回失败', async () => {
  const { stdout } = await execute(process.execPath, [checker, '--json'], { cwd: tmpdir() });
  const report = JSON.parse(stdout);
  assert.equal(report.status, 'valid');
  assert.equal(report.executionStatus, 'not-run');
  assert.ok(report.gaps.some(gap => gap.id === 'production-delivery' && gap.mode === 'unavailable'));
  assert.ok(report.gaps.some(gap => gap.id === 'business-acceptance' && gap.mode === 'manual'));
  await assert.rejects(
    execute(process.execPath, [checker, '--json', '--execute'], { cwd: tmpdir() }),
    error => error.code === 1 && JSON.parse(error.stdout).status === 'invalid',
  );
});
