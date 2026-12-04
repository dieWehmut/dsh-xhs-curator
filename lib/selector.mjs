import { ErrorCodes, XhsDigestError } from './errors.mjs';

export function renderItem(note, index = 0) {
  return [
    `${index + 1}. ${String(note.title || '无标题').trim()}`,
    `作者：${note.author || '未知'} ｜ ❤️ ${Number(note.likes) || 0}`,
    `链接：${note.url || '无'}`,
    String(note.desc || '').slice(0, 240),
  ].join('\n');
}

/** The original deterministic fallback: no model output can reorder or truncate it. */
export function pickN(items, count) {
  return items.slice(0, count);
}

function idsFromText(text, allowed, count) {
  const json = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/)?.[1] || text;
  let value;
  try {
    value = JSON.parse(json);
  } catch {
    // Tolerate a short prose reply only when its IDs are explicit JSON strings.
    value = [...json.matchAll(/["']([A-Za-z0-9_-]+)["']/g)].map((match) => match[1]);
  }
  const candidates = Array.isArray(value) ? value : value?.ids || value?.selected || value?.selected_ids || value?.note_ids;
  if (!Array.isArray(candidates)) return [];
  return [...new Set(candidates.map(String))].filter((id) => allowed.has(id)).slice(0, count);
}

/**
 * Select only IDs already present in fetched notes. On any network/model/schema
 * failure, return the deterministic fallback; selection never blocks delivery.
 */
export async function selectNotes(items, options = {}) {
  options.signal?.throwIfAborted();
  const count = options.count ?? 5;
  const fresh = items.slice(0, count * 3);
  const fallback = () => pickN(fresh, count);
  const llm = options.llm || {};
  if (!fresh.length || !llm.key || !llm.url) return fallback();
  const byId = new Map(fresh.map((note) => [String(note.note_id), note]));
  const body = {
    model: llm.model || 'deepseek-v4-flash',
    messages: [
      {
        role: 'system',
        content: llm.prompt || '从候选小红书笔记中精选最有信息价值的内容。避免重复主题、标题党和低质营销。只返回 {"ids":["笔记ID"]}，不要解释，ID 必须来自候选。',
      },
      {
        role: 'user',
        content: `选择 ${Math.min(count, fresh.length)} 条：\n${fresh.map((note) => JSON.stringify({ note_id: note.note_id, title: note.title, desc: note.desc, likes: note.likes, keyword: note.keyword })).join('\n')}`,
      },
    ],
    temperature: 0.2,
    max_tokens: 300,
    stream: false,
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('LLM 请求超时')), llm.timeoutMs ?? 60000);
  try {
    const request = options.fetch === undefined ? globalThis.fetch : options.fetch;
    if (typeof request !== 'function') return fallback();
    const response = await request(llm.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${llm.key}` },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal,
    });
    if (!response.ok) throw new XhsDigestError(ErrorCodes.SELECTION, `LLM HTTP ${response.status}`, { status: response.status });
    const payload = await response.json();
    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new XhsDigestError(ErrorCodes.SELECTION, 'LLM 响应缺少文本');
    const ids = idsFromText(content, byId, count);
    const selected = ids.map((id) => byId.get(id));
    // A partial model answer cannot displace unseen notes or cause data loss.
    return [...selected, ...fresh.filter((note) => !ids.includes(String(note.note_id)))].slice(0, count);
  } catch {
    options.signal?.throwIfAborted();
    options.logger?.warn?.('LLM 精选失败，使用顺序降级');
    return fallback();
  } finally {
    clearTimeout(timer);
  }
}
