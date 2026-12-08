import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { normalizeConfig } from '../../lib/config.mjs';
import { createDigestService, executeWithInput, fetchNotes } from '../../lib/index.mjs';
import { OneBotPublisher } from '../../lib/publisher.mjs';
import { jsonBody, localServer as createLocalServer, memoryFetch, reply } from '../helpers/http.mjs';
import { testPdf } from '../helpers/pdf.mjs';
import { temporaryDirectory } from '../helpers/temp.mjs';

const sharedPackageOptions = () => ({
  env: process.env.DSH_DIGEST_DELIVERY_MODULE
    ? { DSH_DIGEST_DELIVERY_MODULE: process.env.DSH_DIGEST_DELIVERY_MODULE }
    : {},
});

const NOTES = [
  { note_id: 'note-a', title: 'AI 编程实测', author: '作者甲', likes: 21, desc: '真实代码任务与耗时对比。', url: 'https://notes.test/a', time: '2026-12-05T08:00:00Z' },
  { note_id: 'note-b', title: '本地智能体实践', author: '作者乙', likes: 32, desc: '任务恢复与工具调用的踩坑记录。', url: 'https://notes.test/b', time: '2026-12-05T09:00:00Z' },
  { note_id: 'note-c', title: '模型评测笔记', author: '作者丙', likes: 18, desc: '模型选择的质量与成本权衡。', url: 'https://notes.test/c', time: '2026-12-05T10:00:00Z' },
];

async function localServer(t, handler) {
  const server = await createLocalServer(t, handler);
  return server;
}

async function fixture(t, urls) {
  const directory = await temporaryDirectory(t);
  const config = normalizeConfig({
    statePath: join(directory, 'state.json'),
    keywords: ['AI'],
    selectCount: 2,
    keywordDelayMs: 0,
    timeoutMs: 1500,
    onebot: {
      baseUrl: urls.qq.baseUrl,
      token: 'local-onebot-token',
      groupId: '123456',
      senderId: '424242',
      timeoutMs: 2000,
    },
    llm: {
      url: `${urls.llm.baseUrl}/chat/completions`,
      key: 'local-llm-key',
      model: 'integration-model',
      timeoutMs: 2000,
    },
  });
  return { directory, config };
}

/** Real execFile + stdin/stdout protocol, with a local Python crawler replacing XHS. */
async function fakeCrawler(t, { requestFile, mode = () => 'ok' }) {
  const directory = await temporaryDirectory(t);
  const script = join(directory, 'crawler.py');
  await writeFile(script, `import json
import os
import sys
import time

with open(${JSON.stringify(requestFile)}, 'a', encoding='utf-8') as requests:
    requests.write(json.dumps(json.load(sys.stdin)) + '\\n')
notes = ${JSON.stringify(NOTES)}
mode = os.environ['XHS_TEST_CRAWLER_MODE']
if mode == 'failure':
    print(json.dumps({'ok': False, 'error': {'code': 'COOKIE_INVALID', 'message': 'simulated crawler cookie expired'}}))
    raise SystemExit(2)
if mode == 'hang':
    with open(${JSON.stringify(requestFile + '.pid')}, 'a', encoding='utf-8') as pid_file:
        pid_file.write(str(os.getpid()))
    while True:
        time.sleep(1)
print(json.dumps({'ok': True, 'notes': notes + [notes[0]]}))
`);
  return {
    pythonBin: 'python3',
    execute: (binary, args, options) => executeWithInput(binary, [...args.slice(0, -1), script], {
      ...options,
      env: { ...options.env, XHS_TEST_CRAWLER_MODE: mode() },
    }),
  };
}

