import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { checkArchitecture } from '../scripts/check-architecture.mjs';

async function project(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'marchingon-architecture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  await mkdir(join(root, 'server'));
  await writeFile(join(root, 'package.json'), JSON.stringify({
    dependencies: { react: '19', 'react-dom': '19', 'lucide-react': '0', playwright: '1' },
  }));
  for (const [file, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), content);
  }
  return root;
}

test('正常浏览器依赖、样式、类型和服务端装配通过边界检查', async t => {
  const root = await project(t, {
    'src/main.tsx': "import {createRoot} from 'react-dom/client'; import './style.css'; export {x} from './feature';",
    'src/feature.ts': "import type {Data} from './types'; export const x: Data = {value: 1};",
    'src/types.ts': 'export interface Data { value: number }',
    'src/style.css': 'body { margin: 0 }',
    'server/index.mjs': "import './feature-manager.mjs';",
    'server/feature-manager.mjs': "import './feature-store.mjs'; await import('playwright');",
    'server/feature-store.mjs': "import {randomUUID} from 'node:crypto'; export const id = randomUUID();",
  });
  const result = checkArchitecture(root);
  assert.equal(result.status, 'valid', JSON.stringify(result.errors));
  assert.equal(result.fileCount, 6);
});

test('经中间模块转出服务端、Node 或开发工具不能进入浏览器依赖', async t => {
  const root = await project(t, {
    'src/main.ts': "import './bridge';",
    'src/bridge.ts': "export * from '../server/store.mjs'; import('node:fs'); import('playwright');",
    'server/store.mjs': 'export const value = 1;',
  });
  const result = checkArchitecture(root);
  assert.equal(result.status, 'invalid');
  assert.equal(result.errors.length, 3);
  assert.ok(result.errors.every(item => item.file === 'src/bridge.ts'));
});

test('动态路径、类型导入和 require 也接受边界检查', async t => {
  const root = await project(t, {
    'src/main.ts': "const x = import(moduleName); type T = import('../server/types').Data; require('fs'); (require)('node:fs'); (require as Function)('node:fs'); import.meta.glob('./*.ts');",
    'server/types.ts': 'export interface Data {}',
  });
  const result = checkArchitecture(root);
  assert.equal(result.status, 'invalid');
  assert.equal(result.errors.length, 6);
});

test('服务端不能导入浏览器、脚本或反向导入启动入口', async t => {
  const root = await project(t, {
    'src/types.ts': 'export const value = 1;',
    'server/index.mjs': '',
    'server/feature.mjs': "import '../src/types.ts'; import '../scripts/task.mjs'; import './index.mjs';",
    'scripts/task.mjs': '',
  });
  assert.equal(checkArchitecture(root).errors.length, 3);
});

test('存储层的间接执行依赖不能通过中间模块隐藏', async t => {
  const root = await project(t, {
    'server/feature-store.mjs': "import './helper.mjs';",
    'server/helper.mjs': "export * from './feature-adapter.mjs';",
    'server/feature-adapter.mjs': "import 'node:child_process';",
  });
  const result = checkArchitecture(root);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0].message, /helper\.mjs → server\/feature-adapter\.mjs/);
});

test('越界符号链接、缺失模块和语法错误不能被记为检查通过', async t => {
  const root = await project(t, {
    'src/main.ts': "import './link.mjs'; import './missing';",
    'src/broken.ts': 'const value = ;',
    'server/store.mjs': 'export const secret = 1;',
  });
  await symlink('../server/store.mjs', join(root, 'src/link.mjs'));
  const result = checkArchitecture(root);
  assert.equal(result.status, 'invalid');
  assert.ok(result.errors.some(item => item.message.includes('符号链接')));
  assert.ok(result.errors.some(item => item.message.includes('无法定位')));
  assert.ok(result.errors.some(item => item.message.includes('无法解析')));
});

test('同层符号链接不能隐藏存储或执行模块的角色', async t => {
  const root = await project(t, {
    'server/data.mjs': "import './work-manager.mjs';",
    'server/work.mjs': 'export const value = 1;',
  });
  await symlink('data.mjs', join(root, 'server/store.mjs'));
  await symlink('work.mjs', join(root, 'server/work-manager.mjs'));
  const result = checkArchitecture(root);
  assert.equal(result.status, 'invalid');
  assert.deepEqual(result.errors.filter(error => error.message.includes('不接受符号链接')).map(error => error.file),
    ['server/store.mjs', 'server/work-manager.mjs']);
});

