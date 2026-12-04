import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createDigestService, fetchNotes, login, runDigest } from '../../lib/index.mjs';
import { normalizeConfig } from '../../lib/config.mjs';
import { temporaryDirectory } from '../helpers/temp.mjs';

const notes = [{ note_id: 'a', title: 'A' }, { note_id: 'b', title: 'B' }];
const protocol = (value) => ({ stdout: JSON.stringify(value) });
async function setup(t, overrides) {
  const directory = await temporaryDirectory(t);
  return normalizeConfig({ statePath: join(directory, 'state.json'), keywords: ['AI'], onebot: { groupId: 1 }, ...overrides });
}

test('full transaction commits only after successful publish', async (t) => {
  const config = await setup(t);
  const calls = [];
  const publisher = { publish: async () => { calls.push('publish'); return { ok: true, batches: 1 }; } };
  const result = await runDigest(config, { fetchNotes: async () => notes, publisher });
  assert.equal(result.count, 2);
  assert.deepEqual(calls, ['publish']);
  assert.deepEqual(JSON.parse(await readFile(config.statePath)).sent, ['a', 'b']);
  assert.equal((await runDigest(config, { fetchNotes: async () => notes, publisher })).reason, 'no-fresh-notes');
});

test('dry-run and publishing failure leave no sent state', async (t) => {
  const config = await setup(t);
  const preview = await runDigest(config, { dryRun: true, fetchNotes: async () => notes });
  assert.equal(preview.dryRun, true);
  await assert.rejects(readFile(config.statePath), { code: 'ENOENT' });
  await assert.rejects(runDigest(config, { fetchNotes: async () => notes, publisher: { publish: async () => { throw new Error('offline'); } } }), /offline/);
  await assert.rejects(readFile(config.statePath), { code: 'ENOENT' });
});

test('no candidates does not construct a publisher or invoke selector', async (t) => {
  const config = await setup(t);
  const result = await runDigest(config, { fetchNotes: async () => [], selectNotes: async () => { throw new Error('should not run'); } });
  assert.equal(result.skipped, true);
});

test('Python JSON protocol maps failures without exposing child messages or login files', async () => {
  const config = normalizeConfig({ keywords: ['AI'], noteTime: 0 });
  let seen;
  const result = await fetchNotes(config, { execute: async (_bin, args, options) => {
    seen = { args, options };
    return protocol({ ok: true, notes });
  } });
  assert.deepEqual(result, notes);
  assert.match(seen.args.at(-1), /fetch\.py$/);
  assert.deepEqual(seen.args.slice(0, -1), ['-E', '-s', '-B', '-u', '-X', 'utf8']);
  assert.equal(JSON.parse(seen.options.input).keywords[0], 'AI');
  assert.equal(JSON.parse(seen.options.input).note_time, 0);
  assert.ok(Object.keys(seen.options.env).every((key) => ['PATH', 'SystemRoot', 'WINDIR'].includes(key)));
  assert.equal(seen.options.killSignal, 'SIGKILL');
  for (const [upstreamCode, expectedCode] of [['COOKIE_INVALID', 'COOKIE_INVALID'], ['test-secret-code', 'FETCH_FAILED']]) {
    const response = protocol({ ok: false, error: { code: upstreamCode, message: 'test-secret-cookie' } });
    await assert.rejects(fetchNotes(config, { execute: async () => response }), (error) => {
      assert.equal(error.code, expectedCode);
      assert.doesNotMatch(error.message, /test-secret/);
      return true;
    });
  }
  const failure = Object.assign(new Error('test-secret-exit'), protocol({ ok: false, error: { code: 'FETCH_FAILED' } }), { code: 1 });
  await assert.rejects(fetchNotes(config, { execute: async () => { throw failure; } }), { code: 'FETCH_FAILED', status: 1 });
  for (const error of [new Error('missing python'), Object.assign(new Error('bad'), { stdout: 'not JSON' })]) {
    await assert.rejects(fetchNotes(config, { execute: async () => { throw error; } }), { code: 'PROCESS_FAILED' });
  }
  await assert.rejects(fetchNotes(config, { execute: async () => protocol({ ok: true, notes: [null] }) }), { code: 'PROCESS_FAILED' });
  const resultLogin = await login(config, { execute: async (_bin, args, options) => {
    assert.match(args.at(-1), /login\.py$/);
    assert.equal(JSON.parse(options.input).timeout_seconds, config.loginTimeoutSeconds);
    return protocol({ ok: true, cookiePath: '/private/cookie', qrPath: '/private/qr.png' });
  } });
  assert.deepEqual(Object.keys(resultLogin).sort(), ['message', 'ok']);
  assert.equal(resultLogin.ok, true);
});

test('createDigestService validates once and exposes explicit operations', async (t) => {
  const service = createDigestService(await setup(t), {
    fetchNotes: async () => [],
    execute: async () => protocol({ ok: true, notes }),
  });
  assert.equal((await service.run()).skipped, true);
  assert.deepEqual(await service.fetch(), notes);
  assert.throws(() => createDigestService({ selectCount: 0 }), { code: 'CONFIG_ERROR' });
});

test('credential references are resolved per run; preview never resolves OneBot', async (t) => {
  const config = await setup(t, { onebot: { groupId: 1, tokenEnv: 'XHS_TEST_QQ' }, llm: { keyEnv: 'XHS_TEST_LLM' } });
  const refs = [];
  const warnings = [];
  let key = 'test-key-1';
  const service = createDigestService(config, {
    fetchNotes: async () => notes,
    resolveCredential: async (ref) => {
      refs.push(ref);
      if (ref === 'XHS_TEST_QQ') throw new Error('test-leaked-secret');
      return key ? { value: key, source: 'test' } : undefined;
    },
    selectNotes: async (candidates, options) => {
      assert.equal(options.llm.key, key);
      return candidates;
    },
    logger: { warn: (...args) => warnings.push(args) },
  });
  assert.equal((await service.run({ dryRun: true })).dryRun, true);
  key = 'test-key-2';
  assert.equal((await service.run({ dryRun: true })).dryRun, true);
  assert.deepEqual(refs, ['XHS_TEST_LLM', 'XHS_TEST_LLM']);
  key = '';
  await assert.rejects(service.run(), (error) => {
    assert.equal(error.code, 'CONFIG_ERROR');
    assert.doesNotMatch(error.message, /test-leaked-secret/);
    return true;
  });
  assert.deepEqual(refs, ['XHS_TEST_LLM', 'XHS_TEST_LLM', 'XHS_TEST_LLM', 'XHS_TEST_QQ']);
  assert.deepEqual(warnings, [['LLM 凭证不可用，使用顺序降级']]);
  await assert.rejects(readFile(config.statePath), { code: 'ENOENT' });
});
