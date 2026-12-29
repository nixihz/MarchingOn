import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const workbench = fileURLToPath(new URL('../', import.meta.url));
const root = resolve(workbench, '../..');
const requireWorkbench = createRequire(join(workbench, 'package.json'));
const versionedVite = createRequire(requireWorkbench.resolve('vite/package.json'));
const esbuild = versionedVite('esbuild');

export async function collectNotices(inputs) {
  const packages = new Set();
  for (const name of Object.keys(inputs)) {
    const root = name.match(/.*node_modules\/(?:@[^/]+\/)?[^/]+/);
    if (root) packages.add(root[0]);
  }
  const notices = [];
  for (const name of [...packages].sort()) {
    const directory = join(workbench, name);
    const { name: module, version, license } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
    notices.push(`${module} ${version} (${license})`);
    const documents = (await readdir(directory)).filter(file => /^(license|notice)(\.|$)/i.test(file)).sort();
    if (!documents.some(file => /^license(\.|$)/i.test(file))) {
      throw new Error(`捆绑依赖缺少许可证文件：${module}。`);
    }
    for (const file of documents) notices.push((await readFile(join(directory, file), 'utf8')).trim());
  }
  return `${notices.join('\n\n')}\n`;
}

export async function buildCodexArchive() {
  const scratch = await mkdtemp(join(tmpdir(), 'marchingon-codex-build-'));
  try {
    await cp(join(root, '.agents/skills/marchingon'), join(scratch, 'marchingon'), { recursive: true });
    const executable = 'marchingon-mcp.cjs';
    const { metafile } = await esbuild.build({
      absWorkingDir: workbench, entryPoints: ['scripts/harness-mcp.mjs'], bundle: true,
      platform: 'node', format: 'cjs', target: 'node24', outfile: join(scratch, executable), metafile: true,
    });
    const notices = 'THIRD_PARTY_NOTICES.txt';
    await writeFile(join(scratch, notices), await collectNotices(metafile.inputs));
    const filename = 'marchingon-codex.tar.gz';
    const archive = join(scratch, filename);
    execFileSync('tar', ['-czf', archive, '-C', scratch, 'marchingon', executable, notices], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    const bytes = await readFile(archive);
    const checksum = createHash('sha256').update(bytes).digest('hex');
    return { filename, bytes, checksum: `${checksum}  ${filename}\n` };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
