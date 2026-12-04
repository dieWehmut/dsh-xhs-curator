import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const prefix = fileURLToPath(new URL('../../.xhs-test-', import.meta.url));

export async function temporaryDirectory(t) {
  const directory = await mkdtemp(prefix);
  assert.ok(directory.startsWith(prefix) && directory.length > prefix.length);
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
