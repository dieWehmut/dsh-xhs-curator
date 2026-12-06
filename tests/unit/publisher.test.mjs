import assert from 'node:assert/strict';
import test from 'node:test';

import { ErrorCodes, XhsDigestError } from '../../lib/errors.mjs';
import { buildForwardNodes, OneBotPublisher, splitByLimit } from '../../lib/publisher.mjs';

function makeNotes(count = 2) {
  return Array.from({ length: count }, (_, index) => ({
    note_id: `n${index + 1}`,
    title: `笔记 ${index + 1}`,
    author: `作者 ${index + 1}`,
    likes: index + 1,
    desc: `摘要 ${index + 1}`,
    url: `https://example.test/${index + 1}`,
  }));
}

function reply({ httpStatus = 200, retcode = 0, status = 'ok', data = {}, wording, message } = {}) {
  return {
    ok: httpStatus >= 200 && httpStatus < 300,
    status: httpStatus,
    json: async () => ({ retcode, status, data, ...(wording === undefined ? {} : { wording }), ...(message === undefined ? {} : { message }) }),
  };
}

function recordingFetch(calls) {
  return async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    return reply({ data: { ok: true } });
  };
}

function assertErrorCode(code, message) {
  return (error) => {
    assert.ok(error instanceof XhsDigestError);
    assert.equal(error.code, code);
    if (message) assert.match(error.message, message);
    return true;
  };
}

test('buildForwardNodes creates a dated header and one rendered node per note', () => {
  const notes = makeNotes(2);
  const nodes = buildForwardNodes(notes, { senderName: '测试日报', senderId: 123, date: '2026-12-05' });
  assert.equal(nodes.length, 3);
  assert.deepEqual(nodes[0], {
    type: 'node',
    data: {
      name: '测试日报',
      uin: '123',
      content: [{ type: 'text', data: { text: '📕 小红书精选日报 2026-12-05\n本期 2 条\n\n—— 以下是本期精选 ——' } }],
    },
  });
  assert.equal(nodes[1].data.name, '测试日报');
  assert.equal(nodes[1].data.uin, '123');
  assert.match(nodes[1].data.content[0].data.text, /^1\. 笔记 1/);
  assert.match(nodes[2].data.content[0].data.text, /^2\. 笔记 2/);
});

test('buildForwardNodes uses defaults and supports an empty digest', () => {
  const nodes = buildForwardNodes([]);
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].data.name, '小红书日报');
  assert.equal(nodes[0].data.uin, '10000');
  assert.match(nodes[0].data.content[0].data.text, /^📕 小红书精选日报 \d{4}-\d{2}-\d{2}\n本期 0 条/);
});

