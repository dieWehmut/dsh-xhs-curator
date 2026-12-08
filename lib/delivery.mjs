import { lookup as dnsLookup } from 'node:dns/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { ErrorCodes, XhsDigestError, wrapError } from './errors.mjs';
import { OneBotPublisher } from './publisher.mjs';

export const DELIVERY_MODULE_ENV = 'DSH_DIGEST_DELIVERY_MODULE';
export const DELIVERY_MODULE_NAME = 'dsh-digest-delivery';
const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

/** Redirect hops a cover download may follow; every hop is judged again before it is fetched. */
export const MAX_COVER_REDIRECTS = 3;
/** Statuses whose Location header is followed by hand; Response.ok is false for all of them. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** Hostnames refused without asking DNS: the loopback interface and cloud metadata services. */
const DENIED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
]);
/** Hostname suffixes that name a private naming domain rather than a public host. */
const DENIED_HOST_SUFFIXES = ['.localhost', '.internal', '.local', '.home.arpa'];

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

/**
 * Strict dotted-decimal IPv4. Non-canonical numeric forms (127.1, 0x7f.1, 2130706433) are
 * deliberately not accepted: the guard only ever feeds this the hostname of a WHATWG URL,
 * which has already normalised every one of them to a dotted quad.
 */
function parseIPv4(text) {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function parseGroup(text) {
  return /^[0-9a-f]{1,4}$/i.test(text) ? Number.parseInt(text, 16) : Number.NaN;
}

/** IPv6 with optional brackets, optional :: compression and an optional trailing IPv4. */
function parseIPv6(text) {
  if (!text.includes(':')) return null;
  let input = text;
  const lastColon = input.lastIndexOf(':');
  const tail = input.slice(lastColon + 1);
  if (tail.includes('.')) {
    const embedded = parseIPv4(tail);
    if (!embedded) return null;
    input = input.slice(0, lastColon + 1)
      + ((embedded[0] << 8) | embedded[1]).toString(16) + ':'
      + ((embedded[2] << 8) | embedded[3]).toString(16);
  }
  const halves = input.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] === '' ? [] : halves[0].split(':');
  const rest = halves.length === 2 ? (halves[1] === '' ? [] : halves[1].split(':')) : [];
  if (head.length + rest.length > 8) return null;
  // Without :: all eight groups must be present; with :: it must stand for at least one.
  if (halves.length === 1 && head.length !== 8) return null;
  if (halves.length === 2 && head.length + rest.length > 7) return null;
  const groups = new Array(8).fill(0);
  for (let i = 0; i < head.length; i += 1) groups[i] = parseGroup(head[i]);
  for (let i = 0; i < rest.length; i += 1) groups[8 - rest.length + i] = parseGroup(rest[i]);
  return groups.some((value) => Number.isNaN(value)) ? null : groups;
}

/**
 * An address literal, or null for a hostname. A zone id (fe80::1%eth0, which a resolver can
 * return) is not part of the address and is dropped before parsing, so a scoped link-local
 * address is still judged as link-local instead of slipping through as "not an address".
 */
function parseAddress(host) {
  if (typeof host !== 'string' || host === '') return null;
  let bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const zone = bare.indexOf('%');
  if (zone !== -1) bare = bare.slice(0, zone);
  if (bare.includes(':')) {
    const groups = parseIPv6(bare);
    return groups ? { kind: 'v6', groups } : null;
  }
  const octets = parseIPv4(bare);
  return octets ? { kind: 'v4', octets } : null;
}

function blockedV4([a, b, c]) {
  if (a === 0) return '0.0.0.0/8 本网络地址';
  if (a === 10) return '10.0.0.0/8 私网地址';
  if (a === 100 && (b & 0xc0) === 0x40) return '100.64.0.0/10 CGNAT 地址';
  if (a === 127) return '127.0.0.0/8 环回地址';
  if (a === 169 && b === 254) return '169.254.0.0/16 链路本地与云元数据地址';
  if (a === 172 && b >= 16 && b <= 31) return '172.16.0.0/12 私网地址';
  if (a === 192 && b === 0 && c === 0) return '192.0.0.0/24 IETF 协议保留地址';
  if (a === 192 && b === 0 && c === 2) return '192.0.2.0/24 文档地址';
  if (a === 192 && b === 88 && c === 99) return '192.88.99.0/24 6to4 中继地址';
  if (a === 192 && b === 168) return '192.168.0.0/16 私网地址';
  if (a === 198 && (b === 18 || b === 19)) return '198.18.0.0/15 基准测试地址';
  if (a === 198 && b === 51 && c === 100) return '198.51.100.0/24 文档地址';
  if (a === 203 && b === 0 && c === 113) return '203.0.113.0/24 文档地址';
  if (a >= 224 && a <= 239) return '224.0.0.0/4 组播地址';
  if (a >= 240) return '240.0.0.0/4 保留地址';
  return null;
}

