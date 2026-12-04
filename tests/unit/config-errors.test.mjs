import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig, normalizeConfig } from '../../lib/config.mjs';
import { ErrorCodes, XhsDigestError, pythonError, wrapError } from '../../lib/errors.mjs';

test('defaults are serializable, independent, and scheduler is opt-in', () => {
  const config = normalizeConfig();
  assert.deepEqual(config.keywords, defaultConfig.keywords);
  assert.notEqual(config.keywords, defaultConfig.keywords);
  assert.equal(config.scheduler.enabled, false);
  assert.equal(config.noteTime, 2);
  assert.ok(config.statePath.startsWith('/'));
  assert.doesNotThrow(() => JSON.stringify(config));
});

test('normalizes overrides, expands home, and supports a single private target', () => {
  const config = normalizeConfig({ statePath: '~/xhs/state.json', noteTime: 0, keywords: [' AI ', '', 'AI', 'Agent'], onebot: { userId: 42 } });
  assert.equal(config.noteTime, 0);
  assert.deepEqual(config.keywords, ['AI', 'Agent']);
  assert.equal(config.onebot.userId, '42');
  assert.ok(!config.statePath.startsWith('~'));
});

test('rejects invalid config without leaking a secret in errors', () => {
  for (const input of [null, [], { keywords: 'AI' }, { selectCount: 0 }, { timeoutMs: 1.2 }, { noteTime: 5 }, { noteTime: -1 }, { noteTime: 1.2 }, { noteTime: '2' }, { sortType: -1 }, { keywordDelayMs: -1 }, { llm: [] }, { scheduler: { enabled: 'yes' } }, { onebot: { groupId: 1, userId: 2 } }, { onebot: { baseUrl: 'file:///etc/passwd' } }, { llm: { url: 'bad' } }]) {
    assert.throws(() => normalizeConfig(input), (error) => error.code === ErrorCodes.CONFIG);
  }
  const error = new XhsDigestError(ErrorCodes.COOKIE, '请重新登录', { cause: new Error('a1=secret') });
  assert.equal(JSON.stringify(error).includes('secret'), false);
  assert.equal(wrapError(error), error);
  assert.equal(wrapError('bad', ErrorCodes.FETCH).code, ErrorCodes.FETCH);
  assert.equal(pythonError({ error: { code: ErrorCodes.COOKIE, message: 'expired' }, exitCode: 1 }).retryable, false);
  assert.equal(pythonError({}).code, ErrorCodes.FETCH);
});
