import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

import { Config, normalizeConfig } from '../../lib/config.mjs';
import { createDigest, DELIVERY_MODULE_ENV, publishDigest } from '../../lib/delivery.mjs';
import { ErrorCodes } from '../../lib/errors.mjs';
import { runDigest } from '../../lib/index.mjs';
import { localServer, memoryFetch, reply } from '../helpers/http.mjs';
import { testPdf } from '../helpers/pdf.mjs';

function note(overrides = {}) {
  return {
    note_id: 'note-1', title: 'AI 编程', desc: '摘要', url: 'https://example.test/1',
    time: '2026-12-05T08:00:00Z', ...overrides,
  };
}

async function mockModule(t, implementation) {
  const dir = await mkdtemp(join(tmpdir(), 'xhs-delivery-'));
  const file = join(dir, 'mock.mjs');
  await writeFile(file, implementation, 'utf8');
  t.after(async () => {
    delete process.env[DELIVERY_MODULE_ENV];
    await rm(dir, { recursive: true, force: true });
  });
  process.env[DELIVERY_MODULE_ENV] = pathToFileURL(file).href;
}

test('text mode preserves the original forward-message behavior', async (t) => {
  const bodies = [];
  const { baseUrl, fetch } = await localServer(t, async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    bodies.push({ url: request.url, body: JSON.parse(body) });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ retcode: 0, status: 'ok', data: {} }));
  });
  const result = await publishDigest([note()], {
    mode: 'text', date: '2026-12-05',
    onebot: { baseUrl, groupId: 42, senderName: '日报', senderId: 1, fetch },
  });
  assert.deepEqual(result, { ok: true, skipped: false, batches: 1, count: 1 });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].url, '/get_login_info');
  assert.equal(bodies[1].url, '/send_group_forward_msg');
  assert.equal(bodies[1].body.group_id, '42');
  assert.equal(bodies[1].body.messages.length, 2);
  assert.equal(bodies[1].body.messages[0].data.content[0].data.text,
    '📕 小红书精选日报 2026-12-05\n本期 1 条\n\n—— 以下是本期精选 ——');
  assert.equal(bodies[1].body.messages[1].data.content[0].data.text,
    '1. AI 编程\n作者：未知 ｜ ❤️ 0\n链接：https://example.test/1\n摘要');
});

test('PDF mode renders a valid PDF Buffer and uploads it via shared delivery', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'xhs-digest-pdf-'));
  const capture = join(dir, 'request.json');
  const { baseUrl, fetch } = await localServer(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    await writeFile(capture, JSON.stringify({ url: request.url, body: Buffer.concat(chunks).toString('base64') }));
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ retcode: 0, data: {} }));
  });
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', fetch);
  const pdfHelperUrl = new URL('../helpers/pdf.mjs', import.meta.url).href;
  await mockModule(t, `
    export function formatDigestText(digest) { return digest.title; }
    import assert from 'node:assert/strict';
    import { testPdf } from "${pdfHelperUrl}";
    export function renderPdfBuffer(digest) { assert.equal(digest.title, '小红书精选日报 2026-12-05'); return testPdf(); }
    export async function deliverDigest(digest, options) {
      const pdf = options.pdf;
      assert.equal(pdf.subarray(0, 8).toString(), '%PDF-1.4');
      assert.equal(pdf.subarray(-6).toString(), '%%EOF' + String.fromCharCode(10));
      const response = await fetch(options.endpoint + '/send_group_msg', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ group_id: options.groupId, message: [{ type: 'file', data: { file: 'data:application/pdf;base64,' + options.pdf.toString('base64'), name: digest.title + '.pdf' } }] }),
      });
      const result = await response.json();
      if (!response.ok || result.retcode !== 0) throw new Error('mock upload rejected');
      return { ok: true };
    }
  `);
  const result = await publishDigest([note()], {
    mode: 'pdf', date: '2026-12-05',
    onebot: { baseUrl, groupId: 42, timeoutMs: 1000 },
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'pdf');
  const sent = JSON.parse(await readFile(capture, 'utf8'));
  assert.equal(sent.url, '/send_group_msg');
  const body = JSON.parse(Buffer.from(sent.body, 'base64').toString());
  assert.equal(body.group_id, 42);
  const uploadedPdf = Buffer.from(body.message[0].data.file.replace('data:application/pdf;base64,', ''), 'base64');
  assert.deepEqual(uploadedPdf, testPdf());
  const trailer = uploadedPdf.toString('latin1').match(/startxref\n(\d+)\n%%EOF\n$/);
  assert.ok(trailer);
  assert.match(uploadedPdf.subarray(Number(trailer[1])).toString('latin1'), /^xref\n0 6\n/);
});

