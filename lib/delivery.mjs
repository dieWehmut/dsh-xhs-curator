import { setTimeout as delay } from 'node:timers/promises';
import { ErrorCodes, XhsDigestError, wrapError } from './errors.mjs';
import { OneBotPublisher } from './publisher.mjs';

export const DELIVERY_MODULE_ENV = 'DSH_DIGEST_DELIVERY_MODULE';
export const DELIVERY_MODULE_NAME = 'dsh-digest-delivery';
const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

/** Hard cap for a downloaded cover image; the shared package enforces the same default. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const IMAGE_SIGNATURES = [
  { ext: 'png', test: (b) => b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { ext: 'jpg', test: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: 'gif', test: (b) => b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 },
  {
    ext: 'webp',
    test: (b) => b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
      && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50,
  },
];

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

function httpUrl(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:' ? trimmed : null;
  } catch {
    return null;
  }
}

function detectImageSignature(bytes) {
  return IMAGE_SIGNATURES.find((signature) => signature.test(bytes)) || null;
}

/**
 * Pick the single cover image URL for a note. Cover fields win, only one image is used,
 * and anything that is not an http(s) URL yields null so the caller falls back to text.
 */
export function resolveCover(item) {
  if (!item || typeof item !== 'object') return null;
  const candidates = [];
  for (const key of ['cover', 'coverUrl', 'cover_url']) {
    const value = item[key];
    if (typeof value === 'string') {
      candidates.push(value);
    } else if (value && typeof value === 'object') {
      for (const field of ['url_default', 'urlDefault', 'url', 'url_pre']) {
        if (typeof value[field] === 'string') candidates.push(value[field]);
      }
    }
  }
  for (const candidate of candidates) {
    const url = httpUrl(candidate);
    if (url) return url;
  }
  return null;
}

async function readBounded(response, limit) {
  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.length;
        if (total > limit) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock?.();
    }
    return Buffer.concat(chunks, total);
  }
  if (typeof response.arrayBuffer === 'function') {
    const buffer = Buffer.from(await response.arrayBuffer());
    return buffer.length > limit ? null : buffer;
  }
  return null;
}

/**
 * Download one cover image with the plugin's existing fetcher and timeout. Only http(s),
 * an image/* content type, a known magic number and at most 5 MiB are accepted; every
 * failure is logged and returns null so the caller can fall back to text delivery.
 */
export async function downloadCover(url, { fetch: fetchImpl, timeoutMs = 10000, signal, logger } = {}) {
  const warn = (message) => logger?.warn?.(message);
  const target = httpUrl(url);
  if (!target) {
    warn('图片模式封面地址无效：仅接受 http/https 地址');
    return null;
  }
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  if (typeof doFetch !== 'function') {
    warn('图片模式没有可用的 fetch，无法下载封面');
    return null;
  }
  signal?.throwIfAborted();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('封面下载超时')), timeoutMs);
  try {
    const response = await doFetch(target, {
      method: 'GET',
      redirect: 'follow',
      signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
    });
    if (!response || typeof response !== 'object') {
      warn('图片模式封面下载失败：响应无效');
      return null;
    }
    if (response.ok === false || (typeof response.status === 'number' && (response.status < 200 || response.status >= 300))) {
      warn(`图片模式封面下载失败：HTTP ${response.status}`);
      return null;
    }
    if (typeof response.url === 'string' && response.url && !httpUrl(response.url)) {
      warn('图片模式封面下载失败：重定向到非 http/https 地址');
      return null;
    }
    const contentType = String(response.headers?.get?.('content-type') || '').trim().toLowerCase();
    if (!contentType.startsWith('image/')) {
      warn('图片模式封面下载失败：响应 content-type 不是 image/*');
      return null;
    }
    const declared = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
      warn('图片模式封面下载失败：超过 5 MiB 上限');
      return null;
    }
    const image = await readBounded(response, MAX_IMAGE_BYTES);
    if (!image) {
      warn('图片模式封面下载失败：超过 5 MiB 上限或响应体不可读');
      return null;
    }
    const signature = detectImageSignature(image);
    if (!signature) {
      warn('图片模式封面下载失败：数据不是受支持的图片格式');
      return null;
    }
    return { image, ext: signature.ext };
  } catch (error) {
    signal?.throwIfAborted();
    warn(`图片模式封面下载失败：${error?.message || '未知错误'}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function coverFilename(date, ext) {
  const safeDate = String(date ?? '').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 40) || 'digest';
  return `xhs-digest-cover-${safeDate}.${ext}`.slice(0, 100);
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

/**
 * Deliver exactly one cover image through the shared package. Missing covers and failed
 * downloads fall back to text delivery with a log line; an unconfirmed response throws so
 * runDigest cannot mark the digest as sent.
 */
async function publishImage(notes, { onebot, date, signal, env = process.env, logger }) {
  if (!notes.length) return { ok: true, skipped: true, batches: 0 };
  signal?.throwIfAborted();
  const coverUrl = notes.map((item) => resolveCover(item)).find((value) => value) || null;
  let cover = null;
  if (!coverUrl) {
    logger?.warn?.('图片模式未找到封面图，退回 text 模式投递');
  } else {
    cover = await downloadCover(coverUrl, { fetch: onebot.fetch, timeoutMs: onebot.timeoutMs ?? 10000, signal, logger });
    if (!cover) logger?.warn?.('图片模式封面不可用，退回 text 模式投递');
  }
  if (!cover) {
    const result = await createTextDelivery(onebot).publish(notes, { date, signal });
    return { ...result, mode: 'text' };
  }
  signal?.throwIfAborted();
  const shared = await loadDeliveryModule(env);
  const digest = createDigest(notes, date);
  try {
    let imageText;
    if (onebot.imageWithText) {
      imageText = await shared.formatDigestText(digest);
      if (typeof imageText !== 'string') {
        throw new XhsDigestError(ErrorCodes.PUBLISH, '图片附带文本生成失败：formatDigestText 必须返回字符串');
      }
    }
    const transport = onebot.fetch ? ({ url }, init) => onebot.fetch(url, init) : undefined;
    const result = await shared.deliverDigest(digest, {
      mode: 'image',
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
      image: cover.image,
      imageFilename: coverFilename(date, cover.ext),
      imageText,
      imageTextMode: onebot.imageTextAttached ? 'attached' : 'separate',
      maxImageBytes: MAX_IMAGE_BYTES,
    });
    if (!result || result.ok !== true || result.confirmation !== 'confirmed') {
      throw new XhsDigestError(ErrorCodes.PUBLISH, '图片投递未获确认，未标记日报成功');
    }
  } catch (error) {
    signal?.throwIfAborted();
    throw wrapError(error, ErrorCodes.PUBLISH, '图片投递失败，未标记日报成功');
  }
  return { ok: true, skipped: false, batches: 1, count: notes.length, mode: 'image' };
}

/** Throw on any delivery failure so runDigest cannot commit a false success. */
export async function publishDigest(notes, { mode = 'text', onebot, date, signal, env = process.env, logger } = {}) {
  if (mode === 'text') {
    return createTextDelivery(onebot).publish(notes, { date, signal });
  }
  if (mode === 'pdf') return publishPdf(notes, { onebot, date, signal, env });
  if (mode === 'image') return publishImage(notes, { onebot, date, signal, env, logger });
  throw new XhsDigestError(ErrorCodes.CONFIG, 'onebot.mode 仅支持 text、pdf 或 image');
}
