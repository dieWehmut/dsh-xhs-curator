import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { apply, Config, name } from '../index.js';

const root = new URL('../', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
assert.equal(manifest.name, name);
assert.equal(manifest.type, 'module');
assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
assert.equal(typeof apply, 'function');
assert.equal(Config['~standard'].validate({}).value.expose, false);
await Promise.all(manifest.files.map((path) => access(new URL(path, root))));
for (const path of manifest.files.filter((path) => /\.m?js$/.test(path))) {
  execFileSync(process.execPath, ['--check', fileURLToPath(new URL(path, root))], { timeout: 5000 });
}
console.log('DSH Host entry, bundle manifest, and runtime files validated.');
