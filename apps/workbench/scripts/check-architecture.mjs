import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
const codeExtensions = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']);
const browserPackages = new Set(['react', 'react-dom', 'lucide-react', 'markdown-it', '@dagrejs/dagre']);
const builtins = new Set(builtinModules.flatMap(name => [name, `node:${name}`]));
const inside = (root, file) => {
  const part = relative(root, file);
  return part === '' || (!part.startsWith(`..${sep}`) && part !== '..' && !isAbsolute(part));
};
const packageName = name => name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0];

function checkFeatureModules(root, sources, graph, report) {
  const boundary = resolve(root, 'server/features');
  const contracts = resolve(root, 'contracts');
  const groups = new Map();
  for (const [file, source] of sources) {
    if (!inside(boundary, file)) continue;
    const name = relative(boundary, file).split(sep)[0];
    if (!groups.has(name)) groups.set(name, new Map());
    groups.get(name).set(file, source);
  }
  const exported = (source, name) => source?.statements.some(statement =>
    ts.isVariableStatement(statement)
    && statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)
    && statement.declarationList.declarations.some(item => ts.isIdentifier(item.name) && item.name.text === name));
  const fields = node => {
    if (!node || !ts.isObjectLiteralExpression(node)) return null;
    const result = new Map();
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property)
        || (!ts.isIdentifier(property.name) && !ts.isStringLiteralLike(property.name))
        || result.has(property.name.text)) return null;
      result.set(property.name.text, property.initializer);
    }
    return result;
  };
  const literal = node => node && ts.isStringLiteralLike(node) ? node.text : null;
  const prefixes = new WeakMap();
  function stringPrefix(node) {
    if (prefixes.has(node)) return prefixes.get(node);
    let result = { text: '', complete: false };
    const append = part => {
      if (result.complete) result = { text: result.text + part.text, complete: part.complete };
    };
    // 只读取常见构造的确定前缀，遇到动态值就停止，避免执行表达式或猜测运行结果。
    if (ts.isStringLiteralLike(node)) result = { text: node.text, complete: true };
    else if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)
      || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) result = stringPrefix(node.expression);
    else if (ts.isTemplateExpression(node)) {
      result = { text: node.head.text, complete: true };
      for (const span of node.templateSpans) {
        append(stringPrefix(span.expression));
        append({ text: span.literal.text, complete: true });
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      result = stringPrefix(node.left);
      append(stringPrefix(node.right));
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const receiver = node.expression.expression;
      if (node.expression.name.text === 'concat') {
        result = stringPrefix(receiver);
        for (const argument of node.arguments) append(stringPrefix(argument));
      } else if (node.expression.name.text === 'join' && ts.isArrayLiteralExpression(receiver)
        && node.arguments.length === 1) {
        const separator = stringPrefix(node.arguments[0]);
        if (separator.complete) {
          result = { text: '', complete: true };
          for (const [index, element] of receiver.elements.entries()) {
            if (index) append(separator);
            append(stringPrefix(element));
          }
        }
      }
    }
    prefixes.set(node, result);
    return result;
  }
  for (const [name, files] of groups) {
    const folder = resolve(boundary, name);
    const entry = resolve(folder, 'index.mjs');
    const manifest = resolve(folder, 'feature.mjs');
    const routesFile = resolve(folder, 'routes.mjs');
    const validation = resolve(root, 'server/contract-validation.mjs');
    for (const required of [entry, manifest, routesFile]) {
      if (!files.has(required)) report(required, 1, `功能 ${name} 缺少公共入口、功能登记、路由装配或输入验证入口。`);
    }
    const source = files.get(manifest);
    if (!source) continue;
    const line = node => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    const declaration = source.statements.filter(ts.isVariableStatement)
      .filter(statement => statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword))
      .flatMap(statement => [...statement.declarationList.declarations])
      .find(item => ts.isIdentifier(item.name) && item.name.text === 'feature');
    const definition = fields(declaration?.initializer);
    const routes = definition?.get('routes');
    if (!definition || literal(definition.get('id')) !== name || !routes || !ts.isArrayLiteralExpression(routes)) {
      report(manifest, 1, '功能必须用 export const feature 登记同名 id 与静态 routes 数组。');
      continue;
    }
    const importedSchemas = new Set();
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
      const target = resolve(dirname(manifest), statement.moduleSpecifier.text);
      const bindings = statement.importClause?.namedBindings;
      if (!inside(contracts, target) || !bindings || !ts.isNamedImports(bindings) || statement.importClause.isTypeOnly) continue;
      for (const item of bindings.elements) {
        if (!item.isTypeOnly && exported(sources.get(target), (item.propertyName ?? item.name).text))
          importedSchemas.add(item.name.text);
      }
    }
    const registered = new Map();
    const paths = new Set();
    const routeFields = new Set(['id', 'method', 'path', 'status', 'requestSchema', 'responseSchema']);
    for (const route of routes.elements) {
      const item = fields(route);
      const id = literal(item?.get('id'));
      const method = literal(item?.get('method'));
      const path = literal(item?.get('path'));
      const status = item?.get('status');
      if (!item || [...item.keys()].some(key => !routeFields.has(key)) || !id || registered.has(id)
        || !['GET', 'POST', 'PATCH', 'DELETE', 'PUT', 'HEAD'].includes(method)
        || !path?.startsWith('/api/') || paths.has(`${method}:${path}`)
        || !status || !ts.isNumericLiteral(status) || Number(status.text) < 200 || Number(status.text) > 299) {
        report(manifest, line(route), '功能路由须静态登记唯一 id、method、path 与成功 status，不能展开或计算登记。');
        continue;
      }
      const request = item.get('requestSchema');
      const response = item.get('responseSchema');
      const schema = node => node && ts.isIdentifier(node) && importedSchemas.has(node.text);
      if ((!['GET', 'HEAD'].includes(method) && !schema(request))
        || (['GET', 'HEAD'].includes(method) && request?.kind !== ts.SyntaxKind.NullKeyword)
        || !schema(response)) {
        report(manifest, line(route), `路由 ${id} 缺少契约登记：请求与响应须引用 contracts 导出的运行时 schema，读取请求须显式登记 null。`);
      }
      registered.set(id, 0);
      paths.add(`${method}:${path}`);
    }
    if (!registered.size) report(manifest, 1, '功能必须登记至少一条真实路由。');
    if (!(graph.get(entry) ?? []).some(edge => edge.target === routesFile))
      report(entry, 1, '功能公共入口必须公开本功能的路由装配入口。');
    if (!(graph.get(routesFile) ?? []).some(edge => edge.target === manifest)
      || !(graph.get(routesFile) ?? []).some(edge => edge.target === validation))
      report(routesFile, 1, '功能路由必须直接使用功能登记与输入验证入口。');
    for (const [file, code] of files) {
      function inspect(node, pathReported = false) {
        const position = code.getLineAndCharacterOfPosition(node.getStart(code)).line + 1;
        if (ts.isIdentifier(node) && node.text === 'registerRoute') {
          const parent = node.parent;
          if (ts.isFunctionDeclaration(parent) && parent.name === node && file === routesFile) {
            // 路由只允许通过本地登记函数装配，避免别名调用绕过静态登记。
          } else if (ts.isCallExpression(parent) && parent.expression === node && file === routesFile) {
            const id = literal(parent.arguments[0]);
            const handler = parent.arguments[1];
            if (!id || !registered.has(id) || parent.arguments.length !== 2
              || (!ts.isArrowFunction(handler) && !ts.isFunctionExpression(handler))) {
              report(file, position, '未登记的功能路由：registerRoute 须使用已登记的字面量 id 和明确处理函数。');
            } else registered.set(id, registered.get(id) + 1);
          } else report(file, position, '功能路由登记函数不能取别名、导出或在路由装配之外调用。');
        }
        const apiPath = file !== manifest && (stringPrefix(node).text.startsWith('/api/')
          || (node.kind === ts.SyntaxKind.RegularExpressionLiteral && /(?:\\\/|\/)api(?:\\\/|\/)/.test(node.text)));
        if (apiPath && !pathReported)
          report(file, position, '功能路径只能在 feature.mjs 登记；路由装配须使用登记表，不能另设路径分支。');
        ts.forEachChild(node, child => inspect(child, pathReported || apiPath));
      }
      inspect(code);
    }
    for (const [id, count] of registered) {
      if (count !== 1) report(routesFile, 1, `已登记路由 ${id} 必须恰好装配一次，实际 ${count} 次。`);
    }
  }
}

