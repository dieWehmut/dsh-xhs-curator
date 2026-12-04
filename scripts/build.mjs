import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';

const requiredFiles = [
  'index.js',
  'cordis.patch.yml',
  'icon.svg',
  'locale/en.json',
  'locale/zh.json',
  'README.md',
  'LICENSE',
];

await Promise.all(requiredFiles.map((path) => access(new URL(`../${path}`, import.meta.url))));
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
assert.equal(manifest.type, 'module');
assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');

console.log('Scaffold validation passed. No browser client bundle is generated yet.');
