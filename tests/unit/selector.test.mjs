import assert from 'node:assert/strict';
import test from 'node:test';

import { pickN, renderItem, selectNotes } from '../../lib/selector.mjs';

function makeNotes(count = 6) {
  return Array.from({ length: count }, (_, index) => ({
    note_id: `n${index + 1}`,
    title: `标题 ${index + 1}`,
    desc: `摘要 ${index + 1}`,
    likes: index * 10,
    keyword: 'AI',
    url: `https://example.test/notes/${index + 1}`,
  }));
}

function llmResponse(content) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content } }] }),
  };
}

test('renderItem formats indexes, fallbacks, numeric likes, and bounded descriptions', () => {
  const text = renderItem({
    title: '  一条笔记  ',
    author: '作者',
    likes: '128',
    url: 'https://example.test/note',
    desc: 'x'.repeat(300),
  }, 4);
  const lines = text.split('\n');
  assert.equal(lines[0], '5. 一条笔记');
  assert.equal(lines[1], '作者：作者 ｜ ❤️ 128');
  assert.equal(lines[2], '链接：https://example.test/note');
  assert.equal(lines[3].length, 240);
  assert.equal(lines[3], 'x'.repeat(240));

  assert.equal(renderItem({}), '1. 无标题\n作者：未知 ｜ ❤️ 0\n链接：无\n');
  assert.equal(renderItem({ title: 123, likes: 'invalid', desc: 456 }).split('\n')[0], '1. 123');
  assert.equal(renderItem({ title: 123, likes: 'invalid', desc: 456 }).split('\n')[3], '456');
});

test('pickN preserves order, handles limits, and does not mutate the source', () => {
  const notes = makeNotes(3);
  const selected = pickN(notes, 2);
  assert.deepEqual(selected, notes.slice(0, 2));
  assert.notStrictEqual(selected, notes);
  assert.deepEqual(pickN(notes, 0), []);
  assert.deepEqual(pickN(notes, 99), notes);
  assert.deepEqual(notes, makeNotes(3));
});

test('selection short-circuits without candidates, credentials, URL, or a positive count', async () => {
  const notes = makeNotes(7);
  let calls = 0;
  const fetch = async () => {
    calls += 1;
    return llmResponse('{"ids":["n2"]}');
  };

  assert.deepEqual(await selectNotes([], { llm: { key: 'key', url: 'https://llm.test' }, fetch }), []);
  assert.deepEqual(await selectNotes(notes, { count: 2, fetch }), notes.slice(0, 2));
  assert.deepEqual(await selectNotes(notes, { count: 2, llm: { key: '', url: 'https://llm.test' }, fetch }), notes.slice(0, 2));
  assert.deepEqual(await selectNotes(notes, { count: 2, llm: { key: 'key', url: '' }, fetch }), notes.slice(0, 2));
  assert.deepEqual(await selectNotes(notes, { count: 0, llm: { key: 'key', url: 'https://llm.test' }, fetch }), []);
  assert.equal(calls, 0);
});

test('selection falls back when the runtime has no fetch implementation', async (t) => {
  t.mock.property(globalThis, 'fetch', undefined);
  const notes = makeNotes(3);
  const selected = await selectNotes(notes, {
    count: 2,
    llm: { key: 'key', url: 'https://llm.test' },
  });
  assert.deepEqual(selected, notes.slice(0, 2));
});

test('successful selection sends bounded candidates and honors model ordering', async () => {
  const notes = makeNotes(8);
  const snapshot = structuredClone(notes);
  let requestUrl;
  let requestOptions;
  const fetch = async (url, options) => {
    requestUrl = url;
    requestOptions = options;
    return llmResponse('```json\n{"ids":["n4","n2"]}\n```');
  };

  const selected = await selectNotes(notes, {
    count: 2,
    llm: {
      url: 'https://llm.test/chat',
      key: 'test-key',
      model: 'custom-model',
      prompt: 'custom selection rules',
      timeoutMs: 1234,
    },
    fetch,
  });

  assert.deepEqual(selected.map((note) => note.note_id), ['n4', 'n2']);
  assert.equal(requestUrl, 'https://llm.test/chat');
  assert.equal(requestOptions.method, 'POST');
  assert.equal(requestOptions.headers['content-type'], 'application/json');
  assert.equal(requestOptions.headers.authorization, 'Bearer test-key');
  assert.ok(requestOptions.signal instanceof AbortSignal);

  const body = JSON.parse(requestOptions.body);
  assert.equal(body.model, 'custom-model');
  assert.equal(body.messages[0].content, 'custom selection rules');
  assert.equal(body.temperature, 0.2);
  assert.equal(body.max_tokens, 300);
  assert.equal(body.stream, false);
  assert.match(body.messages[1].content, /^选择 2 条：/);
  assert.match(body.messages[1].content, /"note_id":"n6"/);
  assert.doesNotMatch(body.messages[1].content, /"note_id":"n7"/);
  assert.deepEqual(notes, snapshot);
});

