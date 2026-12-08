import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const [, , source, ...extraArguments] = process.argv;
if (!source || extraArguments.length) {
  console.error('Usage: node scripts/save-local-settings.mjs <settings-file>');
  process.exit(2);
}

const workspace = fileURLToPath(new URL('../', import.meta.url));
try {
  const staging = await mkdtemp(join(workspace, '.env.save-'));
  try {
    const stagedSettings = join(staging, '.env');
    await pipeline(createReadStream(source), createWriteStream(stagedSettings, { mode: 0o600, flush: true }));
    await rename(stagedSettings, join(workspace, '.env'));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
} catch (error) {
  console.error(`Could not save local settings: ${error.message}`);
  process.exitCode = 1;
}
