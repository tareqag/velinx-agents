// Makes Node's built-in fetch use HTTPS_PROXY when one is set (Claude Code cloud sessions).
//
// Node's fetch ignores HTTPS_PROXY unless it was started with NODE_USE_ENV_PROXY=1 (Node >= 22.21),
// and that can't be switched on once the process is running. So when a proxy is set and proxy
// support is off, this relaunches the same script once with it on, passing stdin/stdout/stderr
// straight through, and exits with the child's exit code. Import it first, before anything else runs.
//
// No proxy set (the laptop), proxy support already on, or a Node too old to have it: does nothing.

import { spawnSync } from 'node:child_process';

const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
const supported = process.allowedNodeEnvironmentFlags.has('--use-env-proxy');

if (proxy && supported && process.env.NODE_USE_ENV_PROXY !== '1' && !process.execArgv.includes('--use-env-proxy')) {
  const child = spawnSync(
    process.execPath,
    ['--disable-warning=UNDICI-EHPA', ...process.execArgv, ...process.argv.slice(1)],
    { stdio: 'inherit', env: { ...process.env, NODE_USE_ENV_PROXY: '1' } },
  );
  // If the relaunch itself failed, carry on in this process: same behaviour as before this module.
  // Otherwise exit now. process.exit() is safe here: no fetch has run, so no socket is open.
  if (!child.error) process.exit(child.status ?? 1);
}