function blockedV6(groups) {
  const zeroPrefix = (count) => groups.slice(0, count).every((value) => value === 0);
  const embeddedV4 = (high, low) => [high >> 8, high & 0xff, low >> 8, low & 0xff];
  if (groups.every((value) => value === 0)) return '::/128 未指定地址';
  if (zeroPrefix(7) && groups[7] === 1) return '::1/128 环回地址';
  if (zeroPrefix(5) && groups[5] === 0xffff) {
    const reason = blockedV4(embeddedV4(groups[6], groups[7]));
    return reason ? '::ffff:0:0/96 映射的 ' + reason : null;
  }
  if (zeroPrefix(6)) return '::/96 IPv4 兼容地址';
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((value) => value === 0)) {
    const reason = blockedV4(embeddedV4(groups[6], groups[7]));
    return reason ? '64:ff9b::/96 NAT64 映射的 ' + reason : null;
  }
  if (groups[0] === 0x2002) {
    const reason = blockedV4(embeddedV4(groups[1], groups[2]));
    return reason ? '2002::/16 6to4 映射的 ' + reason : null;
  }
  if ((groups[0] & 0xfe00) === 0xfc00) return 'fc00::/7 唯一本地地址';
  if ((groups[0] & 0xffc0) === 0xfe80) return 'fe80::/10 链路本地地址';
  if ((groups[0] & 0xffc0) === 0xfec0) return 'fec0::/10 站点本地地址';
  if ((groups[0] & 0xff00) === 0xff00) return 'ff00::/8 组播地址';
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return '2001:db8::/32 文档地址';
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return '100::/64 丢弃地址';
  return null;
}

/**
 * Why this address must never be fetched, or null when it is public (or not an address at
 * all: a hostname is judged after DNS by hostRefusal). Exported so the ranges can be
 * asserted directly.
 */
export function blockedAddress(host) {
  const parsed = parseAddress(host);
  if (!parsed) return null;
  return parsed.kind === 'v4' ? blockedV4(parsed.octets) : blockedV6(parsed.groups);
}

/**
 * Reserved hostnames are refused without asking DNS: they name the loopback interface or a
 * cloud metadata service. Case and a trailing dot are normalised away first, because a
 * WHATWG hostname keeps both ("LOCALHOST." arrives as "localhost.").
 */
function blockedHostname(hostname) {
  const name = String(hostname || '').toLowerCase().replace(/\.+$/, '');
  if (!name) return null;
  if (DENIED_HOSTNAMES.has(name)) return '保留主机名 ' + name;
  const suffix = DENIED_HOST_SUFFIXES.find((one) => name.endsWith(one));
  return suffix ? '保留主机名后缀 ' + suffix : null;
}

/**
 * A cover URL that is safe to hand to the downloader on sight: HTTP(S), and whose host is
 * neither a blocked address literal nor a reserved hostname. DNS is not consulted here
 * because resolveCover is synchronous; downloadCover judges the resolved records again.
 */
function safeCoverUrl(value) {
  const url = httpUrl(value);
  if (!url) return null;
  let hostname;
  try { hostname = new URL(url).hostname; } catch { return null; }
  return blockedHostname(hostname) || blockedAddress(hostname) ? null : url;
}

