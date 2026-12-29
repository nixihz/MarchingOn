import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createContextRetrieval } from '../server/project-context.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const task = (goal, contexts = []) => ({ title: goal, goal, acceptance: '可从实际证据定位行为与约束。', contexts });

async function fixture(t, files, overrides = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'context-retrieval-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [relative, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), content);
  }
  const target = { id: 'fixture', name: '隔离项目', rootPath: root, includePaths: ['src', 'api', 'AGENTS.md', 'Taskfile.yml'],
    aliases: { '@/': 'src/' }, ...overrides };
  return { root, target, engine: createContextRetrieval({ targets: [target] }) };
}

test('自然需求通过中文标签和具名聚合导出找到实现、测试及协议候选', async t => {
  const { engine } = await fixture(t, {
    'AGENTS.md': '# 开发规范\n先判断接口错误。\n',
    'Taskfile.yml': 'version: "3"\ntasks:\n  publish:\n    desc: 发布审批后执行\n',
    'src/invoice.vue': "import { exportInvoice } from '@/services'\n// 水星发票导出后应展示下载结果\nexportInvoice()\n",
    'src/services/index.ts': "export * from './invoice'\nexport * from './unrelated'\n",
    'src/services/invoice.ts': 'export function exportInvoice() { return ApiClient.invoiceService.invoiceExport({}) }\n',
    'src/services/unrelated.ts': 'export function unrelated() { return 1 }\n',
    'src/invoice.test.ts': "import { exportInvoice } from './services/invoice'\n// 校验导出空结果\n",
    'api/invoice.proto': 'service InvoiceService {\n rpc InvoiceExport(Req) returns (Resp) { option (google.api.http) = {get: "/invoice/export"}; }\n}\n',
  });
  const result = await engine.assemble({ targetId: 'fixture', task: task('水星发票导出没有下载结果') });
  const paths = result.sources.map(source => source.path);
  assert.ok(paths.includes('src/invoice.vue'));
  assert.ok(paths.includes('src/services/invoice.ts'));
  assert.ok(paths.includes('src/invoice.test.ts'));
  assert.ok(paths.includes('api/invoice.proto'));
  assert.ok(result.edges.some(edge => edge.kind === 'named-reexport' && edge.to === 'src/services/invoice.ts' && edge.strength === 'resolved'));
  assert.ok(result.edges.some(edge => edge.kind === 'api-client-contract' && edge.strength === 'candidate'));
  assert.equal(result.coverage.rules.status, 'evidence');
  assert.equal(result.coverage.release.status, 'evidence');
  assert.equal(await engine.assertFresh(result), true);
});

test('任务 notes 与源文件后半段中的业务词参与检索', async t => {
  const { engine } = await fixture(t, {
    'src/alpha.ts': `${Array.from({ length: 220 }, (_, i) => `const fillerWord${i} = ${i}`).join('\n')}\n// 水星结算折扣需要保留精度\nexport function mercuryDiscount() {}\n`,
    'src/beta.ts': '// 金星返款凭证显示附件\nexport function venusReceipt() {}\n',
    'AGENTS.md': '项目规范',
  });
  const result = await engine.assemble({ targetId: 'fixture', task: task('处理问题', [{ title: '背景', source: '业务访谈', notes: '水星结算折扣需要保留精度' }]) });
  const source = result.sources.find(item => item.path === 'src/alpha.ts');
  assert.ok(source);
  assert.ok(source.locator.ranges.some(range => range.startLine <= 221 && range.endLine >= 221));
  assert.ok(source.content.includes('水星结算折扣'));
  assert.ok(!result.sources.some(item => item.path === 'src/beta.ts'));
});