test('splitByLimit handles empty, exact, and partial batches without mutation', () => {
  assert.deepEqual(splitByLimit([]), []);
  assert.deepEqual(splitByLimit([1, 2, 3, 4], 2), [[1, 2], [3, 4]]);
  assert.deepEqual(splitByLimit([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(splitByLimit([1, 2], 1), [[1], [2]]);
  assert.deepEqual(splitByLimit([1, 2], 90), [[1, 2]]);
  const original = [1, 2, 3];
  const batches = splitByLimit(original, 2);
  assert.deepEqual(original, [1, 2, 3]);
  assert.notStrictEqual(batches[0], original);
});

test('splitByLimit rejects invalid limits', () => {
  for (const limit of [0, -1, 1.5, NaN, Infinity, '2', null]) {
    assert.throws(() => splitByLimit([1], limit), { name: 'TypeError', message: 'limit 必须是正整数' });
  }
});

test('constructor normalizes targets and base URL and validates runtime configuration', () => {
  const fetch = async () => reply();
  const publisher = new OneBotPublisher({ baseUrl: 'https://onebot.test///', groupId: 123, senderId: 456, fetch });
  assert.equal(publisher.baseUrl, 'https://onebot.test');
  assert.equal(publisher.groupId, '123');
  assert.equal(publisher.senderId, '456');
  assert.equal(publisher.userId, '');

  const defaults = new OneBotPublisher({ userId: 'user', fetch });
  assert.equal(defaults.baseUrl, 'http://127.0.0.1:3000');
  assert.equal(defaults.timeoutMs, 10000);
  assert.equal(defaults.senderName, '小红书日报');
  assert.equal(defaults.senderId, '10000');
  assert.equal(defaults.maxNodes, 90);

  for (const target of [{}, { groupId: 'group', userId: 'user' }]) {
    assert.throws(
      () => new OneBotPublisher({ ...target, fetch }),
      assertErrorCode(ErrorCodes.CONFIG, /推送需要且只能有一个 groupId 或 userId/),
    );
  }
  assert.throws(
    () => new OneBotPublisher({ groupId: 'group', fetch: 'not-a-function' }),
    assertErrorCode(ErrorCodes.CONFIG, /当前 Node\.js 没有 fetch/),
  );
});

test('request sends OneBot HTTP JSON and returns data for a synchronous ok status', async () => {
  const calls = [];
  const publisher = new OneBotPublisher({
    baseUrl: 'https://onebot.test/',
    token: 'test-token',
    groupId: 'group',
    fetch: async (url, options) => {
      calls.push({ url, options });
      return reply({ status: 'ok', data: { sequence: calls.length } });
    },
  });

  assert.deepEqual(await publisher.request('get_login_info'), { sequence: 1 });
  assert.deepEqual(await publisher.request('custom_action', { value: 42 }), { sequence: 2 });
  assert.equal(calls[0].url, 'https://onebot.test/get_login_info');
  assert.equal(calls[1].url, 'https://onebot.test/custom_action');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers['content-type'], 'application/json');
  assert.equal(calls[0].options.headers.authorization, 'Bearer test-token');
  assert.equal(calls[0].options.body, '{}');
  assert.equal(calls[1].options.body, '{"value":42}');
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  assert.equal(calls[0].options.redirect, 'error');

  let headers;
  const withoutToken = new OneBotPublisher({
    userId: 'user',
    fetch: async (_url, options) => {
      headers = options.headers;
      return reply();
    },
  });
  await withoutToken.request('get_login_info');
  assert.equal(Object.hasOwn(headers, 'authorization'), false);
});

test('request exposes structured HTTP errors without parsing an error body', async () => {
  let jsonCalls = 0;
  const publisher = new OneBotPublisher({
    groupId: 'group',
    fetch: async () => ({ ok: false, status: 503, json: async () => { jsonCalls += 1; return {}; } }),
  });
  await assert.rejects(
    publisher.request('get_login_info'),
    (error) => {
      assert.ok(error instanceof XhsDigestError);
      assert.equal(error.code, ErrorCodes.PUBLISH);
      assert.equal(error.message, 'OneBot HTTP 503');
      assert.equal(error.status, 503);
      return true;
    },
  );
  assert.equal(jsonCalls, 0);
});

test('request rejects unsuccessful OneBot envelopes with safe diagnostic details', async () => {
  const cases = [
    [{ retcode: 1404, status: 'failed', wording: 'bad target' }, 1404, 'bad target'],
    [{ retcode: 1, status: 'failed', message: 'fallback message' }, 1, 'fallback message'],
    [{ retcode: 0, status: 'failed', wording: 'not ready' }, 0, 'not ready'],
  ];
  for (const [envelope, retcode, wording] of cases) {
    const publisher = new OneBotPublisher({ groupId: 'group', fetch: async () => reply(envelope) });
    await assert.rejects(publisher.request('send_group_forward_msg'), (error) => {
      assert.ok(error instanceof XhsDigestError);
      assert.equal(error.code, ErrorCodes.PUBLISH);
      assert.equal(error.message, 'OneBot send_group_forward_msg 返回失败');
      assert.deepEqual(error.details, { retcode });
      assert.equal(JSON.stringify(error).includes(wording), false);
      return true;
    });
  }
});

test('request wraps transport and response JSON failures and preserves their causes', async () => {
  const failures = [
    new TypeError('connection reset'),
    new SyntaxError('invalid response JSON'),
  ];
  for (const cause of failures) {
    const publisher = new OneBotPublisher({
      userId: 'user',
      fetch: async () => {
        if (cause instanceof TypeError) throw cause;
        return { ok: true, status: 200, json: async () => { throw cause; } };
      },
    });
    await assert.rejects(publisher.request('get_login_info'), (error) => {
      assert.ok(error instanceof XhsDigestError);
      assert.equal(error.code, ErrorCodes.PUBLISH);
      assert.equal(error.message, 'OneBot get_login_info 请求失败');
      assert.equal(error.cause, cause);
      return true;
    });
  }
});

test('request aborts a slow socket and wraps the timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'], now: 0 });
  const publisher = new OneBotPublisher({
    userId: 'user',
    timeoutMs: 10,
    fetch: async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      t.mock.timers.tick(20);
    }),
  });
  await assert.rejects(publisher.request('get_login_info'), (error) => {
    assert.equal(error.code, ErrorCodes.PUBLISH);
    assert.equal(error.message, 'OneBot get_login_info 请求失败');
    assert.equal(error.cause.message, 'OneBot get_login_info 超时');
    return true;
  });
});

