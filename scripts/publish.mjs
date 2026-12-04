import { spawnSync } from 'node:child_process';

// Dry-run only: publishing requires an explicit maintainer decision and a
// future manifest review that removes the package's private marker.
const result = spawnSync('npm', ['pack', '--dry-run'], {
  cwd: new URL('..', import.meta.url),
  stdio: 'inherit',
});

if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