test('更换业务对象会改变召回，模糊目标保持待确认', async t => {
  const { engine } = await fixture(t, {
    'src/mercury.ts': '// 水星发票打印金额\nexport function mercuryInvoice() {}\n',
    'src/venus.ts': '// 金星退款附件凭证\nexport function venusRefund() {}\n',
    'AGENTS.md': '项目规范',
  });
  const first = await engine.assemble({ targetId: 'fixture', task: task('水星发票打印金额有误') });
  const second = await engine.assemble({ targetId: 'fixture', task: task('金星退款附件凭证显示错误') });
  assert.ok(first.sources.some(source => source.path === 'src/mercury.ts'));
  assert.ok(!first.sources.some(source => source.path === 'src/venus.ts'));
  assert.ok(second.sources.some(source => source.path === 'src/venus.ts'));
  const vague = await engine.assemble({ targetId: 'fixture', task: task('优化后台体验') });
  assert.ok(vague.gaps.some(gap => gap.kind === 'requirement'));
  assert.notEqual(vague.coverage.code.status, 'evidence');
});

test('拒绝父目录符号链接、敏感文件、凭据字面值、生成物与非 UTF-8', async t => {
  const { root, engine } = await fixture(t, {
    'src/safe.ts': '// 水星发票导出\nexport function exportMercuryInvoice() {}\n',
    'src/config.ts': 'export const password = "canary-password-value-123"; // 水星发票导出\n',
    'src/.env': 'PASSWORD=never-read-this',
    'src/credentials.ts': 'export const secret = "never-read-this"',
    'src/fake.pb.go': '// 水星发票导出 generated',
    'src/bad.ts': Buffer.from([0xff, 0xfe, 0x11]),
    'AGENTS.md': '项目规范',
  });
  const outside = await mkdtemp(path.join(tmpdir(), 'context-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, 'private.ts'), '// 水星发票导出 never-read-outside');
  await symlink(outside, path.join(root, 'src', 'linked'));
  const result = await engine.assemble({ targetId: 'fixture', task: task('水星发票导出') });
  assert.ok(result.sources.some(source => source.path === 'src/safe.ts'));
  assert.ok(!result.sources.some(source => /config|credentials|\.env|\.pb\.go|bad|linked/.test(source.path)));
  assert.ok(result.diagnostics.skipped.some(item => item.path === 'src/linked' && item.reason === 'context_symlink_rejected'));
  assert.ok(result.diagnostics.skipped.some(item => item.path === 'src/config.ts' && item.reason === 'context_sensitive_content'));
});

test('节选行范围可回读，重算节选 hash 不能伪造资料内容', async t => {
  const { root, engine } = await fixture(t, {
    'src/invoice.ts': '// 水星发票导出\nexport function mercuryInvoiceExport() { return 1 }\n',
    'AGENTS.md': '项目规范',
  });
  const result = await engine.assemble({ targetId: 'fixture', task: task('水星发票导出') });
  const source = result.sources.find(item => item.kind === 'code');
  const original = await readFile(path.join(root, source.path), 'utf8');
  assert.equal(source.fileSha256, hash(original));
  for (const range of source.locator.ranges) assert.ok(source.content.includes(original.split('\n').slice(range.startLine - 1, range.endLine).join('\n')));
  const forged = structuredClone(result);
  forged.sources[0].content = '伪造业务结论';
  forged.sources[0].sha256 = hash(forged.sources[0].content);
  await assert.rejects(engine.assertFresh(forged), { code: 'context_assembly_invalid' });
  const pathForged = structuredClone(result);
  pathForged.sources[0].path = '../outside.ts';
  await assert.rejects(engine.assertFresh(pathForged), { code: 'context_assembly_invalid' });
});

test('选择文件变化总会失效，未选文件变化仅允许跳过覆盖重验', async t => {
  const { root, engine, target } = await fixture(t, {
    'src/invoice.ts': '// 水星发票导出\nexport function mercuryInvoiceExport() { return 1 }\n',
    'src/unrelated.ts': 'export function unrelated() { return 1 }\n',
    'AGENTS.md': '项目规范',
  });
  const result = await engine.assemble({ targetId: 'fixture', task: task('水星发票导出') });
  assert.ok(!result.sources.some(source => source.path === 'src/unrelated.ts'));
  await writeFile(path.join(root, 'src/unrelated.ts'), 'export function unrelated() { return 2 }\n');
  await assert.rejects(engine.assertFresh(result), { code: 'context_index_changed' });
  assert.equal(await engine.assertFresh(result, { checkIndex: false }), true);
  const changedCatalog = createContextRetrieval({ targets: [{ ...target, includePaths: [...target.includePaths, 'other'] }] });
  await assert.rejects(changedCatalog.assertFresh(result, { checkIndex: false }), { code: 'context_catalog_changed' });
  await writeFile(path.join(root, 'src/invoice.ts'), '// 水星发票导出\nexport function mercuryInvoiceExport() { return 2 }\n');
  await assert.rejects(engine.assertFresh(result, { checkIndex: false }), { code: 'context_sources_changed' });
});

test('读取预算与输出预算截断必须留下缺口，不把规范当实现', async t => {
  const { engine } = await fixture(t, {
    'src/one.ts': '// 水星发票导出\nexport function mercuryInvoiceExport() {}\n',
    'src/two.ts': '// 水星发票导出第二实现\n',
    'src/three.ts': '// 水星发票导出第三实现\n',
    'AGENTS.md': '水星发票开发规范',
  }, { limits: { maxFiles: 1, maxEntries: 4, maxOutputBytes: 80 } });
  const result = await engine.assemble({ targetId: 'fixture', task: task('水星发票导出') });
  assert.ok(result.diagnostics.truncated);
  assert.ok(result.gaps.some(gap => gap.kind === 'budget'));
  assert.equal(result.coverage.code.status, 'gap');
  assert.ok(result.diagnostics.scannedFiles <= 1);
});

test('窄屏意图词支持 CSS 候选并明确标为启发式', async t => {
  const { engine } = await fixture(t, {
    'src/layout.css': '@media (max-width: 640px) { .app { min-width: 1200px; overflow: hidden; } }\n',
    'src/shell.vue': "import './layout.css'\n// 业务工作台\n",
    'src/unrelated.ts': 'export const answer = 42\n',
    'AGENTS.md': '项目规范',
  });
  const result = await engine.assemble({ targetId: 'fixture', task: task('手机窄屏出现横向溢出') });
  assert.ok(result.sources.some(source => source.path === 'src/layout.css' && source.reasons.some(reason => reason.kind === 'intent-heuristic')));
  assert.ok(result.diagnostics.expansions.some(expansion => expansion.terms.includes('overflow')));
});

test('只有检查命令的 Taskfile 不构成发布入口证据', async t => {
  const { engine } = await fixture(t, {
    'src/invoice.ts': '// 水星发票导出\nexport function mercuryInvoiceExport() {}\n',
    'Taskfile.yml': 'version: "3"\ntasks:\n  lint:\n    cmds: [eslint .]\n  test:\n    cmds: [node --test]\n',
    'AGENTS.md': '项目规范',
  });
  const result = await engine.assemble({ targetId: 'fixture', task: task('水星发票导出') });
  assert.equal(result.coverage.release.status, 'gap');
  assert.ok(result.gaps.some(gap => gap.kind === 'release'));
});

test('未选新文件耗尽扫描预算后，历史选中正文仍可独立核实', async t => {
  const { root, engine } = await fixture(t, {
    'src/z-invoice.ts': '// 水星发票导出\nexport function mercuryInvoiceExport() {}\n',
    'AGENTS.md': '项目规范',
  }, { limits: { maxFiles: 2 } });
  const result = await engine.assemble({ targetId: 'fixture', task: task('水星发票导出') });
  assert.ok(result.sources.some(source => source.path === 'src/z-invoice.ts'));
  await writeFile(path.join(root, 'src/a-unrelated.ts'), 'export const a = 1\n');
  await writeFile(path.join(root, 'src/b-unrelated.ts'), 'export const b = 1\n');
  assert.equal(await engine.assertFresh(result, { checkIndex: false }), true);
  await assert.rejects(engine.assertFresh(result));
});

test('小文件保留函数后半段清理与回归断言，不因关键词窗口丢失行为', async t => {
  const implementation = `// 水星发票列表请求失败\nexport function loadMercuryInvoices() {\n${'  const pending = true\n'.repeat(80)}  clearList()\n  onUnmounted(() => { disposed = true })\n}\n`;
  const regression = `import { loadMercuryInvoices } from './invoice'\n// 水星发票失败回归\n${'// 组织请求与响应场景\n'.repeat(80)}assert.equal(disposedWrites, 0)\n`;
  const { engine } = await fixture(t, {
    'src/invoice.ts': implementation,
    'src/invoice.test.ts': regression,
    'AGENTS.md': '项目规范',
  });
  const result = await engine.assemble({ targetId: 'fixture', task: task('水星发票列表请求失败') });
  for (const [filePath, original] of [['src/invoice.ts', implementation], ['src/invoice.test.ts', regression]]) {
    const source = result.sources.find(item => item.path === filePath);
    assert.ok(source);
    assert.deepEqual(source.locator.ranges, [{ startLine: 1, endLine: original.split('\n').length }]);
    assert.ok(source.content.endsWith(original));
  }
  assert.equal(result.retrievalVersion, 'local-evidence-v2');
  assert.equal(await engine.assertFresh(result), true);
});

test('12 KiB 边界保留全文，大文件仍采用可回读的有界节选', async t => {
  const prefix = '// 水星发票打印\n';
  const suffix = '结尾完整';
  const boundary = prefix + ' '.repeat(12 * 1024 - Buffer.byteLength(prefix + suffix)) + suffix;
  const large = `// 金星退款金额\n${'// 中间占位内容不含查询词\n'.repeat(1000)}export function finalCleanup() {}\n`;
  const { engine } = await fixture(t, {
    'src/mercury.ts': boundary,
    'src/venus.ts': large,
    'AGENTS.md': '项目规范',
  });
  assert.equal(Buffer.byteLength(boundary), 12 * 1024);
  const small = await engine.assemble({ targetId: 'fixture', task: task('水星发票打印') });
  assert.ok(small.sources.find(item => item.path === 'src/mercury.ts').content.endsWith(boundary));
  const big = await engine.assemble({ targetId: 'fixture', task: task('金星退款金额') });
  const source = big.sources.find(item => item.path === 'src/venus.ts');
  assert.ok(source);
  assert.ok(source.locator.ranges.at(-1).endLine < large.split('\n').length);
  assert.ok(source.bytes < source.fileBytes);
  assert.equal(await engine.assertFresh(big), true);
});

test('多份小文件全文超过 128 KiB 时保留总输出上限和缺口', async t => {
  const files = { 'AGENTS.md': '项目规范' };
  files['src/invoice.ts'] = `${Array.from({ length: 14 }, (_, i) => `import './part${i}'`).join('\n')}\n// 水星发票列表请求失败\nexport function mercuryInvoiceList() {}\n`;
  for (let i = 0; i < 14; i++) files[`src/part${i}.ts`] = `// 水星发票列表请求失败\nexport function entry${i}() {}\n${'const pendingState = false\n'.repeat(440)}`;
  const { engine } = await fixture(t, files);
  assert.ok(Object.values(files).every(content => Buffer.byteLength(content) <= 12 * 1024));
  const result = await engine.assemble({ targetId: 'fixture', task: task('水星发票列表请求失败') });
  assert.ok(result.diagnostics.truncated);
  assert.ok(result.gaps.some(gap => gap.kind === 'budget'));
  assert.ok(result.diagnostics.outputBytes <= 128 * 1024);
  assert.equal(result.diagnostics.outputBytes, result.sources.reduce((sum, source) => sum + source.bytes, 0));
  assert.ok(result.sources.filter(source => source.kind === 'code').length < 14);
});