test('request rejects an async acceptance instead of reporting delivery', async () => {
  const publisher = new OneBotPublisher({
    groupId: 'group',
    fetch: async () => reply({ status: 'async', data: { message_id: 7 } }),
  });
  await assert.rejects(publisher.request('send_group_forward_msg'), (error) => {
    assert.ok(error instanceof XhsDigestError);
    assert.equal(error.code, ErrorCodes.PUBLISH);
    assert.equal(error.message, 'OneBot send_group_forward_msg 已被异步受理，投递未确认');
    assert.deepEqual(error.details, { reason: 'ONEBOT_ASYNC_PENDING', retcode: 0, status: 'async' });
    return true;
  });
});

test('request rejects a success envelope without usable result data', async () => {
  for (const [label, envelope] of [
    ['missing data', { retcode: 0, status: 'ok' }],
    ['null data', { retcode: 0, status: 'ok', data: null }],
    ['undefined data', { retcode: 0, status: 'ok', data: undefined }],
  ]) {
    const publisher = new OneBotPublisher({
      groupId: 'group',
      fetch: async () => ({ ok: true, status: 200, json: async () => envelope }),
    });
    await assert.rejects(publisher.request('send_group_forward_msg'), (error) => {
      assert.ok(error instanceof XhsDigestError, label);
      assert.equal(error.code, ErrorCodes.PUBLISH, label);
      assert.equal(error.message, 'OneBot send_group_forward_msg 成功但缺少结果 data', label);
      assert.deepEqual(error.details, { reason: 'INVALID_ONEBOT_DATA', retcode: 0 }, label);
      return true;
    });
  }
});

test('request rejects envelopes that are not an object with an integer retcode', async () => {
  for (const [label, envelope] of [
    ['null payload', null],
    ['array payload', []],
    ['string payload', 'ok'],
    ['missing retcode', { status: 'ok', data: {} }],
    ['string retcode', { retcode: '0', status: 'ok', data: {} }],
    ['fractional retcode', { retcode: 0.5, status: 'ok', data: {} }],
    ['unsafe retcode', { retcode: Number.MAX_SAFE_INTEGER + 2, status: 'ok', data: {} }],
  ]) {
    const publisher = new OneBotPublisher({
      groupId: 'group',
      fetch: async () => ({ ok: true, status: 200, json: async () => envelope }),
    });
    await assert.rejects(publisher.request('get_login_info'), (error) => {
      assert.ok(error instanceof XhsDigestError, label);
      assert.equal(error.code, ErrorCodes.PUBLISH, label);
      if (label === 'null payload' || label === 'array payload' || label === 'string payload') {
        assert.equal(error.message, 'OneBot get_login_info 响应不是 JSON 对象', label);
        assert.deepEqual(error.details, { reason: 'INVALID_ONEBOT_RESPONSE' }, label);
      } else {
        assert.equal(error.message, 'OneBot get_login_info 响应缺少整数 retcode', label);
        assert.deepEqual(error.details, { reason: 'INVALID_RETCODE' }, label);
      }
      return true;
    });
  }
});

test('request accepts an absent status and falsy-but-present result data', async () => {
  const publisher = new OneBotPublisher({
    userId: 'user',
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ retcode: 0, data: 0 }) }),
  });
  assert.equal(await publisher.request('get_login_info'), 0);
});

test('an unconfirmed OneBot response stops publishing before any batch is sent', async () => {
  const calls = [];
  const publisher = new OneBotPublisher({
    groupId: 'group',
    maxNodes: 1,
    fetch: async (url) => {
      calls.push(url);
      return reply({ status: 'async', data: { message_id: 1 } });
    },
  });
  await assert.rejects(publisher.publish(makeNotes(2)), (error) => {
    assert.equal(error.code, ErrorCodes.PUBLISH);
    assert.deepEqual(error.details, { reason: 'ONEBOT_ASYNC_PENDING', retcode: 0, status: 'async' });
    return true;
  });
  assert.deepEqual(calls, ['http://127.0.0.1:3000/get_login_info']);
});

