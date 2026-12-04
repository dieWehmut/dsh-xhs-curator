import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { mountDigest } from '../../lib/host.mjs';
import { temporaryDirectory } from '../helpers/temp.mjs';

const RUN = 'xhs_digest_run';
const LOGIN = 'xhs_digest_login';

async function setup(t, config, dependencies) {
  const tools = new Map();
  const ctx = {
    tools: { register(definition) {
      tools.set(definition.name, definition);
      return () => tools.delete(definition.name);
    } },
    credentials: { resolve() { assert.fail('tests must not resolve ambient credentials'); } },
  };
  const statePath = join(await temporaryDirectory(t), 'state.json');
  const dispose = mountDigest(ctx, { expose: true, statePath, ...config }, dependencies);
  t.after(dispose);
  return { dispose, statePath, tools };
}

test('Host tools default to preview and redact upstream payloads', async (t) => {
  let requests = 0;
  let published = 0;
  const { statePath, tools } = await setup(t, { onebot: { groupId: '123456' } }, {
    fetchNotes: async () => [{ note_id: 'test-id', title: 'test private text' }],
    execute: async () => {
      requests += 1;
      return { stdout: JSON.stringify({ ok: false, error: { code: 'LOGIN_FAILED', message: 'test-session-secret' } }) };
    },
    publisher: { publish: async () => { published += 1; return { ok: true, batches: 1 }; } },
  });
  const run = tools.get(RUN);
  const login = tools.get(LOGIN);
  const exec = { signal: t.signal };
  assert.deepEqual([...tools.keys()], [RUN, LOGIN]);
  const result = await run.execute({}, exec);
  assert.deepEqual(result, { ok: true, dryRun: true, fetched: 1, count: 1, ids: ['test-id'] });
  assert.doesNotMatch(run.output.render({}, result)[0].text, /test private text/);
  assert.equal(published, 0);
  await assert.rejects(readFile(statePath), { code: 'ENOENT' });
  assert.equal((await login.execute({}, exec)).code, 'CONFIG_ERROR');
  assert.equal(requests, 0);
  const denied = await login.execute({ confirm: true }, exec);
  assert.equal(denied.code, 'LOGIN_FAILED');
  assert.doesNotMatch(login.output.render({}, denied)[0].text, /test-session-secret/);
  assert.equal(requests, 1);
  assert.equal((await run.execute({ dryRun: false }, exec)).ok, true);
  assert.equal(published, 1);
});

test('manual, login and scheduled work share a lock; caller and unload abort it', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const warnings = [];
  let started = Promise.withResolvers();
  let count = 0;
  const { dispose, tools } = await setup(t, { dryRun: true, scheduler: { enabled: true, intervalMs: 100 } }, {
    fetchNotes: async (_config, { signal }) => {
      count += 1;
      started.resolve();
      signal.throwIfAborted();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
    logger: { warn: (message) => warnings.push(message) },
  });
  const controller = new AbortController();
  const exec = { signal: controller.signal };
  const run = tools.get(RUN);
  assert.equal(count, 0, 'scheduler does not run on mount');
  const active = run.execute({}, exec);
  await started.promise;
  assert.equal((await tools.get(LOGIN).execute({ confirm: true }, exec)).code, 'BUSY');
  t.mock.timers.tick(100);
  assert.equal(count, 1);
  controller.abort();
  assert.equal((await active).code, 'ABORTED');
  started = Promise.withResolvers();
  t.mock.timers.tick(100);
  await started.promise;
  assert.equal(count, 2);
  assert.equal((await run.execute({}, { signal: t.signal })).code, 'BUSY');
  await dispose();
  assert.equal(tools.size, 0);
  assert.equal((await run.execute({}, { signal: t.signal })).code, 'ABORTED');
  t.mock.timers.tick(100);
  assert.equal(count, 2);
  assert.deepEqual(warnings, ['小红书日报：BUSY']);
});

test('failed registration rolls back the already registered tool', async () => {
  const unregistered = [];
  const ctx = { tools: { register(definition) {
    if (definition.name === LOGIN) throw new Error('simulated duplicate tool');
    return () => unregistered.push(definition.name);
  } } };
  assert.throws(() => mountDigest(ctx, { expose: true }), /simulated duplicate tool/);
  assert.deepEqual(unregistered, [RUN]);
});
