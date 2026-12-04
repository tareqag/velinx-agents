// Cloud sessions send web traffic through a proxy (HTTPS_PROXY). Node's built-in fetch ignores
// that unless NODE_USE_ENV_PROXY=1 is set when Node starts, so the hooks would see the hub as
// unreachable. When a proxy is configured and that switch is off, the hook re-runs itself once
// with it on, passing its stdin through.

import { spawnSync } from 'node:child_process';

export function needsProxyRelaunch() {
  const env = process.env;
  const proxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  return Boolean(proxy) && !env.NODE_USE_ENV_PROXY;
}

/** Re-runs this script with proxy support. Returns the child's { status, stdout } (stderr passes through). */
export function relaunchWithProxy(input) {
  const r = spawnSync(process.execPath, process.argv.slice(1), {
    env: { ...process.env, NODE_USE_ENV_PROXY: '1' },
    input: input ?? '',
    stdio: ['pipe', 'pipe', 'inherit'],
    encoding: 'utf8',
    timeout: 15000,
  });
  return { status: r.status, stdout: r.stdout ?? '' };
}
