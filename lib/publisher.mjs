import { ErrorCodes, XhsDigestError } from './errors.mjs';
import { renderItem } from './selector.mjs';

export function buildForwardNodes(notes, { senderName = '小红书日报', senderId = '10000', date = new Date().toISOString().slice(0, 10) } = {}) {
  const lines = [`📕 小红书精选日报 ${date}`, `本期 ${notes.length} 条`, '', '—— 以下是本期精选 ——'];
  return [
    { type: 'node', data: { name: senderName, uin: String(senderId), content: [{ type: 'text', data: { text: lines.join('\n') || '' } }] } },
    ...notes.map((note, index) => ({
      type: 'node',
      data: { name: senderName, uin: String(senderId), content: [{ type: 'text', data: { text: renderItem(note, index) || '' } }] },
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
      // Same strict envelope contract as dsh-digest-delivery/src/delivery.js: only a
      // synchronous success with a non-null result counts as delivered, so callers
      // can never commit a false success.
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new XhsDigestError(ErrorCodes.PUBLISH, `OneBot ${action} 响应不是 JSON 对象`, { details: { reason: 'INVALID_ONEBOT_RESPONSE' } });
      }
      if (!Object.hasOwn(payload, 'retcode') || !Number.isSafeInteger(payload.retcode)) {
        throw new XhsDigestError(ErrorCodes.PUBLISH, `OneBot ${action} 响应缺少整数 retcode`, { details: { reason: 'INVALID_RETCODE' } });
      }
      // retcode 0 is the OneBot success convention; a present status must be "ok" or "async".
      if (payload.retcode !== 0 || (Object.hasOwn(payload, 'status') && !['ok', 'async'].includes(payload.status))) {
        throw new XhsDigestError(ErrorCodes.PUBLISH, `OneBot ${action} 返回失败`, { details: { retcode: payload.retcode } });
      }
      // An accepted-but-unconfirmed request is not a delivery; never treat it as sent.
      if (payload.status === 'async') {
        throw new XhsDigestError(ErrorCodes.PUBLISH, `OneBot ${action} 已被异步受理，投递未确认`, { details: { reason: 'ONEBOT_ASYNC_PENDING', retcode: 0, status: 'async' } });
      }
      if (!Object.hasOwn(payload, 'data') || payload.data === null || payload.data === undefined) {
        throw new XhsDigestError(ErrorCodes.PUBLISH, `OneBot ${action} 成功但缺少结果 data`, { details: { reason: 'INVALID_ONEBOT_DATA', retcode: 0 } });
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
