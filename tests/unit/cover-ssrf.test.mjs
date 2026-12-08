import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_COVER_REDIRECTS,
  blockedAddress,
  downloadCover,
  resolveCover,
} from '../../lib/delivery.mjs';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
const START = 'https://cdn.example.test/a.png';
const image = () => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
const redirect = (location, status = 302) => new Response(null, { status, headers: { location } });
const record = (address, family = 4) => ({ address, family });
const publicLookup = async () => [record('93.184.216.34')];

async function attempt(url, { lookup = publicLookup, fetch: fetchImpl = async () => image() } = {}) {
  const warnings = [];
  const fetches = [];
  const lookups = [];
  const result = await downloadCover(url, {
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    lookup: async (hostname, options) => {
      lookups.push({ hostname, options });
      return lookup(hostname, options);
    },
    fetch: async (target, init) => {
      fetches.push({ target, init });
      return fetchImpl(target, init);
    },
  });
  return { result, warnings, fetches, lookups };
}

const DENIED = [
  '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.254', '100.64.0.1', '100.127.255.254',
  '127.0.0.1', '127.1.2.3', '169.254.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.254',
  '192.0.0.1', '192.0.2.5', '192.88.99.1', '192.168.0.1', '192.168.255.254',
  '198.18.0.1', '198.19.255.254', '198.51.100.7', '203.0.113.9',
  '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
  '::', '::1', '::0.0.0.2', '::ffff:127.0.0.1', '::ffff:169.254.169.254',
  '64:ff9b::127.0.0.1', '2002:7f00:1::1', '2002:a9fe:a9fe::1',
  'fc00::1', 'fd12:3456:789a::1', 'fe80::1', 'febf:ffff::1', 'fec0::1',
  'ff02::1', '2001:db8::1', '100::1', 'fe80::1%eth0',
  '[::1]', '[fe80::1]', '[::ffff:169.254.169.254]', '[2001:db8::1]',
];

test('blockedAddress covers every required IPv4 and IPv6 non-public range', () => {
  assert.deepEqual(DENIED.filter((address) => !blockedAddress(address)), []);
  for (const address of [
    '93.184.216.34', '1.1.1.1', '172.32.0.1', '100.128.0.1', '198.20.0.1',
    '::ffff:8.8.8.8', '64:ff9b::8.8.8.8', '2002:5db8:d822::1',
    '2001:4860:4860::8888', '2606:4700:4700::1111',
  ]) {
    assert.equal(blockedAddress(address), null, address);
  }
});

test('IPv4 embedded in IPv6 is judged by the embedded address', () => {
  assert.match(blockedAddress('::ffff:169.254.169.254'), /映射的 169\.254\.0\.0\/16/);
  assert.match(blockedAddress('64:ff9b::127.0.0.1'), /NAT64 映射的 127\.0\.0\.0\/8/);
  assert.match(blockedAddress('2002:7f00:1::1'), /6to4 映射的 127\.0\.0\.0\/8/);
  assert.equal(blockedAddress('::ffff:8.8.8.8'), null);
});

test('private, obfuscated, userinfo and IPv6 literals never reach fetch', async () => {
  const literals = [
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1/a.png', 'http://2130706433/a.png', 'http://0x7f000001/a.png',
    'http://0177.0.0.1/a.png', 'http://127.1/a.png', 'http://0x7f.1/a.png',
    'http://example.com@127.0.0.1/a.png', 'http://10.0.0.1/a.png',
    'http://192.168.1.1:8080/a.png', 'http://[::1]/a.png', 'http://[fe80::1]/a.png',
    'http://[::ffff:127.0.0.1]/a.png',
  ];
  for (const url of literals) {
    const { result, warnings, fetches, lookups } = await attempt(url);
    assert.equal(result, null, url);
    assert.equal(fetches.length, 0, url + ' must not reach fetch');
    assert.equal(lookups.length, 0, url + ' is judged before DNS');
    assert.equal(warnings.length, 1, url);
    assert.match(warnings[0], /拒绝私网\/元数据地址/, url);
  }
});

test('reserved hostnames are normalized and refused without DNS or fetch', async () => {
  const hosts = [
    'LOCALHOST.', 'metadata', 'metadata.google.internal', 'metadata.goog',
    'instance-data', 'instance-data.ec2.internal', 'foo.localhost',
    'foo.internal', 'foo.local', 'foo.home.arpa',
  ];
  for (const host of hosts) {
    const { result, warnings, fetches, lookups } = await attempt(`http://${host}/a.png`);
    assert.equal(result, null, host);
    assert.equal(fetches.length, 0, host);
    assert.equal(lookups.length, 0, host);
    assert.match(warnings[0], /拒绝私网\/元数据地址：保留主机名/, host);
  }
  assert.equal(resolveCover({ cover: 'http://localhost./a.png' }), null);
});

