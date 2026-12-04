import { ErrorCodes, XhsDigestError } from './errors.mjs';
import { renderItem } from './selector.mjs';

export function buildForwardNodes(notes, { senderName = '小红书日报', senderId = '10000', date = new Date().toISOString().slice(0, 10) } = {}) {
  const lines = [`📕 小红书精选日报 ${date}`, `本期 ${notes.length} 条`, '', '—— 以下是本期精选 ——'];
  return [
    { type: 'node', data: { name: senderName, uin: String(senderId), content: [{ type: 'text', data: { text: lines.join('\n') } }] } },
    ...notes.map((note, index) => ({
      type: 'node',
      data: { name: senderName, uin: String(senderId), content: [{ type: 'text', data: { text: renderItem(note, index) } }] },
    })),
  ];
}

export function splitByLimit(nodes, limit = 90) {
  if (!Number.isInteger(limit) || limit < 1) throw new TypeError('limit 必须是正整数');
  const batches = [];
  for (let index = 0; index < nodes.length; index += limit) batches.push(nodes.slice(index, index + limit));
  return batches;
}

/** Small OneBot v11 HTTP client. No SDK dependency or implicit external request. */
export class OneBotPublisher {
  constructor(options = {}) {
    this.baseUrl = String(options.baseUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    this.token = options.token || '';
    this.groupId = String(options.groupId || '');
    this.userId = String(options.userId || '');
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.senderName = options.senderName || '小红书日报';
    this.senderId = String(options.senderId || '10000');
    this.maxNodes = options.maxNodes || 90;
    this.fetch = options.fetch === undefined ? globalThis.fetch : options.fetch;
    if (typeof this.fetch !== 'function') throw new XhsDigestError(ErrorCodes.CONFIG, '当前 Node.js 没有 fetch');
    if (Number(Boolean(this.groupId)) + Number(Boolean(this.userId)) !== 1) {
      throw new XhsDigestError(ErrorCodes.CONFIG, '推送需要且只能有一个 groupId 或 userId');
    }
  }

  async request(action, body = {}, signal) {
    signal?.throwIfAborted();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`OneBot ${action} 超时`)), this.timeoutMs);
    try {
      const response = await this.fetch(`${this.baseUrl}/${action}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
      });
      if (!response.ok) throw new XhsDigestError(ErrorCodes.PUBLISH, `OneBot HTTP ${response.status}`, { status: response.status });
      const payload = await response.json();
      // retcode 0 is the OneBot success convention; status can be "ok" or "async".
      if (payload?.retcode !== 0 || !['ok', 'async'].includes(payload.status)) {
        throw new XhsDigestError(ErrorCodes.PUBLISH, `OneBot ${action} 返回失败`, { details: Number.isSafeInteger(payload?.retcode) ? { retcode: payload.retcode } : undefined });
      }
      return payload.data;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof XhsDigestError) throw error;
      throw new XhsDigestError(ErrorCodes.PUBLISH, `OneBot ${action} 请求失败`, { cause: error });
    } finally {
      clearTimeout(timer);
    }
  }

  async publish(notes, { date, signal } = {}) {
    if (!notes.length) return { ok: true, skipped: true, batches: 0 };
    await this.request('get_login_info', {}, signal);
    const nodes = buildForwardNodes(notes, { senderName: this.senderName, senderId: this.senderId, date });
    const batches = splitByLimit(nodes, this.maxNodes);
    const method = this.groupId ? 'send_group_forward_msg' : 'send_private_forward_msg';
    for (const batch of batches) {
      const target = this.groupId ? { group_id: this.groupId } : { user_id: this.userId };
      try {
        await this.request(method, { ...target, messages: batch }, signal);
      } catch (error) {
        // Compatibility with older NapCat/go-cqhttp builds exposing the alias.
        if (error.status === 404) {
          await this.request('send_forward_msg', { ...target, message_type: this.groupId ? 'group' : 'private', messages: batch }, signal);
        } else throw error;
      }
    }
    return { ok: true, skipped: false, batches: batches.length, count: notes.length };
  }
}
