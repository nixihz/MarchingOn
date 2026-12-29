import { parseArgs } from 'node:util';
import { createPreview } from '../server/preview.mjs';

const { values } = parseArgs({
  options: {
    directory: { type: 'string' },
    revision: { type: 'string' },
    'artifact-digest': { type: 'string' },
    fixture: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  console.log('node scripts/preview.mjs --directory /绝对产物目录 --revision 成果ID --artifact-digest 产物指纹 [--fixture demo-demand-list]');
  process.exit(0);
}

const preview = await createPreview({
  directory: values.directory,
  revisionId: values.revision,
  artifactDigest: values['artifact-digest'],
  fixture: values.fixture ?? null,
});
console.log(JSON.stringify({ ...preview.health(), pid: process.pid }));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await preview.close();
  console.log(JSON.stringify(preview.health()));
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
