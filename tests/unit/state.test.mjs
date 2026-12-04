import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { ErrorCodes, XhsDigestError } from '../../lib/errors.mjs';
import { DigestStateStore, digestDate } from '../../lib/state.mjs';

import { temporaryDirectory } from '../helpers/temp.mjs';

async function putState(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

function assertStateError(message) {
  return (error) => {
    assert.ok(error instanceof XhsDigestError);
    assert.equal(error.code, ErrorCodes.STATE);
    if (message) assert.match(error.message, message);
    return true;
  };
}

test('digestDate uses the UTC calendar day', () => {
  assert.equal(digestDate(new Date('2026-12-05T23:59:59.999Z')), '2026-12-05');
  assert.equal(digestDate(new Date('2026-12-05T23:59:59.999-08:00')), '2026-12-06');
  assert.match(digestDate(), /^\d{4}-\d{2}-\d{2}$/);
});

test('constructor requires a state path', () => {
  for (const path of ['', null, undefined, 0]) {
    assert.throws(() => new DigestStateStore(path), { name: 'TypeError', message: 'statePath 不能为空' });
  }
});

test('load returns an independent empty state when the file does not exist', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'nested', 'state.json');
  const store = new DigestStateStore(path, { now: () => new Date('2026-12-05T08:00:00.000Z') });
  const expected = { date: '2026-12-05', sent: [], lastSentAt: null };
  assert.deepEqual(await store.load(), expected);
  assert.deepEqual(await store.load('2027-01-02'), { date: '2027-01-02', sent: [], lastSentAt: null });
  const first = await store.load();
  first.sent.push('local-only');
  assert.deepEqual(await store.load(), expected);
  await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('load sanitizes sent IDs, timestamps, and unknown properties', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'state.json');
  await putState(path, {
    date: '2026-12-05',
    sent: ['a', 'a', '', 'b', 123, null, false, 'c'],
    lastSentAt: '2026-12-05T09:00:00.000Z',
    privateNote: 'must not survive normalization',
  });
  const store = new DigestStateStore(path);
  assert.deepEqual(await store.load('2026-12-05'), {
    date: '2026-12-05',
    sent: ['a', 'b', 'c'],
    lastSentAt: '2026-12-05T09:00:00.000Z',
  });

  await putState(path, { date: '2026-12-05', sent: 'not-an-array', lastSentAt: 123 });
  assert.deepEqual(await store.load('2026-12-05'), { date: '2026-12-05', sent: [], lastSentAt: null });
});

test('load resets non-object shapes and state belonging to another day', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'state.json');
  const store = new DigestStateStore(path);
  const invalidValues = [
    null,
    [],
    '"state"',
    42,
    {},
    { date: '2026-12-04', sent: ['old'], lastSentAt: 'yesterday' },
  ];
  for (const value of invalidValues) {
    await putState(path, value);
    assert.deepEqual(await store.load('2026-12-05'), { date: '2026-12-05', sent: [], lastSentAt: null });
  }
});

test('load wraps malformed JSON as a state error without exposing file contents', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'state.json');
  await putState(path, '{"sent":["private-note-id"]');
  const store = new DigestStateStore(path);
  await assert.rejects(store.load('2026-12-05'), (error) => {
    assert.ok(error instanceof XhsDigestError);
    assert.equal(error.code, ErrorCodes.STATE);
    assert.equal(error.message, '读取日报状态失败');
    assert.ok(error.cause instanceof SyntaxError);
    assert.doesNotMatch(error.message, /private-note-id/);
    assert.equal(Object.hasOwn(error.toJSON(), 'cause'), false);
    return true;
  });
});