/** Every record for the hostname, or a rejection as soon as the signal aborts. */
async function resolveAll(hostname, lookup, signal) {
  let onAbort;
  const aborted = new Promise((_, reject) => {
    if (!signal) return;
    if (signal.aborted) { reject(signal.reason); return; }
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([lookup(hostname, { all: true }), aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Why this URL must not be fetched, or null when it may be. The verdict is taken on
 * new URL(url).hostname, which the WHATWG parser has already normalised: 2130706433,
 * 0177.0.0.1, 0x7f.1, 127.1 and example.com@127.0.0.1 all arrive here as 127.0.0.1, and a
 * userinfo with several @ signs resolves to the host after the last one. A hostname is
 * resolved and EVERY record is judged, so a public-A + private-A answer is still refused.
 */
async function hostRefusal(url, lookup, signal) {
  let hostname;
  try { hostname = new URL(url).hostname; } catch { return 'URL 无法解析'; }
  const reserved = blockedHostname(hostname);
  if (reserved) return reserved;
  const literal = blockedAddress(hostname);
  if (literal) return literal;
  const records = await resolveAll(hostname, lookup, signal);
  if (!Array.isArray(records) || records.length === 0) return 'DNS 未返回任何地址';
  for (const record of records) {
    const address = typeof record === 'string' ? record : record?.address;
    const reason = blockedAddress(address);
    if (reason) return 'DNS 解析到 ' + address + '（' + reason + '）';
  }
  return null;
}

function detectImageSignature(bytes) {
  return IMAGE_SIGNATURES.find((signature) => signature.test(bytes)) || null;
}

/**
 * Pick the single cover image URL for a note. Cover fields win, only one image is used,
 * and anything that is not an http(s) URL yields null so the caller falls back to text.
 * A host that is already refused on sight (a blocked address literal or a reserved
 * hostname) is dropped here too, so a loopback cover never even reaches the downloader.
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
    const url = safeCoverUrl(candidate);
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
 *
 * SSRF: a cover URL is attacker-influenced input, so the host of the first request and of
 * every redirect hop is judged before a connection is opened. Loopback, private,
 * link-local/cloud-metadata and other non-public addresses are refused, hostnames are
 * resolved and every returned record is judged, and redirects are followed by hand.
 *
 * A hostname is ALWAYS resolved whatever transport is used: no transport is exempt, because
 * a caller-supplied fetch or a wrapped globalThis.fetch may be a real one. The lookup option
 * exists for tests, where an explicit resolver pins the answer instead of hitting DNS.
 *
 * The one exception to "returns null" is a caller signal that is already aborted, or aborts
 * while the host is being resolved: that propagates, so a cancellation is never reported as
 * "this cover is unusable" and silently downgraded to text delivery.
 */
export async function downloadCover(url, { fetch: fetchImpl, timeoutMs = 10000, signal, logger, lookup } = {}) {
  const warn = (message) => logger?.warn?.(message);
  // Cancellation is never "no cover": an already aborted caller signal propagates.
  signal?.throwIfAborted();
  const target = httpUrl(url);
  if (!target) {
    warn('图片模式封面地址无效：仅接受 http/https 地址');
    return null;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('封面下载超时')), timeoutMs);
  const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  // Only an explicit lookup replaces the system resolver, and that option exists for tests.
  const resolve = lookup ?? dnsLookup;
  /** Log and report true when this URL must not be fetched. */
  const refused = async (candidate) => {
    let reason;
    try {
      reason = await hostRefusal(candidate, resolve, combined);
    } catch (error) {
      // A caller cancellation propagates; this module's own budget stays a recoverable null.
      signal?.throwIfAborted();
      warn(`图片模式封面下载失败：DNS 解析失败：${error?.message || '未知错误'}`);
      return true;
    }
    if (!reason) return false;
    warn(`图片模式封面下载失败：拒绝私网/元数据地址：${reason}`);
    return true;
  };
  try {
    // The verdict is taken before any request, so a refused host never reaches fetch.
    if (await refused(target)) return null;
    const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
    if (typeof doFetch !== 'function') {
      warn('图片模式没有可用的 fetch，无法下载封面');
      return null;
    }
    let current = target;
    let response;
    for (let hop = 0; ; hop += 1) {
      response = await doFetch(current, { method: 'GET', redirect: 'manual', signal: combined });
      if (!response || typeof response !== 'object') {
        warn('图片模式封面下载失败：响应无效');
        return null;
      }
      const location = REDIRECT_STATUSES.has(response.status) ? response.headers?.get?.('location') : null;
      if (!location) break;
      // This response will not be consumed: release its socket even if the next hop is refused.
      try { await response.body?.cancel(); } catch { /* absent or already consumed */ }
      if (hop >= MAX_COVER_REDIRECTS) {
        warn(`图片模式封面下载失败：重定向超过 ${MAX_COVER_REDIRECTS} 跳上限`);
        return null;
      }
      let next;
      try { next = new URL(location, current).toString(); } catch {
        warn(`图片模式封面下载失败：重定向目标无效：${location}`);
        return null;
      }
      if (!httpUrl(next)) {
        warn('图片模式封面下载失败：重定向到非 http/https 地址');
        return null;
      }
      // Every hop is judged again: the first host being public says nothing about the next.
      if (await refused(next)) return null;
      current = next;
    }
    if (response.ok === false || (typeof response.status === 'number' && (response.status < 200 || response.status >= 300))) {
      warn(`图片模式封面下载失败：HTTP ${response.status}`);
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
      publishedAt: [note.time, note.publishedAt].find((v) => typeof v === 'string' ? v.trim() : v),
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
async function publishImage(notes, { onebot, date, signal, env = process.env, logger, lookup }) {
  if (!notes.length) return { ok: true, skipped: true, batches: 0 };
  signal?.throwIfAborted();
  const coverUrl = notes.map((item) => resolveCover(item)).find((value) => value) || null;
  let cover = null;
  if (!coverUrl) {
    logger?.warn?.('图片模式未找到封面图，退回 text 模式投递');
  } else {
    cover = await downloadCover(coverUrl, { fetch: onebot.fetch, timeoutMs: onebot.timeoutMs ?? 10000, signal, logger, lookup });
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
export async function publishDigest(notes, { mode = 'text', onebot, date, signal, env = process.env, logger, lookup } = {}) {
  if (mode === 'text') {
    return createTextDelivery(onebot).publish(notes, { date, signal });
  }
  if (mode === 'pdf') return publishPdf(notes, { onebot, date, signal, env });
  if (mode === 'image') return publishImage(notes, { onebot, date, signal, env, logger, lookup });
  throw new XhsDigestError(ErrorCodes.CONFIG, 'onebot.mode 仅支持 text、pdf 或 image');
}