test('userinfo with multiple at signs uses the final hostname for the DNS verdict', async () => {
  const { result, warnings, fetches, lookups } = await attempt(
    'http://user:pass@127.0.0.1@evil.com/a.png',
    { lookup: async () => [record('127.0.0.1')] },
  );
  assert.equal(result, null);
  assert.equal(fetches.length, 0);
  assert.deepEqual(lookups.map((entry) => entry.hostname), ['evil.com']);
  assert.match(warnings[0], /DNS 解析到 127\.0\.0\.1/);
});

test('every DNS record is judged and a private record anywhere refuses the download', async () => {
  const answers = [
    [record('10.0.0.5')], [record('169.254.169.254')],
    [record('93.184.216.34'), record('10.0.0.5')],
    [record('10.0.0.5'), record('93.184.216.34')],
    [record('::1', 6)], ['10.0.0.9'],
  ];
  for (const answer of answers) {
    const { result, warnings, fetches, lookups } = await attempt(START, { lookup: async () => answer });
    assert.equal(result, null, JSON.stringify(answer));
    assert.equal(fetches.length, 0, JSON.stringify(answer));
    assert.equal(lookups.length, 1);
    assert.equal(lookups[0].hostname, 'cdn.example.test');
    assert.deepEqual(lookups[0].options, { all: true });
    assert.match(warnings[0], /拒绝私网\/元数据地址：DNS 解析到 /);
  }
});

test('an all-public DNS answer downloads once and does not over-block', async () => {
  const { result, warnings, fetches, lookups } = await attempt(START, {
    lookup: async () => [record('93.184.216.34'), record('2606:4700:4700::1111', 6)],
  });
  assert.ok(result);
  assert.equal(result.ext, 'png');
  assert.deepEqual(result.image, PNG);
  assert.deepEqual(warnings, []);
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].target, START);
  assert.equal(fetches[0].init.method, 'GET');
  assert.equal(fetches[0].init.redirect, 'manual');
  assert.ok(fetches[0].init.signal instanceof AbortSignal);
  assert.equal(lookups.length, 1);
  assert.deepEqual(lookups[0].options, { all: true });
});

test('DNS failures and empty answers return null with one warning and no fetch', async () => {
  const failed = await attempt(START, {
    lookup: async () => { throw new Error('getaddrinfo ENOTFOUND cdn.example.test'); },
  });
  assert.equal(failed.result, null);
  assert.equal(failed.fetches.length, 0);
  assert.equal(failed.warnings.length, 1);
  assert.match(failed.warnings[0], /DNS 解析失败：getaddrinfo ENOTFOUND cdn\.example\.test/);
  const empty = await attempt(START, { lookup: async () => [] });
  assert.equal(empty.result, null);
  assert.equal(empty.fetches.length, 0);
  assert.match(empty.warnings[0], /DNS 未返回任何地址/);
});

test('redirect response bodies are cancelled on both accepted and refused hops', async () => {
  const cancellations = [];
  const redirectWithBody = () => new Response('redirect-body', {
    status: 302, headers: { location: 'https://cdn.example.test/final.png' },
  });
  const accepted = await attempt(START, {
    fetch: async (target) => {
      const response = target === START ? redirectWithBody() : image();
      const cancel = response.body.cancel.bind(response.body);
      response.body.cancel = async (...args) => { cancellations.push(target); return cancel(...args); };
      return response;
    },
  });
  assert.equal(accepted.result?.ext, 'png');
  assert.deepEqual(cancellations, [START]);
  cancellations.length = 0;
  const refused = await attempt(START, {
    fetch: async () => {
      const response = new Response('redirect-body', { status: 302, headers: { location: 'http://127.0.0.1/private' } });
      const cancel = response.body.cancel.bind(response.body);
      response.body.cancel = async (...args) => { cancellations.push('refused'); return cancel(...args); };
      return response;
    },
  });
  assert.equal(refused.result, null);
  assert.deepEqual(cancellations, ['refused']);
  assert.equal(refused.fetches.length, 1);
});

test('a redirect into a private literal is refused after exactly one request', async () => {
  const { result, warnings, fetches } = await attempt(START, {
    fetch: async () => redirect('http://169.254.169.254/latest/meta-data/'),
  });
  assert.equal(result, null);
  assert.equal(fetches.length, 1);
  assert.match(warnings.at(-1), /拒绝私网\/元数据地址：169\.254\.0\.0\/16/);
});

