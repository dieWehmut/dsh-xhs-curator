import { spawnSync } from 'node:child_process';

const result = spawnSync(process.execPath, ['--test', 'tests/integration/*.test.mjs'], {
  cwd: new URL('..', import.meta.url),
  stdio: 'inherit',
});

if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