test('filterFresh removes previously sent notes, duplicates, and missing IDs', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'state.json');
  await putState(path, { date: '2026-12-05', sent: ['already-sent'], lastSentAt: null });
  const store = new DigestStateStore(path);
  const notes = [
    { note_id: 'already-sent', title: 'old' },
    { note_id: 'fresh-a', title: 'new' },
    { note_id: 'fresh-a', title: 'duplicate' },
    null,
    {},
    { note_id: '', title: 'empty ID' },
    { note_id: 'fresh-b', title: 'also new' },
  ];
  const snapshot = structuredClone(notes);
  const fresh = await store.filterFresh(notes, '2026-12-05');
  assert.deepEqual(fresh.map((note) => note.note_id), ['fresh-a', 'fresh-b']);
  assert.strictEqual(fresh[0], notes[1]);
  assert.strictEqual(fresh[1], notes[6]);
  assert.deepEqual(notes, snapshot);
});

test('markSent creates parent directories and atomically writes restrictive JSON', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'deeply', 'nested', 'state.json');
  const now = () => new Date('2026-12-05T01:02:03.000Z');
  const store = new DigestStateStore(path, { now });
  const state = await store.markSent([
    { note_id: 'n1' },
    { note_id: 'n2' },
    { note_id: 'n1' },
    {},
    { note_id: '' },
  ]);

  assert.deepEqual(state, {
    date: '2026-12-05',
    sent: ['n1', 'n2'],
    lastSentAt: '2026-12-05T01:02:03.000Z',
  });
  const text = await readFile(path, 'utf8');
  assert.ok(text.endsWith('\n'));
  assert.deepEqual(JSON.parse(text), state);
  assert.equal(text, `${JSON.stringify(state, null, 2)}\n`);
  assert.deepEqual(await readdir(dirname(path)), ['state.json']);
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('markSent merges existing IDs and serializes concurrent updates without loss', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'state.json');
  const date = '2026-12-05';
  await putState(path, { date, sent: ['existing', 'duplicate'], lastSentAt: 'earlier' });
  const store = new DigestStateStore(path);
  await store.markSent([{ note_id: 'duplicate' }, { note_id: 'before' }], date, '2026-12-05T01:00:00.000Z');

  const [first, second] = await Promise.all([
    store.markSent([{ note_id: 'a' }, { note_id: 'shared' }], date, '2026-12-05T02:00:00.000Z'),
    store.markSent([{ note_id: 'b' }, { note_id: 'shared' }], date, '2026-12-05T03:00:00.000Z'),
  ]);
  assert.deepEqual(first.sent, ['existing', 'duplicate', 'before', 'a', 'shared']);
  assert.deepEqual(second.sent, ['existing', 'duplicate', 'before', 'a', 'shared', 'b']);
  assert.equal(second.lastSentAt, '2026-12-05T03:00:00.000Z');
  assert.deepEqual(await store.load(date), second);
  assert.deepEqual(await readdir(directory), ['state.json']);
});

test('a new UTC day starts with a fresh de-duplication set', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'state.json');
  await putState(path, { date: '2026-12-04', sent: ['yesterday'], lastSentAt: '2026-12-04T23:00:00.000Z' });
  const store = new DigestStateStore(path, { now: () => new Date('2026-12-05T00:00:00.000Z') });
  const result = await store.markSent([{ note_id: 'today' }]);
  assert.deepEqual(result, {
    date: '2026-12-05',
    sent: ['today'],
    lastSentAt: '2026-12-05T00:00:00.000Z',
  });
});

test('a rejected operation does not poison a later retry', async (t) => {
  const directory = await temporaryDirectory(t);
  const blocker = join(directory, 'not-a-directory');
  const path = join(blocker, 'state.json');
  await writeFile(blocker, 'blocks parent directory creation', 'utf8');
  const store = new DigestStateStore(path);

  await assert.rejects(
    store.markSent([{ note_id: 'first' }], '2026-12-05', '2026-12-05T01:00:00.000Z'),
    assertStateError(/读取日报状态失败/),
  );
  await unlink(blocker);
  const retried = await store.markSent([{ note_id: 'second' }], '2026-12-05', '2026-12-05T02:00:00.000Z');
  assert.deepEqual(retried.sent, ['second']);
  assert.deepEqual(await store.load('2026-12-05'), retried);
});
