import { homedir } from 'node:os';
import { resolve, sep } from 'node:path';
import { ErrorCodes, XhsDigestError } from './errors.mjs';

const dataDir = resolve(homedir(), '.local/share/dsh-xhs-digest');
const MAX_TIMER_MS = 2_147_483_647;

export const defaultConfig = Object.freeze({
  pythonBin: 'python3',
  vendorDir: resolve(dataDir, 'adapter'),
  cookiePath: resolve(dataDir, 'cookie.json'),
  qrPath: resolve(dataDir, 'qrcode.png'),
  statePath: resolve(dataDir, 'digest-state.json'),
  expose: false,
  dryRun: false,
  keywords: Object.freeze(['AI', '人工智能', '大模型']),
  fetchPerKeyword: 12,
  selectCount: 5,
  /** Adapter range: 0..3, with 0 meaning no time filter. */
  noteTime: 2,
  sortType: 1,
  keywordDelayMs: 2000,
  timeoutMs: 120000,
  loginTimeoutSeconds: 180,
  onebot: Object.freeze({
    mode: 'text',
    allowRemote: false,
    maxAttempts: 3,
    retryDelayMs: 200,
    baseUrl: 'http://127.0.0.1:3000',
    token: '',
    tokenEnv: '',
    groupId: '',
    userId: '',
    senderName: '小红书日报',
    senderId: '10000',
    timeoutMs: 10000,
    maxNodes: 90,
    imageWithText: false,
    imageTextAttached: false,
  }),
  llm: Object.freeze({
    url: 'https://api.deepseek.com/chat/completions',
    key: '',
    keyEnv: '',
    model: 'deepseek-v4-flash',
    timeoutMs: 60000,
    prompt: '',
  }),
  scheduler: Object.freeze({
    enabled: false,
    intervalMs: 86400000,
  }),
});

function positiveInteger(value, fallback, name, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new XhsDigestError(ErrorCodes.CONFIG, `${name} 必须是正整数`);
  }
  if (value > max) throw new XhsDigestError(ErrorCodes.CONFIG, `${name} 超出允许上限 ${max}`);
  return value;
}

function nonNegativeNumber(value, fallback, name, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0) {
    throw new XhsDigestError(ErrorCodes.CONFIG, `${name} 必须是非负数字`);
  }
  if (value > max) throw new XhsDigestError(ErrorCodes.CONFIG, `${name} 超出允许上限 ${max}`);
  return value;
}

function boolean(value, fallback, name) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new XhsDigestError(ErrorCodes.CONFIG, `${name} 必须是布尔值`);
  return value;
}

function credentialRef(value, name) {
  if (value !== '' && (typeof value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value))) {
    throw new XhsDigestError(ErrorCodes.CONFIG, `${name} 必须是凭证引用名（不能填写密钥值）`);
  }
  return value;
}

function stringArray(value, fallback) {
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new XhsDigestError(ErrorCodes.CONFIG, 'keywords 必须是字符串数组');
  }
  return [...new Set(value.map((item) => item.trim()).filter(Boolean))];
}

function mergeObject(input, fallback, name) {
  if (input === undefined) return { ...fallback };
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new XhsDigestError(ErrorCodes.CONFIG, `${name} 必须是对象`);
  }
  return Object.fromEntries(Object.entries(fallback).map(([key, value]) => [key, input[key] === undefined ? value : input[key]]));
}

function expandPath(value, allowCommand = false) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new XhsDigestError(ErrorCodes.CONFIG, '路径必须是非空字符串');
  }
  if (allowCommand && /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(value)) return value;
  const expanded = value === '~' ? homedir() : value.startsWith('~/') || value.startsWith(`~${sep}`) ? resolve(homedir(), value.slice(2)) : value;
  return resolve(expanded);
}

