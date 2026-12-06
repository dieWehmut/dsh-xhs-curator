import { setTimeout as delay } from 'node:timers/promises';
import { ErrorCodes, XhsDigestError, wrapError } from './errors.mjs';
import { OneBotPublisher } from './publisher.mjs';

export const DELIVERY_MODULE_ENV = 'DSH_DIGEST_DELIVERY_MODULE';
export const DELIVERY_MODULE_NAME = 'dsh-digest-delivery';
const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

/** Keep text independent of the optional shared package and byte-compatible with the original publisher. */
export function createTextDelivery(options = {}) {
  const publisher = new OneBotPublisher(options);
  const request = publisher.request.bind(publisher);
  const maxAttempts = options.maxAttempts ?? 1;
  const retryDelayMs = options.retryDelayMs ?? 0;
  publisher.request = async (action, params, signal) => {
    for (let attempt = 0; ; attempt += 1) {
      signal?.throwIfAborted();
      try {
        return await request(action, params, signal);
      } catch (error) {
        signal?.throwIfAborted();
        const retryable = error.code === ErrorCodes.PUBLISH && !error.details
          && RETRYABLE_HTTP_STATUSES.has(error.status);
        if (!retryable || attempt >= maxAttempts - 1) throw error;
        if (retryDelayMs > 0) await delay(retryDelayMs * 2 ** attempt, undefined, { signal });
      }
    }
  };
  return publisher;
}

function deliveryModuleSpecifier(env) {
  const override = env[DELIVERY_MODULE_ENV]?.trim();
  if (!override) return DELIVERY_MODULE_NAME;
  let url;
  try {
    url = new URL(override);
  } catch (error) {
    throw new XhsDigestError(ErrorCodes.CONFIG, `${DELIVERY_MODULE_ENV} 必须是本地文件 URL`, { cause: error });
  }
  if (url.protocol !== 'file:') {
    throw new XhsDigestError(ErrorCodes.CONFIG, `${DELIVERY_MODULE_ENV} 必须是本地文件 URL`);
  }
  return url.href;
}

/** Resolve for each PDF run so development overrides never affect the text path. */
async function loadDeliveryModule(env) {
  const specifier = deliveryModuleSpecifier(env);
  let module;
  try {
    module = await import(specifier);
  } catch (error) {
    throw new XhsDigestError(ErrorCodes.PUBLISH,
      `PDF 推送需要共享包 ${DELIVERY_MODULE_NAME}；请安装它，或设置 ${DELIVERY_MODULE_ENV} 指向本地文件 URL`, { cause: error });
  }
  for (const name of ['formatDigestText', 'deliverDigest']) {
    if (typeof module[name] !== 'function') {
      throw new XhsDigestError(ErrorCodes.PUBLISH, `PDF 推送模块缺少导出 ${name}()`);
    }
  }
  if (typeof module.renderPdfBuffer !== 'function') {
    throw new XhsDigestError(ErrorCodes.PUBLISH, 'PDF 推送模块缺少导出 renderPdfBuffer()');
  }
  return module;
}

/** Map the adapter's note shape to the shared package's stable digest contract. */
export function createDigest(notes, date, generatedAt = new Date().toISOString()) {
  return {
    title: `小红书精选日报 ${date}`,
    source: '小红书',
    generatedAt,
    items: notes.map((note) => ({
      title: note.title || '无标题',
      source: note.source || note.author || '小红书',
      publishedAt: note.time || note.publishedAt || date,
      summary: note.desc || note.summary || '',
      url: note.url,
    })),
  };
}

async function publishPdf(notes, { onebot, date, signal, env = process.env }) {
  if (!notes.length) return { ok: true, skipped: true, batches: 0 };
  signal?.throwIfAborted();
  const shared = await loadDeliveryModule(env);
  const digest = createDigest(notes, date);
  let pdf;
  try {
    pdf = await shared.renderPdfBuffer(digest);
  } catch (error) {
    throw wrapError(error, ErrorCodes.PUBLISH, 'PDF 生成失败，未投递日报');
  }
  if (!Buffer.isBuffer(pdf)) {
    throw new XhsDigestError(ErrorCodes.PUBLISH, 'PDF 生成失败：renderPdfBuffer 必须返回 Buffer');
  }
  signal?.throwIfAborted();
  try {
    const transport = onebot.fetch
      ? ({ url }, init) => onebot.fetch(url, init)
      : undefined;
    await shared.deliverDigest(digest, {
      mode: 'pdf',
      endpoint: onebot.baseUrl,
      token: onebot.token || undefined,
      groupId: onebot.groupId || undefined,
      userId: onebot.userId || undefined,
      timeoutMs: onebot.timeoutMs,
      allowRemote: onebot.allowRemote,
      maxAttempts: onebot.maxAttempts ?? 3,
      retryDelayMs: onebot.retryDelayMs ?? 200,
      signal,
      transport,
      pdf,
      filename: `小红书精选日报-${date}.pdf`,
    });
  } catch (error) {
    signal?.throwIfAborted();
    throw wrapError(error, ErrorCodes.PUBLISH, 'PDF 投递失败，未标记日报成功');
  }
  return { ok: true, skipped: false, batches: 1, count: notes.length, mode: 'pdf' };
}

/** Throw on any delivery failure so runDigest cannot commit a false success. */
export async function publishDigest(notes, { mode = 'text', onebot, date, signal, env = process.env } = {}) {
  if (mode === 'text') {
    return createTextDelivery(onebot).publish(notes, { date, signal });
  }
  if (mode === 'pdf') return publishPdf(notes, { onebot, date, signal, env });
  throw new XhsDigestError(ErrorCodes.CONFIG, 'onebot.mode 仅支持 text 或 pdf');
}
