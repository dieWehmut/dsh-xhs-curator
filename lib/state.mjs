import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ErrorCodes, wrapError } from './errors.mjs';

export function digestDate(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function cleanState(value, date) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.date !== date) {
    return { date, sent: [], lastSentAt: null };
  }
  return {
    date,
    sent: [...new Set(Array.isArray(value.sent) ? value.sent.filter((id) => typeof id === 'string' && id) : [])],
    lastSentAt: typeof value.lastSentAt === 'string' ? value.lastSentAt : null,
  };
}

/** Daily de-duplication with atomic replacement. Updates are serialized in-process. */
export class DigestStateStore {
  constructor(path, { now = () => new Date() } = {}) {
    if (!path) throw new TypeError('statePath 不能为空');
    this.path = path;
    this.now = now;
    this.pending = Promise.resolve();
  }

  async load(date = digestDate(this.now())) {
    try {
      // JSON primitives are valid files but invalid state shapes; reset those
      // without hiding genuinely malformed JSON that should fail closed.
      const parsed = JSON.parse(await readFile(this.path, 'utf8'));
      return cleanState(parsed, date);
    } catch (error) {
      if (error?.code === 'ENOENT') return cleanState(null, date);
      throw wrapError(error, ErrorCodes.STATE, '读取日报状态失败');
    }
  }

  async filterFresh(notes, date) {
    const state = await this.load(date);
    const sent = new Set(state.sent);
    const batch = new Set();
    return notes.filter((note) => {
      if (!note?.note_id || sent.has(note.note_id) || batch.has(note.note_id)) return false;
      batch.add(note.note_id);
      return true;
    });
  }

  /** Call only after OneBot confirms every forward message. */
  async markSent(notes, date = digestDate(this.now()), sentAt = this.now().toISOString()) {
    return this.#enqueue(async () => {
      const state = await this.load(date);
      state.sent = [...new Set([...state.sent, ...notes.map((note) => note.note_id).filter(Boolean)])];
      state.lastSentAt = sentAt;
      const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
        await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await rename(temporary, this.path);
      } catch (error) {
        await unlink(temporary).catch(() => {});
        throw wrapError(error, ErrorCodes.STATE, '写入日报状态失败');
      }
      return state;
    });
  }

  #enqueue(operation) {
    const result = this.pending.then(operation, operation);
    // A rejected write must not poison later retries.
    this.pending = result.catch(() => {});
    return result;
  }
}