export function checkArchitecture(directory = defaultRoot) {
  const root = realpathSync(directory);
  const dependencies = new Set(Object.keys(JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).dependencies ?? {}));
  const errors = [];
  const graph = new Map();
  const sources = new Map();
  let fileCount = 0;
  const report = (file, line, message) => errors.push({ file: relative(root, file), line, message });

  for (const layer of ['src', 'server', 'contracts']) {
    const boundary = resolve(root, layer);
    if (layer === 'contracts') {
      try { statSync(boundary); } catch { continue; }
    }
    const visited = new Set();
    function visit(file) {
      if (lstatSync(file).isSymbolicLink()) {
        report(file, 1, `${layer} 源码树不接受符号链接；真实路径会隐藏模块角色，请使用实际文件或显式重导出。`);
        return;
      }
      const actual = realpathSync(file);
      if (!inside(boundary, actual)) {
        report(file, 1, `${layer} 中的符号链接越过目录边界，请移入本层或通过明确接口调用。`);
        return;
      }
      if (visited.has(actual)) return;
      visited.add(actual);
      if (statSync(actual).isDirectory()) {
        for (const entry of readdirSync(actual).sort()) visit(resolve(actual, entry));
        return;
      }
      if (!codeExtensions.has(extname(actual))) return;
      fileCount += 1;
      const source = ts.createSourceFile(actual, readFileSync(actual, 'utf8'), ts.ScriptTarget.Latest, true);
      sources.set(actual, source);
      const edges = [];
      graph.set(actual, edges);
      const position = node => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      const commitModule = resolve(root, 'server/project-setup-commit.mjs');
      const protectedCommitBindings = new Set();
      for (const diagnostic of source.parseDiagnostics) {
        report(actual, source.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1,
          `源码无法解析：${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}`);
      }
      function localModuleTarget(value) {
        if (!value || !ts.isStringLiteralLike(value) || !value.text.startsWith('.')) return null;
        const base = resolve(dirname(actual), value.text);
        const candidates = [base];
        if (!extname(base)) {
          for (const extension of codeExtensions) candidates.push(`${base}${extension}`, resolve(base, `index${extension}`));
        }
        const target = candidates.find(candidate => {
          try { return statSync(candidate).isFile(); } catch { return false; }
        });
        return target ? realpathSync(target) : base;
      }
      for (const statement of source.statements) {
        if (!ts.isImportDeclaration(statement) || localModuleTarget(statement.moduleSpecifier) !== commitModule) continue;
        const bindings = statement.importClause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings))
          for (const entry of bindings.elements) protectedCommitBindings.add(entry.name.text);
      }
      function isNonReferenceIdentifier(node) {
        const parent = node.parent;
        return (ts.isPropertyAccessExpression(parent) && parent.name === node)
          || (ts.isPropertyAssignment(parent) && parent.name === node)
          || ((ts.isMethodDeclaration(parent) || ts.isMethodSignature(parent) || ts.isPropertyDeclaration(parent))
            && parent.name === node)
          || ((ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) && parent.name === node);
      }
      function expressionCarriesProtectedCommit(node) {
        let found = false;
        function visitReference(child) {
          if (found) return;
          const value = unwrap(child);
          if (ts.isFunctionLike(value)) {
            if (functionReturnsProtectedCommit(value)) found = true;
            return;
          }
          if (ts.isIdentifier(child) && protectedCommitBindings.has(child.text) && !isNonReferenceIdentifier(child)) {
            found = true;
            return;
          }
          if ((ts.isCallExpression(value) || ts.isNewExpression(value) || ts.isTaggedTemplateExpression(value))) {
            visitReference(value.expression ?? value.tag);
            return;
          }
          if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) {
            visitReference(value.expression);
            return;
          }
          if (ts.isPropertyAssignment(value)) {
            visitReference(value.initializer);
            return;
          }
          ts.forEachChild(child, visitReference);
        }
        visitReference(node);
        return found;
      }
      function functionReturnsProtectedCommit(node) {
        let found = false;
        if (ts.isArrowFunction(node) && !ts.isBlock(node.body) && expressionCarriesProtectedCommit(node.body))
          return true;
        function visitReturn(child) {
          if (found) return;
          if (ts.isReturnStatement(child) && child.expression && expressionCarriesProtectedCommit(child.expression)) {
            found = true;
            return;
          }
          ts.forEachChild(child, visitReturn);
        }
        visitReturn(node);
        return found;
      }
      function carriesProtectedCommit(node) {
        return ts.isFunctionLike(node) ? functionReturnsProtectedCommit(node) : expressionCarriesProtectedCommit(node);
      }
      let aliasesAdded = true;
      while (aliasesAdded) {
        aliasesAdded = false;
        function collectAliases(node) {
          if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
            && carriesProtectedCommit(node.initializer) && !protectedCommitBindings.has(node.name.text)) {
            protectedCommitBindings.add(node.name.text);
            aliasesAdded = true;
          } else if (ts.isFunctionDeclaration(node) && node.name && functionReturnsProtectedCommit(node)
            && !protectedCommitBindings.has(node.name.text)) {
            protectedCommitBindings.add(node.name.text);
            aliasesAdded = true;
          } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
            && ts.isIdentifier(node.left) && carriesProtectedCommit(node.right) && !protectedCommitBindings.has(node.left.text)) {
            protectedCommitBindings.add(node.left.text);
            aliasesAdded = true;
          }
          ts.forEachChild(node, collectAliases);
        }
        collectAliases(source);
      }
      function hasModifier(node, kind) {
        return ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some(modifier => modifier.kind === kind));
      }
      function dependency(node, value) {
        const line = position(node);
        if (!value || !ts.isStringLiteralLike(value)) {
          report(actual, line, '模块路径必须是字符串字面量；请列出有限的模块映射，使依赖边界可以检查。');
          return;
        }
        const name = value.text;
        if (builtins.has(name) || name.startsWith('node:')) {
          if (layer === 'src') report(actual, line, `浏览器源码不能导入 ${name}；通过工作台 API 使用服务端能力。`);
          if (layer === 'contracts') report(actual, line, `纯契约层不能导入 Node 模块 ${name}。`);
          return;
        }
        if (!name.startsWith('.')) {
          if (layer === 'contracts' || !dependencies.has(packageName(name)) || (layer === 'src' && !browserPackages.has(packageName(name)))) {
            report(actual, line, `${name} 未登记为 ${layer} 的运行时依赖；浏览器依赖须在检查器中显式登记，开发工具放入 scripts。`);
          }
          return;
        }
        const base = resolve(dirname(actual), name);
        const allowed = target => inside(boundary, target)
          || (layer !== 'contracts' && inside(resolve(root, 'contracts'), target));
        if (!allowed(base)) {
          report(actual, line, `${layer} 不能导入目录之外的 ${name}；前后端通过 API 交接，只共享纯 contracts 契约。`);
          return;
        }
        const candidates = [base];
        if (!extname(base)) {
          for (const extension of codeExtensions) candidates.push(`${base}${extension}`, resolve(base, `index${extension}`));
        }
        const target = candidates.find(candidate => {
          try { return statSync(candidate).isFile(); } catch { return false; }
        });
        if (!target) {
          report(actual, line, `导入 ${name} 无法定位；请修正路径，不能把缺失模块当作已检查。`);
          return;
        }
        const resolved = realpathSync(target);
        if (!allowed(resolved)) {
          report(actual, line, `${name} 实际指向 ${layer} 之外；符号链接不能绕过依赖边界。`);
          return;
        }
        if (layer === 'server' && resolved === resolve(boundary, 'index.mjs')) {
          report(actual, line, '服务端模块不能反向导入启动入口 index.mjs；请由入口装配依赖。');
        }
        const features = resolve(root, 'server/features');
        if (inside(features, resolved)) {
          const targetFeature = relative(features, resolved).split(sep)[0];
          const ownFeature = inside(features, actual) ? relative(features, actual).split(sep)[0] : null;
          if (ownFeature !== targetFeature && resolved !== resolve(features, targetFeature, 'index.mjs'))
            report(actual, line, `不能跨功能导入 ${name} 的内部实现；请使用 features/${targetFeature}/index.mjs 公共入口。`);
        }
        edges.push({ target: resolved, line });
      }
      function unwrap(expression) {
        while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression)
          || ts.isTypeAssertionExpression(expression) || ts.isNonNullExpression(expression)
          || ts.isSatisfiesExpression(expression)) expression = expression.expression;
        return expression;
      }
      function named(property) {
        if (!property) return null;
        if (ts.isIdentifier(property) || ts.isStringLiteralLike(property)) return property.text;
        if (ts.isComputedPropertyName(property) && ts.isStringLiteralLike(property.expression)) return property.expression.text;
        return null;
      }
      function rawPurposeAccess(node) {
        if (ts.isPropertyAccessExpression(node)) return node.name.text === 'purpose';
        if (ts.isElementAccessExpression(node)) return named(node.argumentExpression) === 'purpose';
        if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
          return named(node.propertyName) === 'purpose'
            || (!node.propertyName && ts.isIdentifier(node.name) && node.name.text === 'purpose');
        }
        if (ts.isShorthandPropertyAssignment(node)) {
          const object = node.parent;
          const assignment = object.parent;
          return node.name.text === 'purpose' && ts.isObjectLiteralExpression(object)
            && ts.isBinaryExpression(assignment) && assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken
            && assignment.left === object;
        }
        if (ts.isPropertyAssignment(node) && named(node.name) === 'purpose') {
          const object = node.parent;
          const assignment = object.parent;
          return ts.isObjectLiteralExpression(object) && ts.isBinaryExpression(assignment)
            && assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken && assignment.left === object;
        }
        return false;
      }
      function isJsonStringify(expression) {
        const value = unwrap(expression);
        return ts.isCallExpression(value) && value.arguments.length === 1
          && ts.isPropertyAccessExpression(value.expression) && value.expression.name.text === 'stringify'
          && ts.isIdentifier(value.expression.expression) && value.expression.expression.text === 'JSON'
          && rawPurposeAccess(unwrap(value.arguments[0]));
      }
      function integrityComparison(node) {
        let expression = node;
        while (expression.parent && (ts.isParenthesizedExpression(expression.parent)
          || ts.isAsExpression(expression.parent) || ts.isTypeAssertionExpression(expression.parent)
          || ts.isNonNullExpression(expression.parent) || ts.isSatisfiesExpression(expression.parent))) expression = expression.parent;
        const call = expression.parent;
        if (!ts.isCallExpression(call) || !call.arguments.includes(expression) || !isJsonStringify(call)) return false;
        let comparison = call.parent;
        while (comparison && ts.isParenthesizedExpression(comparison)) comparison = comparison.parent;
        if (!ts.isBinaryExpression(comparison)
          || ![ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]
            .includes(comparison.operatorToken.kind)) return false;
        return isJsonStringify(comparison.left) && isJsonStringify(comparison.right);
      }
      function inspect(node) {
        if (actual !== resolve(root, 'server/browser-verification-manager.mjs')
          && rawPurposeAccess(node) && !integrityComparison(node)) {
          report(actual, position(node), '原始浏览器报告 purpose 只能由浏览器管理器解释；其他代码须使用 evidenceUse，或对完整原始值做等值完整性核对。');
        }
        if (ts.isExportDeclaration(node) && !node.moduleSpecifier && node.exportClause && ts.isNamedExports(node.exportClause)) {
          const leaks = node.exportClause.elements.some(entry => protectedCommitBindings.has((entry.propertyName ?? entry.name).text));
          if (leaks) report(actual, position(node), '配置提交边界不能经本地导出扩散签发或消费能力，manager 与 store 直接使用各自入口。');
        } else if (ts.isExportAssignment(node) && carriesProtectedCommit(node.expression)) {
          report(actual, position(node), '配置提交边界不能经默认导出扩散签发或消费能力，manager 与 store 直接使用各自入口。');
        } else if (hasModifier(node, ts.SyntaxKind.ExportKeyword)) {
          const exportedValues = ts.isVariableStatement(node) ? node.declarationList.declarations.map(item => item.initializer) : [];
          const leaks = exportedValues.some(value => value && carriesProtectedCommit(value))
            || ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && functionReturnsProtectedCommit(node));
          if (leaks)
            report(actual, position(node), '配置提交边界不能经命名导出扩散签发或消费能力，manager 与 store 直接使用各自入口。');
        }
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
          dependency(node, node.moduleSpecifier);
          if (ts.isStringLiteralLike(node.moduleSpecifier)) {
            const target = localModuleTarget(node.moduleSpecifier);
            const setupManager = resolve(root, 'server/project-setup-manager.mjs');
            const setupStore = resolve(root, 'server/project-setup-store.mjs');
            if (target === commitModule) {
              if (ts.isExportDeclaration(node)) {
                report(actual, position(node), '配置提交边界不能经重导出扩散，manager 与 store 直接使用各自入口。');
              } else {
                const bindings = node.importClause?.namedBindings;
                const names = bindings && ts.isNamedImports(bindings)
                  ? bindings.elements.map(entry => (entry.propertyName ?? entry.name).text) : [];
                const expected = actual === setupManager ? 'authorizeProjectSetupCommit'
                  : actual === setupStore ? 'assertProjectSetupCommit' : null;
                if (!expected || names.length !== 1 || names[0] !== expected)
                  report(actual, position(node), '配置提交模块的静态导入仅允许 manager 签发或 store 消费，不能命名空间、默认或整模块导入。');
              }
            }
          }
        } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
          dependency(node, node.moduleReference.expression);
          if (ts.isStringLiteralLike(node.moduleReference.expression)
            && localModuleTarget(node.moduleReference.expression) === resolve(root, 'server/project-setup-commit.mjs'))
            report(actual, position(node), '配置提交模块不能被整模块导入。');
        } else if (ts.isImportTypeNode(node)) {
          dependency(node, ts.isLiteralTypeNode(node.argument) ? node.argument.literal : null);
        } else if (ts.isCallExpression(node)) {
          const expression = unwrap(node.expression);
          if (expression.kind === ts.SyntaxKind.ImportKeyword
            || (ts.isIdentifier(expression) && expression.text === 'require')) {
            dependency(node, node.arguments[0]);
            if (ts.isStringLiteralLike(node.arguments[0])) {
              const target = localModuleTarget(node.arguments[0]);
              if (target === commitModule)
                report(actual, position(node), '配置提交模块只能静态导入明确的签发或消费函数，不能运行时整模块加载。');
            }
          } else if (ts.isPropertyAccessExpression(expression)
            && ts.isMetaProperty(expression.expression) && expression.name.text.startsWith('glob')) {
            report(actual, position(node), '批量模块导入尚未登记解析规则；请使用显式模块映射，避免绕过依赖检查。');
          }
          if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
            const method = ts.isPropertyAccessExpression(expression) ? expression.name.text : named(expression.argumentExpression);
            const receiver = unwrap(expression.expression);
            const browserManager = (ts.isIdentifier(receiver) && receiver.text === 'browserVerificationManager')
              || (ts.isPropertyAccessExpression(receiver) && receiver.name.text === 'browserVerificationManager');
            if (method === 'evidence' && browserManager)
              report(actual, position(node), '浏览器报告必须经 taskEvidence 或 proofEvidence 核验，不能调用已移除的通用 evidence 接口。');
          }
        }
        ts.forEachChild(node, inspect);
      }
      inspect(source);
    }
    visit(boundary);
  }
  checkFeatureModules(root, sources, graph, report);
  for (const [file, edges] of graph) {
    if (!inside(resolve(root, 'server'), file) || !/(?:^|[/\\])(?:store|[^/\\]+-store)\.mjs$/.test(file)) continue;
    for (const edge of edges) {
      const pending = [[edge.target]];
      const visited = new Set();
      while (pending.length) {
        const chain = pending.pop();
        const target = chain.at(-1);
        if (visited.has(target)) continue;
        visited.add(target);
        if (/(?:^|[/\\])(?:manager|routes|[^/\\]+-manager|[^/\\]+-adapter)\.mjs$/.test(target) || target === resolve(root, 'server/app.mjs')) {
          report(file, edge.line, `存储层不能依赖执行与适配层：${chain.map(item => relative(root, item)).join(' → ')}；由 manager/入口组织外部动作。`);
          break;
        }
        for (const next of graph.get(target) ?? []) pending.push([...chain, next.target]);
      }
    }
  }
  return { status: errors.length ? 'invalid' : 'valid', fileCount, errors };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.slice(2).some(argument => argument !== '--json') || process.argv.slice(2).length > 1) {
      throw new Error('用法：node scripts/check-architecture.mjs [--json]');
    }
    const result = checkArchitecture();
    if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
    else {
      for (const error of result.errors) console.error(`${error.file}:${error.line} ${error.message}`);
      console.log(`依赖边界检查${result.status === 'valid' ? '通过' : '失败'}：${result.fileCount} 个源码文件，${result.errors.length} 个问题。`);
    }
    process.exitCode = result.errors.length ? 1 : 0;
  } catch (error) {
    console.error(`依赖边界检查失败：${error.message}`);
    process.exitCode = 1;
  }
}