test('missing shared module fails PDF explicitly and leaves text usable', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'xhs-missing-'));
  t.after(async () => { delete process.env[DELIVERY_MODULE_ENV]; await rm(dir, { recursive: true, force: true }); });
  process.env[DELIVERY_MODULE_ENV] = pathToFileURL(join(dir, 'absent.mjs')).href;
  await assert.rejects(publishDigest([note()], {
    mode: 'pdf', date: '2026-12-05', onebot: { baseUrl: 'http://127.0.0.1:1', groupId: 1 },
  }), { code: ErrorCodes.PUBLISH, message: /dsh-digest-delivery/ });

  const bodies = [];
  const { baseUrl, fetch } = await localServer(t, async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (request.url === '/send_group_forward_msg') bodies.push(JSON.parse(body));
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ retcode: 0, status: 'ok', data: {} }));
  });
  const result = await publishDigest([note()], {
    mode: 'text', date: '2026-12-05', onebot: { baseUrl, groupId: 42, fetch },
  });
  assert.equal(result.ok, true);
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].messages[0].data.content[0].data.text,
    '📕 小红书精选日报 2026-12-05\n本期 1 条\n\n—— 以下是本期精选 ——');
});

test('PDF generation and upload failures reject without committing state', async (t) => {
  for (const [label, body] of [
    ['generation', `
      export function formatDigestText(digest) { return digest.title; }
      export function renderPdfBuffer() { throw new Error('synthetic render failed'); }
      export function deliverDigest() { throw new Error('must not upload'); }
    `],
    ['upload', `
      export function formatDigestText(digest) { return digest.title; }
      export function renderPdfBuffer() { return Buffer.from('%PDF-1.4 mock'); }
      export async function deliverDigest() { throw new Error('synthetic upload failed'); }
    `],
  ]) {
    await t.test(label, async (t) => {
      await mockModule(t, body);
      const dir = await mkdtemp(join(tmpdir(), 'xhs-state-'));
      const statePath = join(dir, 'state.json');
      t.after(() => rm(dir, { recursive: true, force: true }));
      const config = normalizeConfig({ statePath, onebot: { mode: 'pdf', groupId: 1 } });
      await assert.rejects(runDigest(config, {
        fetchNotes: async () => [note()],
        selectNotes: async (notes) => notes,
        now: () => new Date('2026-12-05T12:00:00Z'),
      }), { code: ErrorCodes.PUBLISH });
      await assert.rejects(readFile(statePath, 'utf8'), { code: 'ENOENT' });
    });
  }
});

test('text delivery never commits state for an unconfirmed OneBot response', async (t) => {
  for (const [label, envelope] of [
    ['async acceptance', { retcode: 0, status: 'async', data: { message_id: 1 } }],
    ['null data', { retcode: 0, status: 'ok', data: null }],
    ['missing data', { retcode: 0, status: 'ok' }],
    ['non-integer retcode', { retcode: '0', status: 'ok', data: { message_id: 1 } }],
  ]) {
    await t.test(label, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), 'xhs-strict-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const statePath = join(dir, 'state.json');
      const config = normalizeConfig({ statePath, onebot: { groupId: 1 } });
      let sendCalls = 0;
      await assert.rejects(runDigest(config, {
        fetchNotes: async () => [note()],
        selectNotes: async (notes) => notes,
        now: () => new Date('2026-12-05T12:00:00Z'),
        onebotFetch: async () => {
          sendCalls += 1;
          return new Response(JSON.stringify(envelope), { status: 200, headers: { 'content-type': 'application/json' } });
        },
      }), { code: ErrorCodes.PUBLISH });
      assert.equal(sendCalls, 1, label);
      await assert.rejects(readFile(statePath, 'utf8'), { code: 'ENOENT' });
    });
  }
});