test('synthetic crawler subprocess -> mock LLM and OneBot HTTP, with alias and dedup recovery', async (t) => {
  const llmRequests = [];
  const qqRequests = [];
  const llm = await localServer(t, async (request, response) => {
    const body = await jsonBody(request);
    llmRequests.push({ url: request.url, authorization: request.headers.authorization, body });
    reply(response, 200, { choices: [{ message: { content: JSON.stringify({ ids: ['note-b', 'not-a-fetched-id'] }) } }] });
  });
  const qq = await localServer(t, async (request, response) => {
    const body = await jsonBody(request);
    qqRequests.push({ url: request.url, authorization: request.headers.authorization, body });
    if (request.url === '/send_group_forward_msg') {
      reply(response, 404, { message: 'legacy endpoint required' });
    } else {
      reply(response, 200, { retcode: 0, status: 'ok', data: { user_id: 424242 } });
    }
  });
  const { config, directory } = await fixture(t, { llm, qq });
  const crawler = await fakeCrawler(t, { requestFile: join(directory, 'crawler-requests.jsonl') });
  const service = createDigestService({ ...config, pythonBin: crawler.pythonBin }, {
    execute: crawler.execute,
    publisher: new OneBotPublisher({ ...config.onebot, fetch: qq.fetch }),
    llmFetch: llm.fetch,
  });

  const first = await service.run();
  assert.equal(first.ok, true);
  assert.equal(first.fetched, 4, 'the crawler returned a deliberate duplicate');
  assert.equal(first.count, 2);
  assert.deepEqual(first.ids, ['note-b', 'note-a'], 'unknown LLM IDs are discarded and missing picks are filled');
  assert.equal(llmRequests.length, 1);
  assert.equal(llmRequests[0].url, '/chat/completions');
  assert.equal(llmRequests[0].authorization, 'Bearer local-llm-key');
  assert.equal(llmRequests[0].body.model, 'integration-model');
  assert.match(llmRequests[0].body.messages[1].content, /本地智能体实践/);
  assert.deepEqual(qqRequests.map((request) => request.url), [
    '/get_login_info', '/send_group_forward_msg', '/send_forward_msg',
  ]);
  assert.ok(qqRequests.every((request) => request.authorization === 'Bearer local-onebot-token'));
  assert.equal(qqRequests[2].body.group_id, '123456');
  assert.equal(qqRequests[2].body.message_type, 'group');
  assert.equal(qqRequests[2].body.messages.length, 3);
  assert.equal(qqRequests[2].body.messages[0].data.uin, '424242');
  assert.match(qqRequests[2].body.messages[1].data.content[0].data.text, /本地智能体实践/);
  assert.match(qqRequests[2].body.messages[2].data.content[0].data.text, /AI 编程实测/);
  const state = JSON.parse(await readFile(config.statePath, 'utf8'));
  assert.deepEqual(state.sent, ['note-b', 'note-a']);
  const crawlRequest = JSON.parse((await readFile(join(directory, 'crawler-requests.jsonl'), 'utf8')).trim());
  assert.deepEqual(crawlRequest.keywords, ['AI']);
  assert.ok(crawlRequest.vendor_dir);
  assert.equal(crawlRequest.keyword_delay_ms, 0);

  const repeated = await service.run();
  assert.deepEqual(repeated.ids, ['note-c'], 'only the unsent note is selected on the second run');
  assert.deepEqual(JSON.parse(await readFile(config.statePath, 'utf8')).sent, ['note-b', 'note-a', 'note-c']);
  const exhausted = await service.run();
  assert.equal(exhausted.skipped, true);
  assert.equal(exhausted.reason, 'no-fresh-notes');
  assert.equal(exhausted.count, 0);
  assert.equal(llmRequests.length, 2);
  assert.equal(qqRequests.length, 6);
});

test('QQ transport failure leaves state uncommitted and a retry publishes fresh notes', async (t) => {
  let llmCalls = 0;
  let publishCalls = 0;
  let qqAvailable = false;
  const llm = await localServer(t, async (request, response) => {
    await jsonBody(request);
    llmCalls += 1;
    reply(response, 200, { choices: [{ message: { content: '{"ids":["note-a"]}' } }] });
  });
  const qq = await localServer(t, async (request, response) => {
    await jsonBody(request);
    if (request.url === '/get_login_info') {
      if (!qqAvailable) {
        (request.socket || response).destroy(new TypeError('synthetic connection reset'));
        return;
      }
      reply(response, 200, { retcode: 0, status: 'ok', data: { user_id: 424242 } });
      return;
    }
    publishCalls += 1;
    reply(response, 200, { retcode: 0, status: 'ok', data: { message_id: 3 } });
  });
  const { config } = await fixture(t, { llm, qq });
  const dependencies = {
    fetchNotes: async () => NOTES,
    publisher: new OneBotPublisher({ ...config.onebot, fetch: qq.fetch }),
    llmFetch: llm.fetch,
  };
  await assert.rejects(createDigestService(config, dependencies).run(), (error) => {
    assert.equal(error.code, 'PUBLISH_FAILED');
    assert.match(error.message, /get_login_info/);
    return true;
  });
  await assert.rejects(readFile(config.statePath), { code: 'ENOENT' });
  assert.equal(publishCalls, 0);

  qqAvailable = true;
  const recovered = await createDigestService(config, dependencies).run();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.count, 2);
  assert.deepEqual(recovered.ids, ['note-a', 'note-b']);
  assert.equal(publishCalls, 1);
  assert.equal(llmCalls, 2);
  assert.deepEqual(JSON.parse(await readFile(config.statePath, 'utf8')).sent, ['note-a', 'note-b']);
});