test('every redirect hostname is resolved and judged before its request', async () => {
  const { result, warnings, fetches, lookups } = await attempt(START, {
    lookup: async (hostname) => (hostname === 'cdn.example.test'
      ? [record('93.184.216.34')] : [record('10.1.2.3')]),
    fetch: async () => redirect('http://intranet.example.test/a.png'),
  });
  assert.equal(result, null);
  assert.equal(fetches.length, 1);
  assert.deepEqual(lookups.map((entry) => entry.hostname), ['cdn.example.test', 'intranet.example.test']);
  assert.match(warnings.at(-1), /DNS 解析到 10\.1\.2\.3/);
});

test('redirects to non-HTTP targets are refused before another request', async () => {
  for (const location of ['file:///etc/passwd', 'data:image/png;base64,iVBORw0KGgo=', 'ftp://cdn.example.test/a.png']) {
    const { result, warnings, fetches } = await attempt(START, { fetch: async () => redirect(location) });
    assert.equal(result, null, location);
    assert.equal(fetches.length, 1, location);
    assert.match(warnings.at(-1), /重定向到非 http\/https 地址/, location);
  }
});

test('legitimate relative and cross-host redirects are followed and rechecked', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const { result, warnings, fetches } = await attempt(START, {
      fetch: async (target) => (target === START ? redirect('/final.png', status) : image()),
    });
    assert.equal(result?.ext, 'png', String(status));
    assert.deepEqual(warnings, []);
    assert.equal(fetches.length, 2);
    assert.equal(fetches[1].target, 'https://cdn.example.test/final.png');
  }
  const cross = await attempt(START, {
    fetch: async (target) => (target === START ? redirect('https://img.example.test/final.png') : image()),
  });
  assert.equal(cross.result?.ext, 'png');
  assert.equal(cross.fetches.length, 2);
  assert.deepEqual(cross.lookups.map((entry) => entry.hostname), ['cdn.example.test', 'img.example.test']);
});

test('at most three redirect hops are allowed', async () => {
  assert.equal(MAX_COVER_REDIRECTS, 3);
  let hop = 0;
  const tooMany = await attempt(START, {
    fetch: async () => redirect(`https://cdn.example.test/hop${++hop}.png`),
  });
  assert.equal(tooMany.result, null);
  assert.equal(tooMany.fetches.length, 4);
  assert.match(tooMany.warnings.at(-1), /重定向超过 3 跳上限/);
  let n = 0;
  const exact = await attempt(START, {
    fetch: async () => (++n <= MAX_COVER_REDIRECTS
      ? redirect(`https://cdn.example.test/hop${n}.png`) : image()),
  });
  assert.equal(exact.result?.ext, 'png');
  assert.equal(exact.fetches.length, 4);
  assert.deepEqual(exact.warnings, []);
});

test('abort during DNS throws instead of degrading to a text fallback', async () => {
  const controller = new AbortController();
  let started;
  const reached = new Promise((resolve) => { started = resolve; });
  let fetches = 0;
  const warnings = [];
  const pending = downloadCover(START, {
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    lookup: async () => { started(); return new Promise(() => {}); },
    fetch: async () => { fetches += 1; return image(); },
    signal: controller.signal,
  });
  await reached;
  controller.abort(new Error('cancelled by caller'));
  await assert.rejects(pending, /cancelled by caller/);
  assert.equal(fetches, 0);
  assert.deepEqual(warnings, []);
});

test('an already-aborted signal throws before DNS or fetch', async () => {
  const controller = new AbortController();
  controller.abort(new Error('already gone'));
  let lookups = 0;
  let fetches = 0;
  await assert.rejects(downloadCover(START, {
    lookup: async () => { lookups += 1; return [record('93.184.216.34')]; },
    fetch: async () => { fetches += 1; return image(); },
    signal: controller.signal,
  }), /already gone/);
  assert.equal(lookups, 0);
  assert.equal(fetches, 0);
});

test('the download timeout during DNS returns null instead of hanging', async () => {
  let fetches = 0;
  const warnings = [];
  const result = await downloadCover(START, {
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    lookup: async () => new Promise(() => {}),
    fetch: async () => { fetches += 1; return image(); },
    timeoutMs: 20,
  });
  assert.equal(result, null);
  assert.equal(fetches, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /DNS 解析失败：封面下载超时/);
});

