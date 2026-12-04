/**
 * Stable, machine-readable errors shared by every stage of the digest.
 * `cause` remains available for local diagnostics but is never serialized.
 */

export const ErrorCodes = Object.freeze({
  CONFIG: 'CONFIG_ERROR',
  ADAPTER: 'ADAPTER_UNAVAILABLE',
  BUSY: 'BUSY',
  COOKIE: 'COOKIE_INVALID',
  LOGIN: 'LOGIN_FAILED',
  FETCH: 'FETCH_FAILED',
  SELECTION: 'SELECTION_FAILED',
  PUBLISH: 'PUBLISH_FAILED',
  STATE: 'STATE_ERROR',
  PROCESS: 'PROCESS_FAILED',
});

export class XhsDigestError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'XhsDigestError';
    this.code = code || ErrorCodes.PROCESS;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryable !== undefined) this.retryable = Boolean(options.retryable);
    if (options.details !== undefined) this.details = options.details;
  }

  /** Keep logs safe: credentials and arbitrary upstream payloads are omitted. */
  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      ...(this.status === undefined ? {} : { status: this.status }),
      ...(this.retryable === undefined ? {} : { retryable: this.retryable }),
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }
}

export function wrapError(error, code = ErrorCodes.PROCESS, message = '小红书日报操作失败') {
  if (error instanceof XhsDigestError) return error;
  const cause = error instanceof Error ? error : new Error(String(error));
  return new XhsDigestError(code, message, { cause });
}

const PYTHON_ERRORS = Object.freeze({
  [ErrorCodes.ADAPTER]: '小红书适配器未配置或依赖不可用。请检查 vendorDir 和 Python 环境。',
  [ErrorCodes.COOKIE]: '登录 Cookie 缺失、失效或权限不正确。',
  [ErrorCodes.FETCH]: '小红书笔记获取失败。',
  [ErrorCodes.LOGIN]: '扫码登录未完成，或无法保存本地登录文件。',
  [ErrorCodes.PROCESS]: 'Python 子进程执行失败。',
});

/** Never carry child-provided strings, raw stdout or stderr across the boundary. */
export function pythonError(response, fallbackCode = ErrorCodes.FETCH, status) {
  const candidate = response?.error?.code;
  const code = typeof candidate === 'string' && Object.hasOwn(PYTHON_ERRORS, candidate) ? candidate : fallbackCode;
  return new XhsDigestError(code, PYTHON_ERRORS[code], {
    status: Number.isInteger(status) ? status : undefined,
    retryable: code !== ErrorCodes.COOKIE && code !== ErrorCodes.ADAPTER,
  });
}
