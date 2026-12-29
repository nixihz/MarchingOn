const extensions = new Set(['.md', '.ts', '.tsx', '.vue', '.go', '.proto', '.mjs', '.js', '.css', '.scss']);
const excludedDirs = new Set(['node_modules', 'dist', 'build', 'vendor', 'third_party', 'coverage', 'generated', 'assets']);

export function excludedContextPath(relativePath: string) {
  const parts = relativePath.split('/');
  const basename = parts.at(-1) ?? '';
  return parts.some(part => part.startsWith('.') || excludedDirs.has(part))
    || /(?:^|[._-])(?:credentials?|secrets?|tokens?|private[-_]?key)(?:[._-]|$)/i.test(basename)
    || /(?:\.pb(?:\.[^.]+)?\.go|wire_gen\.go|\.lock|\.log|\.pem|\.key|\.p12)$/i.test(basename)
    || relativePath.startsWith('packages/demo-demand-api-client/');
}

export function permittedContextFile(relativePath: string) {
  const basename = relativePath.split('/').at(-1) ?? '';
  const extension = basename.lastIndexOf('.');
  return !excludedContextPath(relativePath) && (extension > 0 && extensions.has(basename.slice(extension))
    || ['Taskfile.yml', 'Taskfile.yaml', 'package.json', 'test-pipeline.yaml'].includes(basename));
}

export function containsContextSecret(content: string) {
  return /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----|(?:_authToken|api[_-]?key|secret[_-]?key|password|passwd|client[_-]?secret|access[_-]?token|refresh[_-]?token|token)\s*["']?\s*[:=]\s*["'][A-Za-z0-9_./+=@!:-]{12,}["']|authorization\s*["']?\s*[:=]\s*["']Bearer\s+[A-Za-z0-9_./+=-]{12,}/i.test(content);
}