test('publish skips an empty digest without a health check or network request', async () => {
  let calls = 0;
  const publisher = new OneBotPublisher({ groupId: 'group', fetch: async () => { calls += 1; return reply(); } });
  assert.deepEqual(await publisher.publish([]), { ok: true, skipped: true, batches: 0 });
  assert.equal(calls, 0);
});

test('group publishing checks login and sends bounded forward batches in order', async () => {
  const calls = [];
  const notes = makeNotes(4);
  const publisher = new OneBotPublisher({
    baseUrl: 'https://onebot.test',
    groupId: 123,
    senderName: '群日报',
    senderId: 999,
    maxNodes: 3,
    fetch: recordingFetch(calls),
  });
  const result = await publisher.publish(notes, { date: '2026-12-05' });
  assert.deepEqual(result, { ok: true, skipped: false, batches: 2, count: 4 });
  assert.equal(calls.length, 3);
  assert.match(calls[0].url, /\/get_login_info$/);
  assert.match(calls[1].url, /\/send_group_forward_msg$/);
  assert.match(calls[2].url, /\/send_group_forward_msg$/);

  const sends = calls.slice(1).map((call) => call.body);
  assert.deepEqual(sends.map((body) => body.messages.length), [3, 2]);
  assert.ok(sends.every((body) => body.group_id === '123'));
  assert.ok(sends.every((body) => !Object.hasOwn(body, 'user_id')));
  assert.deepEqual(
    sends.flatMap((body) => body.messages),
    buildForwardNodes(notes, { senderName: '群日报', senderId: 999, date: '2026-12-05' }),
  );
});

test('private publishing targets exactly one user', async () => {
  const calls = [];
  const publisher = new OneBotPublisher({ userId: 456, fetch: recordingFetch(calls) });
  const result = await publisher.publish(makeNotes(1), { date: '2026-12-05' });
  assert.deepEqual(result, { ok: true, skipped: false, batches: 1, count: 1 });
  assert.match(calls[1].url, /\/send_private_forward_msg$/);
  assert.equal(calls[1].body.user_id, '456');
  assert.equal(Object.hasOwn(calls[1].body, 'group_id'), false);
});

test('a 404 send falls back to send_forward_msg with the group message type', async () => {
  const calls = [];
  const publisher = new OneBotPublisher({
    groupId: 'group',
    fetch: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      if (url.endsWith('/send_group_forward_msg')) return reply({ httpStatus: 404 });
      return reply();
    },
  });
  const result = await publisher.publish(makeNotes(1));
  assert.equal(result.batches, 1);
  assert.equal(calls.length, 3);
  assert.match(calls[2].url, /\/send_forward_msg$/);
  assert.equal(calls[2].body.group_id, 'group');
  assert.equal(calls[2].body.message_type, 'group');
  assert.equal(calls[2].body.messages.length, 2);
});

test('private alias fallback is applied independently to every batch', async () => {
  const calls = [];
  const publisher = new OneBotPublisher({
    userId: 'user',
    maxNodes: 2,
    fetch: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      if (url.endsWith('/send_private_forward_msg')) return reply({ httpStatus: 404 });
      return reply();
    },
  });
  const result = await publisher.publish(makeNotes(2));
  assert.equal(result.batches, 2);
  assert.equal(calls.length, 5);
  const aliases = calls.filter((call) => call.url.endsWith('/send_forward_msg'));
  assert.equal(aliases.length, 2);
  assert.ok(aliases.every((call) => call.body.user_id === 'user'));
  assert.ok(aliases.every((call) => call.body.message_type === 'private'));
  assert.deepEqual(aliases.map((call) => call.body.messages.length), [2, 1]);
});

test('non-404 publish failures stop later batches and do not invoke the alias', async () => {
  const calls = [];
  const publisher = new OneBotPublisher({
    groupId: 'group',
    maxNodes: 1,
    fetch: async (url) => {
      calls.push(url);
      if (url.endsWith('/send_group_forward_msg')) return reply({ httpStatus: 500 });
      return reply();
    },
  });
  await assert.rejects(
    publisher.publish(makeNotes(2)),
    (error) => {
      assert.equal(error.code, ErrorCodes.PUBLISH);
      assert.equal(error.status, 500);
      return true;
    },
  );
  assert.equal(calls.length, 2);
  assert.equal(calls.some((url) => url.endsWith('/send_forward_msg')), false);
});