test('default model and prompt are used when optional LLM settings are absent', async () => {
  let body;
  const selected = await selectNotes(makeNotes(2), {
    count: 1,
    llm: { key: 'key', url: 'https://llm.test/chat' },
    fetch: async (_url, options) => {
      body = JSON.parse(options.body);
      return llmResponse('{"selected_ids":["n2"]}');
    },
  });
  assert.deepEqual(selected.map((note) => note.note_id), ['n2']);
  assert.equal(body.model, 'deepseek-v4-flash');
  assert.match(body.messages[0].content, /只返回 \{"ids":\["笔记ID"\]\}/);
});

test('supported JSON envelopes and quoted prose IDs are parsed', async () => {
  const cases = [
    ['["n2","n1"]', ['n2', 'n1']],
    ['{"ids":["n2","n1"]}', ['n2', 'n1']],
    ['{"selected":["n2","n1"]}', ['n2', 'n1']],
    ['{"selected_ids":["n2","n1"]}', ['n2', 'n1']],
    ['{"note_ids":["n2","n1"]}', ['n2', 'n1']],
    ['I choose "n2" and \'n1\'', ['n2', 'n1']],
    ['{"ids":["2",1]}', ['n1', 'n2']],
  ];
  for (const [content, expected] of cases) {
    const selected = await selectNotes(makeNotes(3), {
      count: 2,
      llm: { key: 'key', url: 'https://llm.test' },
      fetch: async () => llmResponse(content),
    });
    assert.deepEqual(selected.map((note) => note.note_id), expected, content);
  }
});

test('duplicate, unknown, and out-of-window IDs cannot displace fetched notes', async () => {
  const notes = makeNotes(8);
  const selected = await selectNotes(notes, {
    count: 2,
    llm: { key: 'key', url: 'https://llm.test' },
    fetch: async () => llmResponse('{"ids":["n3","n3","n8","unknown","n2","n1"]}'),
  });
  assert.deepEqual(selected.map((note) => note.note_id), ['n3', 'n2']);
});

test('partial or non-array model answers are completed in deterministic order', async () => {
  const cases = [
    ['{"ids":["n3","unknown"]}', ['n3', 'n1', 'n2']],
    ['{"ids":"n3"}', ['n1', 'n2', 'n3']],
    ['not JSON and no quoted ID', ['n1', 'n2', 'n3']],
    ['{"unrelated":[]}', ['n1', 'n2', 'n3']],
  ];
  for (const [content, expected] of cases) {
    const selected = await selectNotes(makeNotes(4), {
      count: 3,
      llm: { key: 'key', url: 'https://llm.test' },
      fetch: async () => llmResponse(content),
    });
    assert.deepEqual(selected.map((note) => note.note_id), expected, content);
  }
});

test('HTTP, network, JSON, and schema failures warn and return deterministic fallback', async (t) => {
  const cases = [
    ['HTTP error', async () => ({ ok: false, status: 503, json: async () => ({}) }), 'LLM HTTP 503'],
    ['network error', async () => { throw new Error('socket unavailable'); }, 'socket unavailable'],
    ['JSON error', async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad JSON'); } }), 'bad JSON'],
    ['missing content', async () => ({ ok: true, status: 200, json: async () => ({ choices: [] }) }), 'LLM 响应缺少文本'],
    ['null payload', async () => ({ ok: true, status: 200, json: async () => null }), 'LLM 响应缺少文本'],
  ];

  for (const [name, fetch, expectedWarning] of cases) {
    await t.test(name, async () => {
      const notes = makeNotes(6);
      const warnings = [];
      const selected = await selectNotes(notes, {
        count: 2,
        llm: { key: 'key', url: 'https://llm.test' },
        fetch,
        logger: { warn: (...args) => warnings.push(args) },
      });
      assert.deepEqual(selected, notes.slice(0, 2));
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0][0], 'LLM 精选失败，使用顺序降级');
      assert.equal(warnings[0].length, 1);
      assert.equal(JSON.stringify(warnings).includes(expectedWarning), false);
    });
  }
});

test('an aborted slow request falls back without waiting for a real timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'], now: 0 });
  const notes = makeNotes(3);
  const warnings = [];
  const fetch = async (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    t.mock.timers.tick(20);
  });
  const selected = await selectNotes(notes, {
    count: 2,
    llm: { key: 'key', url: 'https://llm.test', timeoutMs: 10 },
    fetch,
    logger: { warn: (...args) => warnings.push(args) },
  });
  assert.deepEqual(selected, notes.slice(0, 2));
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings, [['LLM 精选失败，使用顺序降级']]);
});
