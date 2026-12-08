import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

import { Config, normalizeConfig } from '../../lib/config.mjs';
import {
  createDigest, DELIVERY_MODULE_ENV, downloadCover, MAX_IMAGE_BYTES, publishDigest, resolveCover,
} from '../../lib/delivery.mjs';
import { ErrorCodes } from '../../lib/errors.mjs';
import { runDigest } from '../../lib/index.mjs';
import { localServer, memoryFetch, reply } from '../helpers/http.mjs';
import { testPdf } from '../helpers/pdf.mjs';

// Other tests replace the module override; keep this one bound to its initial value.
const sharedModulePromise = process.env[DELIVERY_MODULE_ENV]
  ? import(process.env[DELIVERY_MODULE_ENV]) : null;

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
  assert.match(schema.validate({ onebot: { mode: 'html' } }).issues[0].message, /text、pdf 或 image/);
  assert.equal(schema.validate({ onebot: { mode: 'image' } }).value.onebot.mode, 'image');
  assert.equal(normalizeConfig({ onebot: { mode: 'image' } }).onebot.mode, 'image');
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

test('PDF maps author and leaves missing publication time for the shared unknown placeholder', () => {
  const digest = createDigest([note({ source: undefined, author: '笔记作者', time: '' })], '2026-12-06', '2026-12-06T01:02:03Z');
  assert.equal(digest.generatedAt, '2026-12-06T01:02:03Z');
  assert.equal(digest.items[0].source, '笔记作者');
  assert.equal(digest.items[0].publishedAt, undefined);
});

test('PDF preserves real publication times instead of deriving them from the digest date', () => {
  for (const [publishedAt, field] of [
    ['2026-12-04T10:20:30Z', 'time'],
    ['2025-01-02T03:04:05Z', 'publishedAt'],
  ]) {
    const digest = createDigest([note({ time: '   ', publishedAt: undefined, [field]: publishedAt })],
      '2026-12-06', '2026-12-06T01:02:03Z');
    assert.equal(digest.items[0].publishedAt, publishedAt);
    assert.notEqual(digest.items[0].publishedAt, '2026-12-06');
  }
});

test('PDF displays unknown for missing, empty and blank publication times',
  { skip: !sharedModulePromise }, async () => {
    const { formatDigestText } = await sharedModulePromise;
    const cases = [
      { label: 'missing', overrides: { time: undefined, publishedAt: undefined } },
      { label: 'empty', overrides: { time: '', publishedAt: undefined } },
      { label: 'whitespace', overrides: { time: '  \t\n  ', publishedAt: undefined } },
    ];
    for (const { label, overrides } of cases) {
      const digest = createDigest([note(overrides)], '2026-12-06', '2026-12-06T01:02:03Z');
      const text = formatDigestText(digest);
      assert.match(text, /发布时间：未知/, label);
      assert.doesNotMatch(text, /发布时间：2026-12-06/, label);
    }
  });

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);

function imageResponse(bytes = PNG_BYTES, headers = {}) {
  return new Response(bytes, { status: 200, headers: { 'content-type': 'image/png', ...headers } });
}

