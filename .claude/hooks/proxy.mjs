// Makes Node's built-in fetch use HTTPS_PROXY / HTTP_PROXY when one is set (Claude Code cloud sessions).
//
// Node's fetch ignores the proxy variables unless it was started with NODE_USE_ENV_PROXY=1 (Node >= 22.21),
// and that can't be switched on once the process is running. So when a proxy is set and proxy
// support is off, this relaunches the same script once with it on, passing stdin/stderr straight
// through, and exits with the child's exit code. Import it first, before anything else runs.
//
// No proxy set (the laptop), proxy support already on, or a Node too old to have it: does nothing.
//
// The gate must never fail open: if the relaunched gate.mjs dies without printing a decision,
// Claude Code would treat the non-zero exit as "no objection" and run the command. So for the
// gate, a silent non-zero exit becomes an explicit deny.

import { spawnSync } from 'node:child_process';
import { writeSync } from 'node:fs';
import { basename } from 'node:path';

const env = process.env;
const proxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
const supported = process.allowedNodeEnvironmentFlags.has('--use-env-proxy');

if (proxy && supported && env.NODE_USE_ENV_PROXY !== '1' && !process.execArgv.includes('--use-env-proxy')) {
  const isGate = basename(process.argv[1] ?? '') === 'gate.mjs';
  const child = spawnSync(
    process.execPath,
    ['--disable-warning=UNDICI-EHPA', ...process.execArgv, ...process.argv.slice(1)],
    { stdio: ['inherit', isGate ? 'pipe' : 'inherit', 'inherit'], env: { ...env, NODE_USE_ENV_PROXY: '1' }, encoding: 'utf8' },
  );
  // If the relaunch itself failed, carry on in this process: same behaviour as before this module.
  // Otherwise exit now. process.exit() is safe here: no fetch has run, so no socket is open.
  if (!child.error) {
    if (isGate) {
      const out = child.stdout ?? '';
      if (out) writeSync(1, out);
      else if (child.status !== 0) {
        writeSync(
          1,
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: 'Blocked: the gate check crashed behind the cloud proxy. Fails closed.',
            },
          }),
        );
      }
      process.exit(0);
    }
    process.exit(child.status ?? 1);
  }
}
