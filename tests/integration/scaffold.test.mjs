import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { apply, name } from '../../index.js';

test('Cordis scaffold is importable and inert', () => {
  assert.equal(name, 'dsh-xhs-digest');
  assert.equal(apply({}), undefined);
});

test('manifest and bundle patch agree on package identity', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  const patch = await readFile(new URL('../../cordis.patch.yml', import.meta.url), 'utf8');

  assert.equal(manifest.name, 'dsh-xhs-digest');
  assert.equal(manifest.version, '0.1.0');
  assert.equal(manifest.type, 'module');
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(manifest.private, true);
  assert.match(patch, /id: dsh-xhs-digest/);
  assert.match(patch, /name: 'dsh-xhs-digest'/);
});
