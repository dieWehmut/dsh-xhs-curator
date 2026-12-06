import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { apply, Config, inject, name } from '../../index.js';

test('Host entry is importable, validates config and mounts no exposed resources by default', async () => {
  assert.equal(name, 'dsh-xhs-curator');
  assert.deepEqual(inject, ['tools', 'credentials']);
  const validate = Config['~standard'].validate;
  assert.match(validate({ keywordDelayMs: null }).issues[0].message, /keywordDelayMs/);
  assert.match(validate({ noteTime: 4 }).issues[0].message, /noteTime/);
  assert.match(validate({ onebot: { token: 'test-token' } }).issues[0].message, /tokenEnv/);
  assert.match(validate({ llm: { key: 'test-key' } }).issues[0].message, /keyEnv/);
  const { value } = validate({ noteTime: 0 });
  assert.equal(value.noteTime, 0);
  assert.equal(value.expose, false);
  assert.equal(value.scheduler.enabled, false);
  assert.equal(Object.hasOwn(value.llm, 'key'), false);
  assert.equal(Object.hasOwn(value.onebot, 'token'), false);
  const resources = [];
  apply({
    effect: (mount) => resources.push(mount()),
    get tools() { throw new Error('tools accessed with expose disabled'); },
    get credentials() { throw new Error('credentials accessed during setup'); },
  }, value);
  assert.equal(resources.length, 1);
  await resources[0]();
});

test('manifest and bundle patch agree on package identity', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  const patch = await readFile(new URL('../../cordis.patch.yml', import.meta.url), 'utf8');
  assert.equal(manifest.name, name);
  assert.equal(manifest.type, 'module');
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
  assert.match(patch, /id: dsh-xhs-curator/);
  assert.match(patch, /name: 'dsh-xhs-curator'/);
});
