import { normalizeHostConfig } from './config.mjs';
import { ErrorCodes, XhsDigestError } from './errors.mjs';
import { createDigestService } from './index.mjs';

export const name = 'dsh-xhs-curator';
export const inject = Object.freeze(['tools', 'credentials']);

const output = {
  schema: {
    type: 'object',
    required: ['ok'],
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      code: { type: 'string' },
      message: { type: 'string' },
      dryRun: { type: 'boolean' },
      skipped: { type: 'boolean' },
      reason: { type: 'string' },
      fetched: { type: 'integer' },
      count: { type: 'integer' },
      batches: { type: 'integer' },
      ids: { type: 'array', items: { type: 'string' } },
    },
  },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
};

function failure(code, message) {
  return { ok: false, code, message };
}

function summarizeRun({ ok, dryRun, skipped, reason, fetched, count, batches, ids }) {
  // Note text, credential paths, and raw upstream payloads do not enter tool history.
  return { ok, ...Object.fromEntries(Object.entries({ dryRun, skipped, reason, fetched, count, batches, ids })
    .filter(([, value]) => value !== undefined)) };
}

/** Mount resources inside the plugin fiber; tests may supply only local dependencies. */
export function mountDigest(ctx, rawConfig, dependencies = {}) {
  const config = normalizeHostConfig(rawConfig);
  const service = createDigestService(config, {
    resolveCredential: (ref) => ctx.credentials.resolve(ref),
    logger: console,
    ...dependencies,
  });
  const logger = dependencies.logger ?? console;
  const lifetime = new AbortController();
  const disposers = [];
  let active;
  let timer;

  async function runExclusive(fallback, callerSignal, operation) {
    const signal = callerSignal ? AbortSignal.any([lifetime.signal, callerSignal]) : lifetime.signal;
    if (signal.aborted) return failure('ABORTED', '操作已取消。');
    if (active) return failure(ErrorCodes.BUSY, '已有小红书日报或登录任务在运行。');
    const task = Promise.resolve().then(() => operation(signal));
    active = task;
    try {
      return await task;
    } catch (error) {
      if (signal.aborted) return failure('ABORTED', '操作已取消。');
      if (error instanceof XhsDigestError) return failure(error.code, error.message);
      return failure(fallback, '操作失败，未返回上游诊断内容。');
    } finally {
      active = undefined;
    }
  }

  async function dispose() {
    lifetime.abort();
    clearInterval(timer);
    for (const unregister of disposers.splice(0).reverse()) await unregister();
    await active?.catch(() => {});
  }

  try {
    if (config.expose) {
      disposers.push(ctx.tools.register({
        name: 'xhs_digest_run',
        description: '生成小红书精选日报。默认预览，不向 QQ 发送或写去重状态；只有用户明确要求发送时才设 dryRun=false。',
        parameters: { type: 'object', properties: { dryRun: { type: 'boolean', default: true } }, additionalProperties: false },
        output,
        execute: (args, exec) => runExclusive(ErrorCodes.PROCESS, exec.signal,
          async (signal) => summarizeRun(await service.run({ dryRun: args?.dryRun !== false, signal }))),
      }));
      disposers.push(ctx.tools.register({
        name: 'xhs_digest_login',
        description: '仅在用户明确同意时开始小红书扫码登录（confirm=true）。二维码仅写入 Host 本地；不会在对话中返回二维码或 Cookie。',
        parameters: { type: 'object', properties: { confirm: { type: 'boolean', const: true } }, required: ['confirm'], additionalProperties: false },
        output,
        execute: async (args, exec) => args?.confirm === true
          ? runExclusive(ErrorCodes.LOGIN, exec.signal, (signal) => service.login({ signal }))
          : failure(ErrorCodes.CONFIG, '必须先取得用户确认。'),
      }));
    }
  } catch (error) {
    for (const unregister of disposers.reverse()) unregister();
    throw error;
  }

  if (config.scheduler.enabled) {
    timer = setInterval(async () => {
      const result = await runExclusive(ErrorCodes.PROCESS, lifetime.signal, (signal) => service.run({ signal }));
      if (!lifetime.signal.aborted && !result.ok) logger.warn?.(`小红书日报：${result.code}`);
    }, config.scheduler.intervalMs);
    timer.unref();
  }
  return dispose;
}

export function apply(ctx, config) {
  ctx.effect(() => mountDigest(ctx, config));
}