test('config defaults to text, validates mode and digest maps required PDF fields', () => {
  assert.equal(normalizeConfig().onebot.mode, 'text');
  const schema = Config['~standard'];
  assert.equal(schema.validate({}).value.onebot.mode, 'text');
  assert.equal(schema.validate({ onebot: { mode: 'pdf' } }).value.onebot.mode, 'pdf');
  assert.match(schema.validate({ onebot: { mode: 'html' } }).issues[0].message, /text 或 pdf/);
  assert.equal(normalizeConfig({ onebot: { mode: 'pdf' } }).onebot.mode, 'pdf');
  assert.throws(() => normalizeConfig({ onebot: { mode: 'html' } }), { code: ErrorCodes.CONFIG });
  const digest = createDigest([note({ source: 'AI 创作者' })], '2026-12-05');
  assert.equal(digest.title, '小红书精选日报 2026-12-05');
  assert.equal(digest.source, '小红书');
  assert.ok(!Number.isNaN(Date.parse(digest.generatedAt)));
  assert.deepEqual(digest.items[0], {
    title: 'AI 编程', source: 'AI 创作者', publishedAt: '2026-12-05T08:00:00Z',
    summary: '摘要', url: 'https://example.test/1',
  });
});

test('text retries temporary HTTP failures but not protocol errors or timeouts', async (t) => {
  await t.test('retries temporary status', async () => {
  let status = 503;
  let calls = 0;
  const fetch = memoryFetch((_request, response) => {
    calls += 1;
    reply(response, status, status === 200 ? { retcode: 0, status: 'ok', data: {} } : { error: 'temporary' });
  });
  const baseUrl = 'http://127.0.0.1:3000';
  const onebot = { baseUrl, groupId: 42, fetch, maxAttempts: 3, retryDelayMs: 0 };
  await assert.rejects(publishDigest([note()], { onebot }), { code: ErrorCodes.PUBLISH, status: 503 });
  assert.equal(calls, 3);
  calls = 0;
  status = 200;
  const result = await publishDigest([note()], { onebot });
  assert.equal(result.ok, true);
  assert.equal(calls, 2, 'health check then forward delivery');
  });
  await t.test('does not retry protocol errors or timeouts', async () => {
    for (const [kind, fetch, options] of [
      ['protocol', async () => new Response(JSON.stringify({ retcode: 100, status: 'failed' })), { timeoutMs: 1000 }],
      ['timeout', (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }), { timeoutMs: 5 }],
    ]) {
      let calls = 0;
      const countedFetch = async (...args) => { calls += 1; return fetch(...args); };
      await assert.rejects(publishDigest([note()], {
        onebot: { groupId: 42, fetch: countedFetch, maxAttempts: 3, retryDelayMs: 0, ...options },
      }), { code: ErrorCodes.PUBLISH });
      assert.equal(calls, 1, kind);
    }
  });
});

test('retry cancellation and configuration are bounded', async () => {
  const controller = new AbortController();
  let calls = 0;
  const pending = publishDigest([note()], {
    signal: controller.signal,
    onebot: {
      groupId: 42, maxAttempts: 3, retryDelayMs: 500,
      fetch: async () => { calls += 1; return new Response('{}', { status: 503 }); },
    },
  });
  setImmediate(() => controller.abort(new Error('stop test')));
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(calls, 1);
  const config = normalizeConfig();
  assert.equal(config.onebot.maxAttempts, 3);
  assert.equal(config.onebot.retryDelayMs, 200);
  assert.equal(config.onebot.allowRemote, false);
  const overridden = Config['~standard'].validate({ onebot: { mode: 'pdf', allowRemote: true, maxAttempts: 1, retryDelayMs: 0 } });
  assert.equal(overridden.issues, undefined);
  assert.equal(overridden.value.onebot.allowRemote, true);
  for (const onebot of [{ maxAttempts: 0 }, { maxAttempts: 1.5 }, { maxAttempts: 11 }, { retryDelayMs: -1 }, { retryDelayMs: null }, { allowRemote: 1 }]) {
    assert.throws(() => normalizeConfig({ onebot }), { code: ErrorCodes.CONFIG });
  }
});

test('PDF maps author and derives missing publication time from the digest date', () => {
  const digest = createDigest([note({ source: undefined, author: '笔记作者', time: '' })], '2026-12-06', '2026-12-06T01:02:03Z');
  assert.equal(digest.generatedAt, '2026-12-06T01:02:03Z');
  assert.equal(digest.items[0].source, '笔记作者');
  assert.equal(digest.items[0].publishedAt, '2026-12-06');
});
