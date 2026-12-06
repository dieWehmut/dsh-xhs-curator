import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

// Independent equality check: a widened package.json `files` entry cannot hide a leak.
const allowed = [
  'CHANGELOG.md', 'LICENSE', 'README.md', 'cordis.patch.yml', 'icon.svg', 'index.js',
  'lib/config.mjs', 'lib/delivery.mjs', 'lib/errors.mjs', 'lib/fetch.py', 'lib/host.mjs', 'lib/index.mjs',
  'lib/login.py', 'lib/publisher.mjs', 'lib/selector.mjs', 'lib/state.mjs',
  'locale/en.json', 'locale/zh.json', 'package.json',
];
const output = execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm',
  ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 15_000, maxBuffer: 1024 * 1024,
    ...(process.platform === 'win32' ? { shell: true } : {}),
  });
const [packed] = JSON.parse(output);
assert.deepEqual(packed.files.map(({ path }) => path).sort(), allowed.sort(), 'npm pack must match the exact runtime allowlist');
console.log(`${packed.name}@${packed.version}: ${allowed.length} allowlisted package files`);
