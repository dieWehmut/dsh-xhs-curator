import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';

import { defaultConfig, normalizeConfig } from '../../lib/config.mjs';
import { ErrorCodes, XhsDigestError } from '../../lib/errors.mjs';

function assertConfigError(operation, message) {
  assert.throws(operation, (error) => {
    assert.ok(error instanceof XhsDigestError);
    assert.equal(error.name, 'XhsDigestError');
    assert.equal(error.code, ErrorCodes.CONFIG);
    if (message instanceof RegExp) assert.match(error.message, message);
    else if (message) assert.equal(error.message, message);
    return true;
  });
}

test('defaults are frozen and normalization returns independent JSON-safe objects', () => {
  assert.ok(Object.isFrozen(defaultConfig));
  assert.ok(Object.isFrozen(defaultConfig.keywords));
  assert.ok(Object.isFrozen(defaultConfig.onebot));
  assert.ok(Object.isFrozen(defaultConfig.llm));
  assert.ok(Object.isFrozen(defaultConfig.scheduler));

  const config = normalizeConfig();
  const expected = structuredClone(defaultConfig);
  assert.deepEqual(config, expected);
  assert.deepEqual(Object.keys(config).sort(), Object.keys(defaultConfig).sort());

  assert.notStrictEqual(config.keywords, defaultConfig.keywords);
  assert.notStrictEqual(config.onebot, defaultConfig.onebot);
  assert.notStrictEqual(config.llm, defaultConfig.llm);
  assert.notStrictEqual(config.scheduler, defaultConfig.scheduler);
  config.keywords.push('changed');
  config.onebot.groupId = 'changed';
  config.llm.key = 'changed';
  config.scheduler.enabled = true;
  assert.equal(defaultConfig.keywords.includes('changed'), false);
  assert.equal(defaultConfig.onebot.groupId, '');
  assert.equal(defaultConfig.llm.key, '');
  assert.equal(defaultConfig.scheduler.enabled, false);
});

test('custom values are merged, paths expanded, and input left untouched', () => {
  const input = {
    pythonBin: '~',
    vendorDir: '~/Spider_XHS',
    cookiePath: 'relative/cookie.json',
    qrPath: './qr.png',
    statePath: 'state/digest.json',
    keywords: [' AI ', 'AI', '', '大模型', ' 大模型 '],
    noteTime: 3,
    sortType: 0,
    keywordDelayMs: 250,
    onebot: {
      baseUrl: 'https://onebot.example/api',
      groupId: 12345,
      senderId: 10000,
      timeoutMs: 2000,
      maxNodes: 20,
    },
    llm: {
      url: 'http://llm.example/v1/chat',
      key: 'test-key',
      model: 'test-model',
      prompt: 'selection rules',
      timeoutMs: 3000,
    },
    scheduler: { enabled: true, intervalMs: 1000 },
  };
  const snapshot = structuredClone(input);
  const config = normalizeConfig(input);

  assert.deepEqual(input, snapshot);
  assert.equal(config.pythonBin, homedir());
  assert.equal(config.vendorDir, resolve(homedir(), 'Spider_XHS'));
  assert.equal(config.cookiePath, resolve('relative/cookie.json'));
  assert.equal(config.qrPath, resolve('./qr.png'));
  assert.equal(config.statePath, resolve('state/digest.json'));
  assert.deepEqual(config.keywords, ['AI', '大模型']);
  assert.notStrictEqual(config.keywords, input.keywords);
  assert.equal(config.noteTime, 3);
  assert.equal(config.sortType, 0);
  assert.equal(config.keywordDelayMs, 250);
  assert.equal(config.onebot.baseUrl, input.onebot.baseUrl);
  assert.equal(config.onebot.groupId, '12345');
  assert.equal(config.onebot.userId, '');
  assert.equal(config.onebot.senderId, '10000');
  assert.equal(config.onebot.token, '');
  assert.equal(config.onebot.senderName, defaultConfig.onebot.senderName);
  assert.equal(config.llm.timeoutMs, 3000);
  assert.deepEqual(config.scheduler, { enabled: true, intervalMs: 1000 });
  assert.notStrictEqual(config.onebot, input.onebot);
  assert.notStrictEqual(config.llm, input.llm);
  assert.notStrictEqual(config.scheduler, input.scheduler);

  assert.equal(normalizeConfig({ onebot: { userId: 456 } }).onebot.userId, '456');
  assert.deepEqual(normalizeConfig({ keywords: [' ', ''] }).keywords, []);
});