/** Validate untrusted configuration and return an independent JSON-safe value. */
export function normalizeConfig(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new XhsDigestError(ErrorCodes.CONFIG, '插件配置必须是对象');
  }
  const onebot = mergeObject(input.onebot, defaultConfig.onebot, 'onebot');
  const llm = mergeObject(input.llm, defaultConfig.llm, 'llm');
  const scheduler = mergeObject(input.scheduler, defaultConfig.scheduler, 'scheduler');
  const targetCount = Number(Boolean(onebot.groupId)) + Number(Boolean(onebot.userId));
  if (!['text', 'pdf', 'image'].includes(onebot.mode)) {
    throw new XhsDigestError(ErrorCodes.CONFIG, 'onebot.mode 仅支持 text、pdf 或 image');
  }
  if (targetCount > 1) {
    throw new XhsDigestError(ErrorCodes.CONFIG, 'onebot.groupId 与 onebot.userId 只能配置一个');
  }
  for (const [name, value] of [['onebot.baseUrl', onebot.baseUrl], ['llm.url', llm.url]]) {
    try {
      const url = new URL(value);
      if (typeof value !== 'string' || !['http:', 'https:'].includes(url.protocol)) throw new Error('protocol');
      if (url.username || url.password || url.search || url.hash) throw new Error('inline credentials or suffix');
    } catch {
      throw new XhsDigestError(ErrorCodes.CONFIG, `${name} 必须是 HTTP(S) URL`);
    }
  }
  const setting = (key) => input[key] === undefined ? defaultConfig[key] : input[key];
  const config = {
    pythonBin: expandPath(setting('pythonBin'), true),
    vendorDir: expandPath(setting('vendorDir')),
    cookiePath: expandPath(setting('cookiePath')),
    qrPath: expandPath(setting('qrPath')),
    statePath: expandPath(setting('statePath')),
    expose: boolean(input.expose, defaultConfig.expose, 'expose'),
    dryRun: boolean(input.dryRun, defaultConfig.dryRun, 'dryRun'),
    keywords: stringArray(input.keywords, defaultConfig.keywords),
    fetchPerKeyword: positiveInteger(input.fetchPerKeyword, defaultConfig.fetchPerKeyword, 'fetchPerKeyword'),
    selectCount: positiveInteger(input.selectCount, defaultConfig.selectCount, 'selectCount'),
    noteTime: setting('noteTime'),
    sortType: setting('sortType'),
    keywordDelayMs: setting('keywordDelayMs'),
    timeoutMs: positiveInteger(input.timeoutMs, defaultConfig.timeoutMs, 'timeoutMs', MAX_TIMER_MS),
    loginTimeoutSeconds: positiveInteger(input.loginTimeoutSeconds, defaultConfig.loginTimeoutSeconds, 'loginTimeoutSeconds', Math.floor(MAX_TIMER_MS / 1000) - 5),
    onebot: {
      ...onebot,
      tokenEnv: credentialRef(onebot.tokenEnv, 'onebot.tokenEnv'),
      allowRemote: boolean(onebot.allowRemote, defaultConfig.onebot.allowRemote, 'onebot.allowRemote'),
      maxAttempts: positiveInteger(onebot.maxAttempts, defaultConfig.onebot.maxAttempts, 'onebot.maxAttempts', 10),
      retryDelayMs: nonNegativeNumber(onebot.retryDelayMs, defaultConfig.onebot.retryDelayMs, 'onebot.retryDelayMs', MAX_TIMER_MS),
      timeoutMs: positiveInteger(onebot.timeoutMs, defaultConfig.onebot.timeoutMs, 'onebot.timeoutMs', MAX_TIMER_MS),
      maxNodes: positiveInteger(onebot.maxNodes, defaultConfig.onebot.maxNodes, 'onebot.maxNodes'),
      imageWithText: boolean(onebot.imageWithText, defaultConfig.onebot.imageWithText, 'onebot.imageWithText'),
      imageTextAttached: boolean(onebot.imageTextAttached, defaultConfig.onebot.imageTextAttached, 'onebot.imageTextAttached'),
      senderId: String(onebot.senderId),
      groupId: String(onebot.groupId || ''),
      userId: String(onebot.userId || ''),
    },
    llm: {
      ...llm,
      keyEnv: credentialRef(llm.keyEnv, 'llm.keyEnv'),
      timeoutMs: positiveInteger(llm.timeoutMs, defaultConfig.llm.timeoutMs, 'llm.timeoutMs', MAX_TIMER_MS),
    },
    scheduler: {
      enabled: boolean(scheduler.enabled, defaultConfig.scheduler.enabled, 'scheduler.enabled'),
      intervalMs: positiveInteger(scheduler.intervalMs, defaultConfig.scheduler.intervalMs, 'scheduler.intervalMs', MAX_TIMER_MS),
    },
  };
  if (!Number.isInteger(config.sortType) || config.sortType < 0 || config.sortType > 4 || !Number.isInteger(config.noteTime) || config.noteTime < 0 || config.noteTime > 3) {
    throw new XhsDigestError(ErrorCodes.CONFIG, 'sortType 必须为 0..4，noteTime 必须为 0..3');
  }
  config.keywordDelayMs = nonNegativeNumber(config.keywordDelayMs, defaultConfig.keywordDelayMs, 'keywordDelayMs', MAX_TIMER_MS);
  if (new Set([config.cookiePath, config.qrPath, config.statePath]).size !== 3) {
    throw new XhsDigestError(ErrorCodes.CONFIG, 'cookiePath、qrPath 与 statePath 必须各不相同');
  }
  return config;
}

/** Host configuration carries references only; programmatic test adapters may inject raw values. */
export function normalizeHostConfig(input) {
  for (const [section, secret, reference] of [['onebot', 'token', 'tokenEnv'], ['llm', 'key', 'keyEnv']]) {
    const value = input?.[section];
    if (value && Object.hasOwn(value, secret)) {
      throw new XhsDigestError(ErrorCodes.CONFIG, `不能在配置中填写 ${section}.${secret}，请使用 ${section}.${reference}`);
    }
  }
  const config = normalizeConfig(input);
  delete config.onebot.token;
  delete config.llm.key;
  return config;
}

export const Config = Object.freeze({
  '~standard': Object.freeze({
    version: 1,
    vendor: 'dsh-xhs-digest',
    validate(input) {
      try {
        return { value: normalizeHostConfig(input) };
      } catch (error) {
        return { issues: [{ message: error instanceof XhsDigestError ? error.message : '插件配置无效' }] };
      }
    },
  }),
});
