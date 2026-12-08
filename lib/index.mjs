import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from './config.mjs';
import { ErrorCodes, XhsDigestError, pythonError } from './errors.mjs';
import { selectNotes } from './selector.mjs';
import { publishDigest } from './delivery.mjs';
import { DigestStateStore, digestDate } from './state.mjs';

export const name = 'xhs-digest';
const fetchScript = fileURLToPath(new URL('./fetch.py', import.meta.url));
const loginScript = fileURLToPath(new URL('./login.py', import.meta.url));

/** `execFile` never handles an `input` option. Close stdin to delimit one JSON request. */
export function executeWithInput(binary, args, { input, ...options }) {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, options, (error, stdout) => {
      if (error) reject(Object.assign(error, { stdout }));
      else resolve({ stdout });
    });
    // A child that exits early can close its end first; execFile still reports its exit.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function decodeResponse(stdout) {
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}

async function runPython(script, request, timeout, config, dependencies, fallbackCode) {
  const { execute = executeWithInput, signal } = dependencies;
  signal?.throwIfAborted();
  const env = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR'].filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
  let response;
  try {
    const { stdout } = await execute(config.pythonBin, ['-E', '-s', '-B', '-u', '-X', 'utf8', script], {
      input: JSON.stringify(request), timeout, maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8', windowsHide: true, killSignal: 'SIGKILL', env, signal,
    });
    response = decodeResponse(stdout);
  } catch (error) {
    signal?.throwIfAborted();
    if (error?.killed) throw new XhsDigestError(ErrorCodes.PROCESS, 'Python 子进程超时');
    const failure = decodeResponse(error?.stdout);
    if (failure?.ok === false) throw pythonError(failure, fallbackCode, error.code);
    throw new XhsDigestError(ErrorCodes.PROCESS, 'Python 子进程无法执行或响应无效');
  }
  signal?.throwIfAborted();
  if (response?.ok === false) throw pythonError(response, fallbackCode);
  if (response?.ok !== true) throw new XhsDigestError(ErrorCodes.PROCESS, 'Python 子进程响应无效');
  return response;
}

export async function fetchNotes(config, dependencies = {}) {
  const response = await runPython(fetchScript, {
    cookie_path: config.cookiePath,
    vendor_dir: config.vendorDir,
    keywords: config.keywords,
    per_keyword: config.fetchPerKeyword,
    note_time: config.noteTime,
    sort_type: config.sortType,
    keyword_delay_ms: config.keywordDelayMs,
  }, config.timeoutMs, config, dependencies, ErrorCodes.FETCH);
  if (!Array.isArray(response.notes) || response.notes.some((note) => typeof note?.note_id !== 'string' || !note.note_id)) {
    throw new XhsDigestError(ErrorCodes.PROCESS, 'Python 子进程响应缺少有效笔记');
  }
  return response.notes;
}

/** Explicit operator action: QR login is never started by the scheduler. */
export async function login(config, dependencies = {}) {
  await runPython(loginScript, {
    vendor_dir: config.vendorDir,
    cookie_path: config.cookiePath,
    qr_path: config.qrPath,
    timeout_seconds: config.loginTimeoutSeconds,
  }, (config.loginTimeoutSeconds + 5) * 1000, config, dependencies, ErrorCodes.LOGIN);
  return { ok: true, message: '扫码登录完成，凭证已保存在 Host 本地。' };
}

async function resolveSecret(ref, resolver) {
  if (!ref || !resolver) return '';
  try {
    const entry = await resolver(ref);
    return typeof entry?.value === 'string' ? entry.value : '';
  } catch {
    return '';
  }
}

/** One digest transaction: fetch -> daily filter -> LLM -> publish -> commit. */
export async function runDigest(config, dependencies = {}) {
  const { signal, resolveCredential } = dependencies;
  signal?.throwIfAborted();
  // One clock per transaction: the digest date and the state store must agree,
  // so an injected `now` has to reach both instead of falling back to the system clock.
  const now = dependencies.now ?? (() => new Date());
  const store = dependencies.store || new DigestStateStore(config.statePath, { now });
  const notes = await (dependencies.fetchNotes || fetchNotes)(config, dependencies);
  signal?.throwIfAborted();
  const date = digestDate(now());
  const fresh = await store.filterFresh(notes, date);
  signal?.throwIfAborted();
  if (!fresh.length) return { ok: true, skipped: true, reason: 'no-fresh-notes', fetched: notes.length, count: 0 };
  const key = config.llm.keyEnv ? await resolveSecret(config.llm.keyEnv, resolveCredential) : config.llm.key;
  signal?.throwIfAborted();
  if (config.llm.keyEnv && !key) dependencies.logger?.warn?.('LLM 凭证不可用，使用顺序降级');
  const selected = await (dependencies.selectNotes || selectNotes)(fresh, {
    count: config.selectCount,
    llm: { ...config.llm, key },
    logger: dependencies.logger,
    fetch: dependencies.llmFetch,
    signal,
  });
  signal?.throwIfAborted();
  const nodes = selected.map((note) => note.note_id);
  if (dependencies.dryRun || config.dryRun) return { ok: true, dryRun: true, fetched: notes.length, count: selected.length, notes: selected, ids: nodes };
  let publisher = dependencies.publisher;
  if (!publisher) {
    const token = config.onebot.tokenEnv ? await resolveSecret(config.onebot.tokenEnv, resolveCredential) : config.onebot.token;
    if (config.onebot.tokenEnv && !token) throw new XhsDigestError(ErrorCodes.CONFIG, 'OneBot 凭证引用不可用，未发送日报');
    publisher = {
      publish: (items, options) => publishDigest(items, {
        ...options, mode: config.onebot.mode, env: dependencies.env, logger: dependencies.logger,
        lookup: dependencies.coverLookup,
        onebot: { ...config.onebot, token, fetch: dependencies.onebotFetch },
      }),
    };
  }
  signal?.throwIfAborted();
  const published = await publisher.publish(selected, { date, signal });
  // Once delivery succeeds, commit even if cancelled; do not resend a delivered batch.
  await store.markSent(selected, date);
  return { ok: true, skipped: false, fetched: notes.length, count: selected.length, ids: nodes, ...published };
}

export function createDigestService(rawConfig = {}, dependencies = {}) {
  const config = normalizeConfig(rawConfig);
  return {
    config,
    run: (options = {}) => runDigest(config, { ...dependencies, ...options }),
    fetch: () => fetchNotes(config, dependencies),
    login: (options = {}) => login(config, { ...dependencies, ...options }),
  };
}