test('LLM outage uses deterministic order and still completes delivery', async (t) => {
  const published = [];
  let qqPublishCount = 0;
  const llm = await localServer(t, async (request, response) => {
    await jsonBody(request);
    reply(response, 503, { error: 'model unavailable' });
  });
  const qq = await localServer(t, async (request, response) => {
    const body = await jsonBody(request);
    if (request.url === '/send_group_forward_msg') {
      qqPublishCount += 1;
      published.push(...body.messages.slice(1));
    }
    reply(response, 200, { retcode: 0, status: 'ok', data: { user_id: 424242 } });
  });
  const { config } = await fixture(t, { llm, qq });
  const warnings = [];
  const result = await createDigestService(config, {
    fetchNotes: async () => NOTES,
    publisher: new OneBotPublisher({ ...config.onebot, fetch: qq.fetch }),
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
  }).run();
  assert.equal(result.ok, true);
  assert.deepEqual(result.ids, ['note-a', 'note-b']);
  assert.equal(qqPublishCount, 1);
  assert.match(published[0].data.content[0].data.text, /AI 编程实测/);
  assert.ok(warnings.some((warning) => warning.includes('LLM 精选失败')));
  assert.deepEqual(JSON.parse(await readFile(config.statePath, 'utf8')).sent, ['note-a', 'note-b']);
});

test('synthetic subprocess failures preserve structured codes without QQ or state writes', async (t) => {
  const directory = await temporaryDirectory(t);
  let mode = 'failure';
  const crawler = await fakeCrawler(t, { requestFile: join(directory, 'requests.jsonl'), mode: () => mode });
  const config = normalizeConfig({
    statePath: join(directory, 'state.json'),
    pythonBin: crawler.pythonBin,
    timeoutMs: 1200,
    keywords: ['AI'],
    keywordDelayMs: 0,
    onebot: { groupId: '123456' },
    llm: { key: '' },
  });
  await assert.rejects(fetchNotes(config, { execute: crawler.execute }), (error) => {
    assert.equal(error.code, 'COOKIE_INVALID');
    assert.doesNotMatch(error.message, /simulated crawler cookie expired/);
    return true;
  });
  await assert.rejects(readFile(config.statePath), { code: 'ENOENT' });
  mode = 'ok';
  const notes = await fetchNotes(config, { execute: crawler.execute });
  assert.equal(notes.length, 4);
  assert.equal(notes[0].note_id, 'note-a');
});

