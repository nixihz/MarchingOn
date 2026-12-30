import { execFileSync } from 'node:child_process';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { collectNotices } from './codex-install-bundle.mjs';

const workbench = fileURLToPath(new URL('../', import.meta.url));
const root = resolve(workbench, '../..');
if (process.argv.length !== 3) throw new Error('需要指定尚不存在的发布目录。');
const output = resolve(process.argv[2]);
await mkdir(output);
for (const file of ['avatar.png', 'compose.yaml', 'Dockerfile', '.dockerignore'])
  await cp(join(workbench, file), join(output, file));
execFileSync('pnpm', ['build', '--mode', 'hosted', '--outDir', join(output, 'dist'), '--emptyOutDir'], { cwd: workbench, stdio: 'inherit' });
const runtime = join(output, 'runtime');
for (const file of ['PRODUCT.md', 'GLOSSARY.md', 'AGENTS.md', 'DESIGN.md', 'docs/architecture.md', 'docs/project-access.md',
  'docs/repository-map.md', 'docs/mono-workflow.md', 'docs/knowledge-branches.md', 'docs/reuse-mcp.md', 'docs/adr/0002-bound-repeated-decisions.md', 'docs/adr/0003-project-workspaces.md',
  ...['full-blueprint', 'workbench-api', 'stage-3-contract', 'stage-4-contract', 'stage-5-contract', 'stage-6-contract'].map(name => `docs/${name}.md`),
  ...['server', 'contracts', 'skills', 'methods'].map(name => `apps/workbench/${name}`)]) {
  const destination = join(runtime, file);
  await mkdir(dirname(destination), { recursive: true });
  await cp(join(root, file), destination, { recursive: true });
}

// 身份模块只依赖 Node 内置加密库，随 server 目录原样发布即可，不必单独打包。
await build({
  absWorkingDir: workbench, entryPoints: ['server/mono.mjs'],
  outfile: join(runtime, 'apps/workbench/server/mono.mjs'),
  bundle: true, platform: 'node', target: 'node24', format: 'esm', external: ['./errors.mjs', './knowledge-manager.mjs', './task-access.mjs'],
});
// 工作记录沿用请求的操作者上下文，打包时必须与 HTTP 入口共用同一个身份模块。
await build({
  absWorkingDir: workbench, entryPoints: ['server/work-records.mjs'],
  outfile: join(runtime, 'apps/workbench/server/work-records.mjs'),
  bundle: true, platform: 'node', target: 'node24', format: 'esm', external: ['./errors.mjs', './task-access.mjs'],
});
// 将 MCP SDK、MySQL2 工作线程与工具编入服务入口，保持运行镜像无 node_modules。
const { metafile: mcpMetafile } = await build({
  absWorkingDir: workbench,
  entryPoints: ['server/mcp/hosted-http.mjs'],
  outfile: join(runtime, 'apps/workbench/server/mcp/hosted-http.mjs'),
  bundle: true, platform: 'node', target: 'node24', format: 'esm', external: ['../errors.mjs'], metafile: true,
});
const { metafile: mysqlMetafile } = await build({
  absWorkingDir: workbench,
  entryPoints: ['server/mysql-worker.mjs'],
  outfile: join(runtime, 'apps/workbench/server/mysql-worker.mjs'),
  bundle: true, platform: 'node', target: 'node24', format: 'esm',
  // mysql2 为 CJS 依赖，打包进 ESM 产物时补齐 createRequire 垫片供内部动态加载 Node 内置模块。
  banner: { js: "import { createRequire as __moCreateRequire } from 'node:module'; const require = __moCreateRequire(import.meta.url);" },
  metafile: true,
});
await writeFile(
  join(runtime, 'MCP-THIRD-PARTY-NOTICES.txt'),
  await collectNotices({ ...mcpMetafile.inputs, ...mysqlMetafile.inputs }),
);
