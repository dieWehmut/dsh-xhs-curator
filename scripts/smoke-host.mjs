import assert from 'node:assert/strict';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { temporaryDirectory } from '../tests/helpers/temp.mjs';

// Use the actual installed DSH libraries in a fresh Cordis context, never boot a profile.
const [, , installation, entry] = process.argv;
assert.ok(installation, 'Usage: node scripts/smoke-host.mjs <installed DSH package directory> [unpacked index.js]');
const manifestPath = join(resolve(installation), 'package.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
assert.equal(manifest.name, '@deepseek-ai/dsh');
assert.equal(manifest.version, '0.2.2-rc.5');
const fromHost = createRequire(manifestPath);
const hostImport = (pkg) => import(pathToFileURL(fromHost.resolve(pkg)).href);
const [{ Context }, { SystemPrompt }, { ToolsService }, { CredentialProvider }, plugin] = await Promise.all([
  hostImport('@deepseek-ai/cordis'),
  hostImport('@deepseek-ai/dsh-system-prompt'),
  hostImport('@deepseek-ai/dsh-tools'),
  hostImport('@deepseek-ai/dsh-credentials'),
  import(entry ? pathToFileURL(resolve(entry)).href : new URL('../index.js', import.meta.url).href),
]);

async function makeAdapter(directory) {
  const vendorDir = join(directory, 'synthetic-adapter');
  await Promise.all(['apis', 'xhs_utils/xhs_pc'].map((dir) => mkdir(join(vendorDir, dir), { recursive: true })));
  const sources = {
    'apis/__init__.py': '',
    'xhs_utils/__init__.py': '',
    'xhs_utils/xhs_pc/__init__.py': '',
    'xhs_utils/xhs_pc/auth.py': `class XHSPcAuth:
    @staticmethod
    def from_cookie(cookie):
        assert cookie == {"a1": "mock-a1", "web_session": "mock-session"}
        return object()
`,
    'apis/xhs_pc_apis.py': `class XHS_Apis:
    def __init__(self, auth):
        pass
    def search_some_note(self, keyword, limit, *, sort_type_choice, note_time):
        assert (keyword, limit, sort_type_choice, note_time) == ("fixture", 12, 1, 0)
        return True, "", [{"id": "mock-note", "xsec_token": "test-omit", "note_card": {"title": "仅合成笔记"}}]
`,
    'apis/xhs_pc_login_apis.py': `class XHSLoginApi:
    def qrcode_login(self, *, show_in_terminal, timeout_seconds, poll_interval):
        assert not show_in_terminal and timeout_seconds == 1
        self.show_qrcode_image("synthetic-no-network")
        return "a1=mock-a1; web_session=mock-session"
`,
    'qrcode.py': `class MockImage:
    def save(self, handle, *, format):
        assert format == "PNG"
        handle.write(b"synthetic-only")

def make(payload):
    assert payload == "synthetic-no-network"
    return MockImage()
`,
  };
  await Promise.all(Object.entries(sources).map(([path, contents]) => writeFile(join(vendorDir, path), contents)));
  return vendorDir;
}

test(`DSH ${manifest.version} Host registry, schema, update, subprocess and disposal (offline)`, { timeout: 8000 }, async (t) => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('network must not be reached by Host smoke'));
  const directory = await temporaryDirectory(t);
  const vendorDir = await makeAdapter(directory);
  const config = {
    vendorDir: join(directory, 'missing-adapter'),
    cookiePath: join(directory, 'cookie.json'),
    qrPath: join(directory, 'qrcode.png'),
    statePath: join(directory, 'digest-state.json'),
    keywords: ['fixture'], noteTime: 0, keywordDelayMs: 0, timeoutMs: 1500, loginTimeoutSeconds: 1,
    scheduler: { enabled: false }, onebot: { tokenEnv: 'XHS_SMOKE_QQ', groupId: '123' }, llm: { keyEnv: 'XHS_SMOKE_LLM' },
  };
  const missing = (path) => assert.rejects(access(path), { code: 'ENOENT' });
  const resolved = [];
  class MockCredentials extends CredentialProvider {
    async resolve(ref) { resolved.push(ref); return undefined; }
  }
  const ctx = new Context();
  const fibers = [];
  t.after(async () => {
    for (const fiber of fibers.reverse()) {
      fiber.dispose();
      await fiber.await();
    }
  });
  for (const service of [SystemPrompt, ToolsService, MockCredentials]) {
    fibers.push(await ctx.plugin(service));
  }
  const subject = await ctx.plugin(plugin, config);
  fibers.push(subject);
  assert.deepEqual(ctx.tools.definitions(), []);
  assert.deepEqual(resolved, []);
  assert.throws(() => subject.update({ ...config, keywordDelayMs: null }, true), /keywordDelayMs/);
  assert.throws(() => subject.update({ ...config, noteTime: 4 }, true), /noteTime/);
  assert.throws(() => subject.update({ ...config, llm: { key: 'synthetic-rejected' } }, true), /keyEnv/);
  await subject.update({ ...config, expose: true }, true);
  const [loginName, runName] = ['xhs_digest_login', 'xhs_digest_run'];
  const tools = () => Object.fromEntries(ctx.tools.definitions().map((definition) => [definition.name, definition]));
  assert.deepEqual(Object.keys(tools()).sort(), [loginName, runName]);
  const exec = { signal: AbortSignal.timeout(2500) };
  for (const [name, args] of [[runName, {}], [loginName, { confirm: true }]]) {
    const result = await tools()[name].execute(args, exec);
    assert.equal(result.code, 'ADAPTER_UNAVAILABLE');
    assert.doesNotMatch(JSON.stringify(result), /mock|cookie\.json|qrcode\.png/i);
  }
  await Promise.all([config.cookiePath, config.qrPath, config.statePath].map(missing));
  assert.deepEqual(resolved, []);

  await subject.update({ ...config, vendorDir, expose: true }, true);
  const login = tools()[loginName];
  assert.equal((await login.execute({}, exec)).ok, false);
  await missing(config.cookiePath);
  assert.equal((await login.execute({ confirm: true }, exec)).ok, true);
  assert.equal(await readFile(config.qrPath, 'utf8'), 'synthetic-only');
  const run = tools()[runName];
  const preview = await run.execute({}, exec);
  assert.deepEqual(preview, { ok: true, dryRun: true, fetched: 1, count: 1, ids: ['mock-note'] });
  assert.deepEqual(run.output.render({}, preview), [{ type: 'text', text: JSON.stringify(preview) }]);
  assert.deepEqual(resolved, ['XHS_SMOKE_LLM']);
  await missing(config.statePath);

  await subject.update(config, true);
  assert.deepEqual(ctx.tools.definitions(), []);
  await subject.update({ ...config, expose: true }, true);
  subject.dispose();
  await subject.await();
  fibers.pop();
  assert.deepEqual(ctx.tools.definitions(), []);
});