test('全部业务源码不能绕过 manager 或重新解释原始 purpose', async t => {
  const root = await project(t, {
    'server/browser-verification-manager.mjs': "export const kind = report.purpose?.kind;",
    'server/direct-consumer.mjs': "export const kind = report.purpose.kind;",
    'server/optional-consumer.mjs': "export const kind = value.purpose?.kind;",
    'server/bracket-consumer.mjs': "export const value = source['purpose'];",
    'server/alias-consumer.mjs': "const alias = report.purpose; export const kind = alias.kind;",
    'server/destructured-consumer.mjs': "const { purpose: raw } = report; export const kind = raw.kind;",
    'server/legacy-evidence-consumer.mjs': "export const value = browserVerificationManager.evidence(taskId, id);",
    'src/new-consumer.ts': "export const kind = item.purpose?.kind;",
    'src/feedback-draft.ts': "export function complete(raw: Report, report: Report) { return JSON.stringify(raw.purpose) !== JSON.stringify(report.purpose); }",
  });
  const result = checkArchitecture(root);
  assert.equal(result.status, 'invalid');
  assert.equal(result.errors.length, 7);
  assert.deepEqual(result.errors.map(item => item.file).sort(), [
    'server/alias-consumer.mjs',
    'server/bracket-consumer.mjs',
    'server/destructured-consumer.mjs',
    'server/direct-consumer.mjs',
    'server/legacy-evidence-consumer.mjs',
    'server/optional-consumer.mjs',
    'src/new-consumer.ts',
  ]);
  assert.ok(result.errors.filter(item => item.file !== 'server/legacy-evidence-consumer.mjs').every(item => item.message.includes('evidenceUse')));
  assert.match(result.errors.find(item => item.file === 'server/legacy-evidence-consumer.mjs').message, /taskEvidence/);
});

test('配置提交授权只能由项目接入 manager 签发', async t => {
  const root = await project(t, {
    'server/project-setup-commit.mjs': "export const authorizeProjectSetupCommit = () => ({}); export const assertProjectSetupCommit = () => {};",
    'server/project-setup-manager.mjs': "import { authorizeProjectSetupCommit } from './project-setup-commit.mjs'; const token = authorizeProjectSetupCommit({}); void token;",
    'server/project-setup-store.mjs': "import { assertProjectSetupCommit } from './project-setup-commit.mjs'; const verify = assertProjectSetupCommit; void verify;",
    'server/bypass.mjs': "import { authorizeProjectSetupCommit as issue } from './project-setup-commit.mjs'; const token = issue({}); void token;",
    'server/namespace-bypass.mjs': "import * as commits from './project-setup-commit.mjs'; export const token = commits.authorizeProjectSetupCommit({});",
    'server/reexport-bypass.mjs': "export { authorizeProjectSetupCommit as issue } from './project-setup-commit';",
    'server/dynamic-bypass.mjs': "export const load = () => import('./project-setup-commit.mjs');",
  });
  const result = checkArchitecture(root);
  assert.equal(result.status, 'invalid');
  assert.equal(result.errors.length, 4);
  assert.deepEqual(result.errors.map(item => item.file).sort(), [
    'server/bypass.mjs',
    'server/dynamic-bypass.mjs',
    'server/namespace-bypass.mjs',
    'server/reexport-bypass.mjs',
  ]);
  assert.ok(result.errors.every(item => /配置提交/.test(item.message)));
});

test('项目接入 manager 导入的签发函数不能经局部导出、默认导出或简单包装扩散', async t => {
  const root = await project(t, {
    'server/project-setup-commit.mjs': "export const authorizeProjectSetupCommit = () => ({});",
    'server/project-setup-manager.mjs': "import { authorizeProjectSetupCommit as issue } from './project-setup-commit.mjs'; const token = issue({}); const leak = issue; void token; function local(value) { return issue(value); } export { issue }; export { local }; export default leak; export function issueAgain(value) { return issue(value); } export const wrapper = { issue }; export const arrow = value => issue(value); export const nested = { mint: value => issue(value) };",
  });
  const result = checkArchitecture(root);
  assert.equal(result.status, 'invalid');
  assert.equal(result.errors.length, 7);
  assert.ok(result.errors.every(item => item.file === 'server/project-setup-manager.mjs'));
  assert.ok(result.errors.every(item => /配置提交/.test(item.message)));
});