function textOkResponse() {
  return new Response(JSON.stringify({ retcode: 0, status: 'ok', data: { message_id: 1 } }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
}

const IMAGE_MOCK = `
  import { writeFileSync } from 'node:fs';
  export function formatDigestText(digest) { return digest.title + ' 文本'; }
  export function renderPdfBuffer() { throw new Error('unused'); }
  export async function deliverDigest(digest, options) {
    const observed = {
      mode: options.mode,
      imageBase64: options.image ? options.image.toString('base64') : null,
      imageFilename: options.imageFilename ?? null,
      imageText: options.imageText ?? null,
      imageTextMode: options.imageTextMode ?? null,
      maxImageBytes: options.maxImageBytes ?? null,
      endpoint: options.endpoint ?? null,
      groupId: options.groupId ?? null,
      userId: options.userId ?? null,
    };
    if (process.env.XHS_IMAGE_CAPTURE) writeFileSync(process.env.XHS_IMAGE_CAPTURE, JSON.stringify(observed));
    return {
      ok: true, mode: options.mode, action: 'send_group_msg', target: 'group',
      groupId: options.groupId, userId: options.userId, filename: options.imageFilename,
      retcode: 0, data: { message_id: 1 }, attempts: 1, confirmation: 'confirmed',
      textSent: Boolean(options.imageText),
    };
  }
`;

async function imageRun(t, { notes, onebot = {}, coverFetch, dependencies = {}, capture }) {
  const dir = await mkdtemp(join(tmpdir(), 'xhs-image-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  if (capture) {
    process.env.XHS_IMAGE_CAPTURE = capture;
    t.after(() => { delete process.env.XHS_IMAGE_CAPTURE; });
  }
  const statePath = join(dir, 'state.json');
  const config = normalizeConfig({ statePath, onebot: { mode: 'image', groupId: 7, ...onebot } });
  const result = await runDigest(config, {
    fetchNotes: async () => notes,
    selectNotes: async (items) => items,
    onebotFetch: coverFetch,
    coverLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    ...dependencies,
  });
  return { result, statePath, dir };
}

test('image mode delivers exactly one cover image through the shared package', async (t) => {
  await mockModule(t, IMAGE_MOCK);
  const dir = await mkdtemp(join(tmpdir(), 'xhs-image-capture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const capture = join(dir, 'observed.json');
  const downloads = [];
  const { result, statePath } = await imageRun(t, {
    notes: [
      note({ cover: { url_default: 'https://cdn.example.test/cover-1.png', url: 'https://cdn.example.test/ignored.png' } }),
      note({ note_id: 'note-2', cover: 'https://cdn.example.test/cover-2.png' }),
    ],
    onebot: { imageWithText: true, imageTextAttached: true },
    coverFetch: async (url) => { downloads.push(url); return imageResponse(); },
    capture,
  });
  assert.deepEqual(downloads, ['https://cdn.example.test/cover-1.png'], 'cover wins and only one image is fetched');
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'image');
  assert.equal(result.batches, 1);
  assert.equal(result.count, 2);
  const observed = JSON.parse(await readFile(capture, 'utf8'));
  assert.equal(observed.mode, 'image');
  assert.equal(observed.imageBase64, PNG_BYTES.toString('base64'));
  assert.match(observed.imageFilename, /^xhs-digest-cover-[A-Za-z0-9._-]+\.png$/);
  assert.ok(observed.imageFilename.length <= 100);
  assert.match(observed.imageText, /^小红书精选日报 /);
  assert.equal(observed.imageTextMode, 'attached');
  assert.equal(observed.maxImageBytes, MAX_IMAGE_BYTES);
  assert.equal(observed.groupId, '7');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  assert.deepEqual(state.sent, ['note-1', 'note-2']);
});

test('image mode sends the picture alone by default', async (t) => {
  await mockModule(t, IMAGE_MOCK);
  const dir = await mkdtemp(join(tmpdir(), 'xhs-image-capture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const capture = join(dir, 'observed.json');
  const { result } = await imageRun(t, {
    notes: [note({ cover: 'https://cdn.example.test/cover.png' })],
    coverFetch: async () => imageResponse(),
    capture,
  });
  assert.equal(result.mode, 'image');
  const observed = JSON.parse(await readFile(capture, 'utf8'));
  assert.equal(observed.imageText, null);
  assert.equal(observed.imageTextMode, 'separate');
});

test('image mode falls back to text when no cover exists', async (t) => {
  await mockModule(t, IMAGE_MOCK);
  const warnings = [];
  const requested = [];
  const { result, statePath } = await imageRun(t, {
    notes: [note()],
    coverFetch: async (url) => { requested.push(new URL(url).pathname); return textOkResponse(); },
    dependencies: { logger: { warn: (...args) => warnings.push(args.join(' ')) } },
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'text');
  assert.equal(result.batches, 1);
  assert.deepEqual(requested, ['/get_login_info', '/send_group_forward_msg']);
  assert.ok(warnings.some((line) => /退回 text/.test(line)), warnings.join('|'));
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  assert.deepEqual(state.sent, ['note-1']);
});

test('image mode falls back to text when the cover download fails', async (t) => {
  await mockModule(t, IMAGE_MOCK);
  const warnings = [];
  const requested = [];
  const { result, statePath } = await imageRun(t, {
    notes: [note({ cover: 'https://cdn.example.test/cover.png' })],
    coverFetch: async (url) => {
      if (url.startsWith('https://cdn.example.test/')) { requested.push(url); return new Response('nope', { status: 404 }); }
      requested.push(new URL(url).pathname);
      return textOkResponse();
    },
    dependencies: { logger: { warn: (...args) => warnings.push(args.join(' ')) } },
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'text');
  assert.deepEqual(requested, ['https://cdn.example.test/cover.png', '/get_login_info', '/send_group_forward_msg']);
  assert.ok(warnings.some((line) => /退回 text/.test(line)), warnings.join('|'));
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  assert.deepEqual(state.sent, ['note-1']);
});

test('image mode falls back to text for non-image and oversized responses', async (t) => {
  await mockModule(t, IMAGE_MOCK);
  for (const [label, response] of [
    ['html content type', new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } })],
    ['bad magic number', new Response(Buffer.from('not-an-image'), { status: 200, headers: { 'content-type': 'image/png' } })],
    ['declared oversize', new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(MAX_IMAGE_BYTES + 1) } })],
  ]) {
    await t.test(label, async (t) => {
      const warnings = [];
      const { result } = await imageRun(t, {
        notes: [note({ cover: 'https://cdn.example.test/cover.png' })],
        coverFetch: async (url) => (url.startsWith('https://cdn.example.test/') ? response : textOkResponse()),
        dependencies: { logger: { warn: (...args) => warnings.push(args.join(' ')) } },
      });
      assert.equal(result.mode, 'text', label);
      assert.ok(warnings.some((line) => /退回 text/.test(line)), warnings.join('|'));
    });
  }
});

test('image mode does not mark the digest as sent when the response is unconfirmed', async (t) => {
  for (const [label, payload] of [
    ['async acceptance', { ok: true, mode: 'image', confirmation: 'pending', data: { message_id: 1 } }],
    ['ok false', { ok: false, mode: 'image', confirmation: 'confirmed', data: null }],
    ['missing confirmation', { ok: true, mode: 'image', data: { message_id: 1 } }],
  ]) {
    await t.test(label, async (t) => {
      await mockModule(t, `
        export function formatDigestText() { return '文本'; }
        export function renderPdfBuffer() { throw new Error('unused'); }
        export async function deliverDigest() { return ${JSON.stringify(payload)}; }
      `);
      let calls = 0;
      const dir = await mkdtemp(join(tmpdir(), 'xhs-image-unconfirmed-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const statePath = join(dir, 'state.json');
      const config = normalizeConfig({ statePath, onebot: { mode: 'image', groupId: 7 } });
      await assert.rejects(runDigest(config, {
        fetchNotes: async () => [note({ cover: 'https://cdn.example.test/cover.png' })],
        selectNotes: async (items) => items,
        onebotFetch: async () => { calls += 1; return imageResponse(); },
        coverLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      }), { code: ErrorCodes.PUBLISH });
      assert.equal(calls, 1, label);
      await assert.rejects(readFile(statePath, 'utf8'), { code: 'ENOENT' });
    });
  }
});

test('image configuration defaults to false and requires booleans', () => {
  const defaults = normalizeConfig().onebot;
  assert.equal(defaults.imageWithText, false);
  assert.equal(defaults.imageTextAttached, false);
  const both = normalizeConfig({ onebot: { mode: 'image', imageWithText: true, imageTextAttached: true } }).onebot;
  assert.equal(both.mode, 'image');
  assert.equal(both.imageWithText, true);
  assert.equal(both.imageTextAttached, true);
  for (const onebot of [{ imageWithText: 1 }, { imageWithText: 'yes' }, { imageTextAttached: null }, { imageTextAttached: 0 }]) {
    assert.throws(() => normalizeConfig({ onebot }), { code: ErrorCodes.CONFIG });
  }
});

test('resolveCover prefers the cover field and only accepts http(s) URLs', () => {
  assert.equal(resolveCover(note({ cover: 'https://cdn.example.test/a.png' })), 'https://cdn.example.test/a.png');
  assert.equal(resolveCover(note({ cover: { url_default: 'https://cdn.example.test/b.png', url: 'https://cdn.example.test/c.png' } })), 'https://cdn.example.test/b.png');
  assert.equal(resolveCover(note({ coverUrl: 'http://127.0.0.1:9/d.png' })), null);
  assert.equal(resolveCover(note({ cover_url: 'https://cdn.example.test/e.png' })), 'https://cdn.example.test/e.png');
  assert.equal(resolveCover(note({ cover: 'ftp://cdn.example.test/f.png' })), null);
  assert.equal(resolveCover(note({ cover: 'javascript:alert(1)' })), null);
  assert.equal(resolveCover(note({ cover: '   ' })), null);
  assert.equal(resolveCover(note()), null);
  assert.equal(resolveCover(null), null);
  assert.equal(resolveCover(note({ cover: 42 })), null);
});

test('downloadCover enforces protocol, content type, magic number and size', async () => {
  const warnings = [];
  const logger = { warn: (...args) => warnings.push(args.join(' ')) };
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  assert.equal(await downloadCover('ftp://cdn.example.test/a.png', { logger }), null);
  assert.equal(await downloadCover('https://cdn.example.test/a.png', { fetch: async () => new Response('x', { status: 500 }), lookup, logger }), null);
  assert.equal(await downloadCover('https://cdn.example.test/a.png', { fetch: async () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }), lookup, logger }), null);
  assert.equal(await downloadCover('https://cdn.example.test/a.png', { fetch: async () => new Response(Buffer.from('nope'), { status: 200, headers: { 'content-type': 'image/png' } }), lookup, logger }), null);
  const oversize = Buffer.concat([PNG_BYTES, Buffer.alloc(MAX_IMAGE_BYTES)]);
  assert.equal(await downloadCover('https://cdn.example.test/a.png', { fetch: async () => new Response(oversize, { status: 200, headers: { 'content-type': 'image/png' } }), lookup, logger }), null);
  assert.equal(await downloadCover('https://cdn.example.test/a.png', { fetch: async () => { throw new Error('network down'); }, lookup, logger }), null);
  const ok = await downloadCover('https://cdn.example.test/a.png', { fetch: async () => imageResponse(), lookup, logger });
  assert.ok(Buffer.isBuffer(ok.image));
  assert.deepEqual(ok.image, PNG_BYTES);
  assert.equal(ok.ext, 'png');
  const jpeg = await downloadCover('https://cdn.example.test/a.jpg', { fetch: async () => new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), { status: 200, headers: { 'content-type': 'image/jpeg' } }), lookup, logger });
  assert.equal(jpeg.ext, 'jpg');
  assert.equal(warnings.length, 6, warnings.join('|'));
});
