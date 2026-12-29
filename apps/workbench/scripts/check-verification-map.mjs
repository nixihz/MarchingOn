import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const workbenchRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const modes = new Set(['automated', 'manual', 'unavailable']);
const text = value => typeof value === 'string' && value.trim().length > 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const within = (root, path) => {
  const part = relative(root, path);
  return part !== '' && part !== '..' && !part.startsWith('../') && !isAbsolute(part);
};

function declaredCases(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (tree.parseDiagnostics.length) throw new Error('测试文件存在语法错误，无法核实用例声明。');
  const testNames = new Set();
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || statement.moduleSpecifier.text !== 'node:test') continue;
    if (statement.importClause?.name) testNames.add(statement.importClause.name.text);
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const binding of bindings.elements) {
        if ((binding.propertyName || binding.name).text === 'test') testNames.add(binding.name.text);
      }
    }
  }
  const cases = new Map();
  for (const statement of tree.statements) {
    if (!ts.isExpressionStatement(statement)) continue;
    const call = ts.isAwaitExpression(statement.expression) ? statement.expression.expression : statement.expression;
    if (!ts.isCallExpression(call)) continue;
    const called = call.expression;
    const member = ts.isPropertyAccessExpression(called);
    const name = member ? called.expression : called;
    if (!ts.isIdentifier(name) || !testNames.has(name.text)) continue;
    const title = call.arguments[0];
    if (!title || !(ts.isStringLiteral(title) || ts.isNoSubstitutionTemplateLiteral(title))) continue;
    const option = call.arguments[1];
    let eligible = !member;
    if (option && ts.isObjectLiteralExpression(option)) {
      for (const property of option.properties) {
        if (!ts.isPropertyAssignment(property) || ts.isComputedPropertyName(property.name)) { eligible = false; continue; }
        const key = property.name.text;
        if (['skip', 'todo', 'only'].includes(key) && property.initializer.kind !== ts.SyntaxKind.FalseKeyword) eligible = false;
      }
    } else if (option && !(ts.isArrowFunction(option) || ts.isFunctionExpression(option))) {
      eligible = false;
    }
    const callback = call.arguments.at(-1);
    if (!callback || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) eligible = false;
    const previous = cases.get(title.text);
    cases.set(title.text, { eligible: eligible && !previous, duplicate: Boolean(previous) });
  }
  return cases;
}