function featureFiles(name = 'acceptance') {
  const folder = `server/features/${name}`;
  return {
    'contracts/schema.ts': 'export const requestSchema = { parse(value: unknown) { return value; } }; export const responseSchema = requestSchema;',
    'server/contract-validation.mjs': 'export const parseContractInput = (schema, value) => schema.parse(value);',
    [`${folder}/index.mjs`]: "export { createRoutes } from './routes.mjs'; export { createManager } from './manager.mjs';",
    [`${folder}/manager.mjs`]: 'export const createManager = () => ({ save(value) { return value; } });',
    [`${folder}/feature.mjs`]: `import { requestSchema, responseSchema } from '../../../contracts/schema.ts';
      export const feature = { id: '${name}', routes: [
        { id: 'save', method: 'POST', path: '/api/tasks/:taskId/${name}', status: 201,
          requestSchema: requestSchema, responseSchema: responseSchema }
      ] };`,
    [`${folder}/routes.mjs`]: `import { feature } from './feature.mjs';
      import { parseContractInput } from '../../contract-validation.mjs';
      export function createRoutes(manager) {
        function registerRoute(id, handler) { return { id, handler }; }
        return registerRoute('save', value => manager.save(parseContractInput(feature.routes[0].requestSchema, value)));
      }`,
  };
}

test('浏览器与服务端共享纯契约，功能从公共入口装配', async t => {
  const root = await project(t, {
    ...featureFiles(),
    'src/main.ts': "import { requestSchema } from '../contracts/schema.ts'; export const input = requestSchema.parse({});",
    'server/app.mjs': "import { createRoutes, createManager } from './features/acceptance/index.mjs'; createRoutes(createManager());",
  });
  const result = checkArchitecture(root);
  assert.equal(result.status, 'valid', JSON.stringify(result.errors));
});

test('纯契约不能反向依赖 Node、React、浏览器与服务端', async t => {
  const root = await project(t, {
    'src/view.ts': 'export const value = 1;',
    'server/value.mjs': 'export const value = 1;',
    'contracts/broken.ts': "import 'node:fs'; import 'react'; export * from '../src/view.ts'; import('../server/value.mjs');",
  });
  const result = checkArchitecture(root);
  assert.equal(result.status, 'invalid');
  assert.equal(result.errors.length, 4);
  assert.ok(result.errors.every(error => error.file === 'contracts/broken.ts'));
});

test('跨功能的内部静态、动态、类型与重导出均拒绝，公共入口允许', async t => {
  const root = await project(t, {
    ...featureFiles(),
    ...featureFiles('feedback'),
    'server/features/feedback/consumer.mjs': `import '../acceptance/manager.mjs';
      export * from '../acceptance/routes.mjs';
      import('../acceptance/feature.mjs');
      require('../acceptance/manager.mjs');
      import '../acceptance/index.mjs';`,
    'server/direct.ts': "type T = import('./features/acceptance/manager.mjs').Manager;",
  });
  const result = checkArchitecture(root);
  assert.equal(result.status, 'invalid');
  assert.equal(result.errors.filter(error => error.message.includes('不能跨功能导入')).length, 5);
  assert.ok(result.errors.every(error => error.message.includes('公共入口')));
});

test('功能路由未登记、重复装配、遗漏装配和登记函数别名均失败', async t => {
  for (const [name, mutation, expected] of [
    ['未登记', source => source.replace("registerRoute('save', value =>", "registerRoute('rogue', value =>"), /未登记的功能路由/],
    ['重复', source => source.replace("return registerRoute('save'", "registerRoute('save', value => value); return registerRoute('save'"), /实际 2 次/],
    ['遗漏', source => source.replace("return registerRoute('save', value => manager.save(parseContractInput(feature.routes[0].requestSchema, value)));", 'return feature;'), /实际 0 次/],
    ['别名', source => source.replace("return registerRoute('save'", "const route = registerRoute; return route('save'"), /不能取别名/],
  ]) {
    await t.test(name, async t => {
      const files = featureFiles();
      files['server/features/acceptance/routes.mjs'] = mutation(files['server/features/acceptance/routes.mjs']);
      const result = checkArchitecture(await project(t, files));
      assert.equal(result.status, 'invalid');
      assert.ok(result.errors.some(error => expected.test(error.message)), JSON.stringify(result.errors));
    });
  }
});