test('noteTime keeps Spider_XHS values and defaults to one week', () => {
  for (let value = 0; value <= 3; value += 1) {
    assert.equal(normalizeConfig({ noteTime: value }).noteTime, value);
  }
  assert.equal(normalizeConfig({ noteTime: undefined }).noteTime, 2);
  for (const value of [-1, 1.5, '2', NaN, Infinity, 4, Number.MAX_SAFE_INTEGER + 1]) {
    assertConfigError(() => normalizeConfig({ noteTime: value }));
  }
});

test('sortType boundaries and nonnegative keyword delays are enforced', () => {
  for (const value of [0, 1, 2, 3, 4]) {
    assert.equal(normalizeConfig({ sortType: value }).sortType, value);
  }
  for (const value of [-1, 5, 1.5, '1', NaN]) {
    assertConfigError(() => normalizeConfig({ sortType: value }), /sortType 必须为 0\.\.4/);
  }
  for (const value of [0, 12.5, 250]) {
    assert.equal(normalizeConfig({ keywordDelayMs: value }).keywordDelayMs, value);
  }
  for (const value of [-1, Infinity, -Infinity, NaN, '0', '125.5', 'not-a-number', null]) {
    assertConfigError(() => normalizeConfig({ keywordDelayMs: value }), 'keywordDelayMs 必须是非负数字');
  }
});

test('every positive-integer field rejects zero, fractions, strings, and unsafe values', () => {
  const fields = [
    ['fetchPerKeyword', (value) => ({ fetchPerKeyword: value })],
    ['selectCount', (value) => ({ selectCount: value })],
    ['timeoutMs', (value) => ({ timeoutMs: value })],
    ['loginTimeoutSeconds', (value) => ({ loginTimeoutSeconds: value })],
    ['onebot.timeoutMs', (value) => ({ onebot: { timeoutMs: value } })],
    ['onebot.maxNodes', (value) => ({ onebot: { maxNodes: value } })],
    ['llm.timeoutMs', (value) => ({ llm: { timeoutMs: value } })],
    ['scheduler.intervalMs', (value) => ({ scheduler: { intervalMs: value } })],
  ];
  const invalidValues = [0, -1, 1.5, '1', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1];
  for (const [name, makeInput] of fields) {
    for (const value of invalidValues) {
      assertConfigError(() => normalizeConfig(makeInput(value)), `${name} 必须是正整数`);
    }
    assert.equal(normalizeConfig(makeInput(1)).noteTime, defaultConfig.noteTime);
  }
});

test('top-level and nested configuration must have object shapes', () => {
  for (const value of [null, [], 'config', 42, true]) {
    assertConfigError(() => normalizeConfig(value), '插件配置必须是对象');
  }
  for (const name of ['onebot', 'llm', 'scheduler']) {
    for (const value of [null, [], 'bad', 1]) {
      assertConfigError(() => normalizeConfig({ [name]: value }), `${name} 必须是对象`);
    }
  }
});

test('OneBot targets are mutually exclusive', () => {
  assertConfigError(
    () => normalizeConfig({ onebot: { groupId: 'group', userId: 'user' } }),
    'onebot.groupId 与 onebot.userId 只能配置一个',
  );
  assert.doesNotThrow(() => normalizeConfig({ onebot: { groupId: 'group', userId: '' } }));
  assert.doesNotThrow(() => normalizeConfig({ onebot: { groupId: '', userId: 'user' } }));
});

test('OneBot and LLM URLs must be absolute HTTP(S) URLs', () => {
  assert.equal(normalizeConfig({ onebot: { baseUrl: 'HTTP://example.test/api' } }).onebot.baseUrl, 'HTTP://example.test/api');
  assert.equal(normalizeConfig({ llm: { url: 'https://example.test/v1' } }).llm.url, 'https://example.test/v1');
  const invalidCases = [
    ['onebot.baseUrl', (value) => ({ onebot: { baseUrl: value } })],
    ['llm.url', (value) => ({ llm: { url: value } })],
  ];
  for (const [name, makeInput] of invalidCases) {
    for (const value of ['file:///tmp/socket', 'ftp://example.test', 'relative/path', '', null, 42]) {
      assertConfigError(() => normalizeConfig(makeInput(value)), `${name} 必须是 HTTP(S) URL`);
    }
  }
});

test('scheduler.enabled must remain a boolean', () => {
  for (const value of ['true', 0, 1, null, {}]) {
    assertConfigError(() => normalizeConfig({ scheduler: { enabled: value } }), 'scheduler.enabled 必须是布尔值');
  }
});

test('all filesystem paths must be nonempty strings', () => {
  for (const name of ['pythonBin', 'vendorDir', 'cookiePath', 'qrPath', 'statePath']) {
    for (const value of ['', '   ', 42, {}, []]) {
      assertConfigError(() => normalizeConfig({ [name]: value }), '路径必须是非空字符串');
    }
  }
});