export async function auditVerificationMap(manifest, { root = workbenchRoot } = {}) {
  const errors = [];
  const gaps = [];
  const counts = { automated: 0, manual: 0, unavailable: 0 };
  const suites = new Set();
  const ids = new Set();
  const parsedSuites = new Map();
  const rootPath = await realpath(root);
  const error = (location, message) => errors.push({ location, message });
  function fields(value, expected, location) {
    if (!object(value)) { error(location, '必须是对象。'); return false; }
    for (const key of Object.keys(value)) {
      if (!expected.includes(key)) error(`${location}.${key}`, '未知字段；请检查拼写或更新映射协议。');
    }
    return true;
  }
  function strings(value, location) {
    if (!Array.isArray(value) || !value.length || value.some(item => !text(item))) {
      error(location, '必须是非空文本数组。');
      return false;
    }
    if (new Set(value).size !== value.length) error(location, '不允许重复条目。');
    return true;
  }
  async function fileReference(value, kind, location) {
    const allowed = kind === 'suite' ? /^tests\/.+\.test\.mjs$/ : /^(server|src|scripts|contracts)\/.+\.(mjs|ts|tsx|json)$/;
    if (!text(value) || !allowed.test(value) || value.includes('\\') || value.split('/').some(part => ['.', '..', ''].includes(part))) {
      error(location, kind === 'suite' ? '须引用 tests/ 内的 .test.mjs 文件，禁止越界路径。' : '须引用 server/、src/、scripts/ 或 contracts/ 内的实现文件，禁止越界路径。');
      return null;
    }
    try {
      const candidate = resolve(rootPath, value);
      const actual = await realpath(candidate);
      const expectedDirectory = resolve(rootPath, value.split('/')[0]);
      if (!within(expectedDirectory, actual) || !(await stat(actual)).isFile()) throw new Error('boundary');
      return actual;
    } catch {
      error(location, '引用文件缺失、不是普通文件或实际路径越界。');
      return null;
    }
  }
  if (fields(manifest, ['schemaVersion', 'scope', 'features'], 'map')) {
    if (manifest.schemaVersion !== 1) error('map.schemaVersion', '只支持版本 1。');
    if (!text(manifest.scope)) error('map.scope', '须说明本映射覆盖的范围。');
    if (!Array.isArray(manifest.features) || !manifest.features.length) error('map.features', '须登记至少一项功能。');
    else for (const [index, feature] of manifest.features.entries()) {
      const location = `features[${index}]`;
      if (!fields(feature, ['id', 'name', 'acceptance', 'implementation', 'verification', 'limitations'], location)) continue;
      if (!text(feature.id) || !/^[a-z][a-z0-9-]*$/.test(feature.id)) error(`${location}.id`, '须使用稳定的小写英文功能 ID。');
      else if (ids.has(feature.id)) error(`${location}.id`, `功能 ID 重复：${feature.id}。`);
      else ids.add(feature.id);
      if (!text(feature.name)) error(`${location}.name`, '须填写用户能理解的功能名称。');
      strings(feature.acceptance, `${location}.acceptance`);
      strings(feature.limitations, `${location}.limitations`);
      if (strings(feature.implementation, `${location}.implementation`)) {
        for (const [i, file] of feature.implementation.entries()) await fileReference(file, 'implementation', `${location}.implementation[${i}]`);
      }
      const verification = feature.verification;
      if (!fields(verification, ['mode', 'suites', 'procedure'], `${location}.verification`)) continue;
      if (!modes.has(verification.mode)) error(`${location}.verification.mode`, '须明确为 automated、manual 或 unavailable。');
      else counts[verification.mode]++;
      if (!text(verification.procedure)) error(`${location}.verification.procedure`, '须说明检查如何运行或目前缺少什么条件。');
      if (!Array.isArray(verification.suites)) {
        error(`${location}.verification.suites`, '须填写套件数组；人工或不可用项使用空数组。');
        continue;
      }
      if (verification.mode !== 'automated') {
        if (verification.suites.length) error(`${location}.verification.suites`, '人工或不可用项不能同时声明自动化套件，请拆分验收范围。');
        if (modes.has(verification.mode)) gaps.push({ id: feature.id, name: feature.name, mode: verification.mode, procedure: verification.procedure });
        continue;
      }
      if (!verification.suites.length) error(`${location}.verification.suites`, '自动化验收必须引用至少一个现有套件及用例。');
      const featureSuites = new Set();
      for (const [i, suite] of verification.suites.entries()) {
        const suiteLocation = `${location}.verification.suites[${i}]`;
        if (!fields(suite, ['file', 'cases'], suiteLocation)) continue;
        if (featureSuites.has(suite.file)) error(`${suiteLocation}.file`, '同一功能内不重复登记套件。');
        featureSuites.add(suite.file);
        const actual = await fileReference(suite.file, 'suite', `${suiteLocation}.file`);
        const validCases = strings(suite.cases, `${suiteLocation}.cases`);
        if (!actual || !validCases) continue;
        suites.add(suite.file);
        try {
          if (!parsedSuites.has(actual)) parsedSuites.set(actual, declaredCases(suite.file, await readFile(actual, 'utf8')));
          const declarations = parsedSuites.get(actual);
          for (const title of suite.cases) {
            const declaration = declarations.get(title);
            if (!declaration) error(`${suiteLocation}.cases`, `用例未声明或已删除：${title}。`);
            else if (!declaration.eligible) error(`${suiteLocation}.cases`, `用例被跳过、标为待办、限定执行、重复声明或不是可直接核实的静态声明：${title}。`);
          }
        } catch (cause) {
          error(`${suiteLocation}.file`, cause.message);
        }
      }
    }
  }
  return {
    schemaVersion: 1, status: errors.length ? 'invalid' : 'valid', executionStatus: 'not-run',
    scope: text(manifest?.scope) ? manifest.scope : null,
    counts: { features: ids.size, ...counts, suites: suites.size }, gaps, errors,
    limitation: '只核实功能映射、文件与静态用例声明；没有执行测试，不代表业务验收或发布资格。',
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some(argument => argument !== '--json') || args.length > 1) throw new Error('用法：node scripts/check-verification-map.mjs [--json]');
  const manifest = JSON.parse(await readFile(resolve(workbenchRoot, 'verification-map.json'), 'utf8'));
  const report = await auditVerificationMap(manifest);
  if (args.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`功能映射 ${report.status}：${report.counts.features} 项功能，${report.counts.automated} 项自动化映射，${report.counts.manual} 项人工验收，${report.counts.unavailable} 项尚不可用。`);
    for (const gap of report.gaps) console.log(`待验证 ${gap.id} (${gap.mode})：${gap.procedure}`);
    for (const item of report.errors) console.error(`${item.location}：${item.message}`);
    console.log(report.limitation);
  }
  process.exitCode = report.status === 'valid' ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => {
    if (process.argv.includes('--json')) console.log(JSON.stringify({ status: 'invalid', executionStatus: 'not-run', errors: [{ location: 'map', message: error.message }] }));
    else console.error(error.message);
    process.exitCode = 1;
  });
}