test('路由请求或响应契约缺失、字符串登记、类型登记与不存在的导出均失败', async t => {
  for (const [name, mutation] of [
    ['无请求契约', source => source.replace('requestSchema: requestSchema,', '')],
    ['无响应契约', source => source.replace('responseSchema: responseSchema', '')],
    ['只登记名称', source => source.replace('responseSchema: responseSchema', "responseSchema: 'responseSchema'")],
    ['仅类型导入', source => source.replace('import { requestSchema, responseSchema }', 'import type { requestSchema, responseSchema }')],
    ['不存在的导出', source => source.replace('requestSchema, responseSchema }', 'requestSchema, missingSchema as responseSchema }')],
  ]) {
    await t.test(name, async t => {
      const files = featureFiles();
      files['server/features/acceptance/feature.mjs'] = mutation(files['server/features/acceptance/feature.mjs']);
      const result = checkArchitecture(await project(t, files));
      assert.equal(result.status, 'invalid');
      assert.ok(result.errors.some(error => /缺少契约登记/.test(error.message)), JSON.stringify(result.errors));
    });
  }
});

test('功能不能另设路径分支或用空壳公共入口跳过装配', async t => {
  const files = featureFiles();
  files['server/features/acceptance/routes.mjs'] += "\nconst bypass = path === '/api/tasks/:taskId/rogue';";
  files['server/features/acceptance/index.mjs'] = "export { createManager } from './manager.mjs';";
  const result = checkArchitecture(await project(t, files));
  assert.equal(result.status, 'invalid');
  assert.ok(result.errors.some(error => /功能路径只能/.test(error.message)));
  assert.ok(result.errors.some(error => /公共入口必须公开/.test(error.message)));
});

test('未登记路径不能用插值模板或常见字符串构造绕过功能路由登记', async t => {
  for (const [name, expression] of [
    ['插值模板', '`/api/tasks/${taskId}/rogue`'],
    ['分段插值模板', '`/api${"/tasks/"}${taskId}/rogue`'],
    ['字符串相加', "'/api' + '/tasks/' + taskId + '/rogue'"],
    ['字符串 concat', "'/api'.concat('/tasks/', taskId, '/rogue')"],
    ['路径数组 join', "['', 'api', 'tasks', taskId, 'rogue'].join('/')"],
  ]) {
    await t.test(name, async t => {
      const files = featureFiles();
      files['server/features/acceptance/routes.mjs'] += `
        export function rogue({ path, taskId }) {
          return path === (${expression}) ? { success: true } : null;
        }`;
      const result = checkArchitecture(await project(t, files));
      assert.equal(result.status, 'invalid');
      assert.ok(result.errors.some(error => error.file === 'server/features/acceptance/routes.mjs'
        && /功能路径只能/.test(error.message)), JSON.stringify(result.errors));
    });
  }
});

test('登记表路由和不构造 API 路径的动态字符串仍可通过', async t => {
  const files = featureFiles();
  files['server/features/acceptance/routes.mjs'] += `
    export const describe = taskId => ({
      title: \`验收任务：\${taskId}\`,
      label: '验收'.concat('：', taskId),
      filename: ['task', taskId, 'report'].join('-'),
      path: feature.routes[0].path,
    });`;
  const result = checkArchitecture(await project(t, files));
  assert.equal(result.status, 'valid', JSON.stringify(result.errors));
});

test('存储层仍不能经功能公共入口间接调用迁入的 manager', async t => {
  const result = checkArchitecture(await project(t, {
    ...featureFiles(),
    'server/feature-store.mjs': "import { createManager } from './features/acceptance/index.mjs'; export const manager = createManager();",
  }));
  assert.equal(result.status, 'invalid');
  assert.ok(result.errors.some(error => error.file === 'server/feature-store.mjs'
    && /存储层不能依赖执行与适配层/.test(error.message)));
});