test('crawler stdin is closed and timeout reaps a hung child', { timeout: 4000 }, async (t) => {
  const directory = await temporaryDirectory(t);
  const requestFile = join(directory, 'requests.jsonl');
  const crawler = await fakeCrawler(t, { requestFile, mode: () => 'hang' });
  const config = normalizeConfig({ pythonBin: crawler.pythonBin, timeoutMs: 1000 });
  await assert.rejects(fetchNotes(config, { execute: crawler.execute, signal: t.signal }), { code: 'PROCESS_FAILED' });
  const pid = Number(await readFile(requestFile + '.pid', 'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'child confirms it parsed the complete JSON request');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('PDF mode renders and uploads through the shared contract, retrying only transient responses', async (t) => {
  const directory = await temporaryDirectory(t);
  const pdfHelperUrl = new URL('../helpers/pdf.mjs', import.meta.url).href;
  const modulePath = join(directory, 'delivery.mjs');
  await writeFile(modulePath, `
    import assert from 'node:assert/strict';
    import { testPdf } from "${pdfHelperUrl}";
    export function formatDigestText(digest) { return digest.title; }
    export async function renderPdfBuffer(digest) {
      assert.equal(arguments.length, 1);
      if (!digest.items.every((item) => item.url && item.publishedAt && item.source)) throw new Error('invalid digest');
      return testPdf();
    }
    export async function deliverDigest(digest, options) {
      if (typeof options.signal?.throwIfAborted === 'function') options.signal.throwIfAborted();
      assert.deepEqual(options.pdf, testPdf());
      for (let attempt = 1; ; attempt += 1) {
        const response = await options.transport({ url: options.endpoint + '/upload_group_file' }, {
          method: 'POST',
          body: JSON.stringify({ group_id: options.groupId, file: 'data:application/pdf;base64,' + options.pdf.toString('base64'), name: digest.title + '.pdf' }),
        });
        if (response.ok) return { ok: true, attempts: attempt };
        if (attempt >= options.maxAttempts) throw new Error('upload failed');
      }
    }
  `);
  const { pathToFileURL } = await import('node:url');
  const deliveryModuleUrl = pathToFileURL(modulePath).href;
  let attempts = 0;
  let uploadedPdf;
  const fetch = memoryFetch(async (request, response) => {
    attempts += 1;
    let body = '';
    for await (const chunk of request) body += chunk;
    const upload = JSON.parse(body);
    assert.equal(upload.group_id, '123456');
    assert.equal(upload.name, '小红书精选日报 2026-12-06.pdf');
    uploadedPdf = Buffer.from(upload.file.replace('data:application/pdf;base64,', ''), 'base64');
    assert.deepEqual(uploadedPdf, testPdf());
    reply(response, attempts < 3 ? 503 : 200, { retcode: 0, status: 'ok', data: {} });
  });
  const config = normalizeConfig({
    statePath: join(directory, 'state.json'),
    onebot: { mode: 'pdf', groupId: 123456, maxAttempts: 3, retryDelayMs: 0 },
  });
  const result = await createDigestService(config, {
    fetchNotes: async () => NOTES,
    selectNotes: async (notes) => notes,
    onebotFetch: fetch,
    env: { DSH_DIGEST_DELIVERY_MODULE: deliveryModuleUrl },
    now: () => new Date('2026-12-06T08:00:00Z'),
  }).run();
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'pdf');
  assert.equal(attempts, 3);
  assert.deepEqual(uploadedPdf, testPdf());
  assert.equal(JSON.parse(await readFile(config.statePath, 'utf8')).sent.length, 3);
});

test('real shared PDF package posts a file and only then records dedupe', { skip: !process.env.DSH_DIGEST_DELIVERY_MODULE }, async (t) => {
  const directory = await temporaryDirectory(t);
  const requests = [];
  const urls = {};
  const fetch = globalThis.fetch;
  urls.llm = { baseUrl: 'http://127.0.0.1' };
  urls.qq = await localServer(t, async (request, response) => {
    const body = await jsonBody(request);
    requests.push({ url: request.url, headers: request.headers, body });
    assert.equal(request.headers.authorization, 'Bearer local-onebot-token');
    if (request.url === '/upload_group_file') {
      const uri = body.file;
      assert.ok(uri.startsWith('base64://'));
      const pdf = Buffer.from(uri.slice('base64://'.length), 'base64');
      assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
      assert.ok(pdf.length > 10_000, 'the actual shared renderer produced a complete Chinese PDF');
    }
    reply(response, 200, { retcode: 0, status: 'ok', data: {} });
  });
  const config = normalizeConfig({
    statePath: join(directory, 'state.json'),
    onebot: { mode: 'pdf', baseUrl: urls.qq.baseUrl, groupId: 123456, token: 'local-onebot-token', retryDelayMs: 0 },
  });
  const run = () => createDigestService(config, {
    fetchNotes: async () => NOTES,
    selectNotes: async (notes) => notes,
    onebotFetch: (url, init) => new URL(url).host === new URL(urls.qq.baseUrl).host
      ? fetch(url, init)
      : Promise.reject(new Error(`unexpected external request: ${url}`)),
    ...sharedPackageOptions(),
    now: () => new Date('2026-12-06T08:00:00Z'),
  }).run();
  assert.equal((await run()).ok, true);
  assert.deepEqual(requests.map(({ url }) => url), ['/upload_group_file']);
  assert.equal(requests[0].body.group_id, '123456');
  assert.match(requests[0].body.name, /小红书精选日报-2026-12-06\.pdf$/);
  assert.equal(JSON.parse(await readFile(config.statePath, 'utf8')).sent.length, 3);
});

for (const failure of ['reject', 'http']) {
  test(`real shared PDF ${failure} is not committed as sent`, { skip: !process.env.DSH_DIGEST_DELIVERY_MODULE }, async (t) => {
    const directory = await temporaryDirectory(t);
    const urls = { llm: { baseUrl: 'http://127.0.0.1' } };
    const fetch = globalThis.fetch;
    urls.qq = await localServer(t, async (request, response) => {
      await jsonBody(request);
      if (failure === 'reject') reply(response, 200, { retcode: 1404, status: 'failed', message: 'local mock rejection' });
      else reply(response, 503, { retcode: 503, status: 'failed', message: 'local mock outage' });
    });
    const config = normalizeConfig({
      statePath: join(directory, 'state.json'),
      onebot: { mode: 'pdf', baseUrl: urls.qq.baseUrl, groupId: 123456, maxAttempts: 2, retryDelayMs: 0 },
    });
    await assert.rejects(() => createDigestService(config, {
      fetchNotes: async () => NOTES,
      selectNotes: async (notes) => notes,
      onebotFetch: (url, init) => new URL(url).host === new URL(urls.qq.baseUrl).host
        ? fetch(url, init)
        : Promise.reject(new Error(`unexpected external request: ${url}`)),
      ...sharedPackageOptions(),
      now: () => new Date('2026-12-06T08:00:00Z'),
    }).run(), (error) => error.code === 'PUBLISH_FAILED');
    await assert.rejects(readFile(config.statePath, 'utf8'), { code: 'ENOENT' });
  });
}
