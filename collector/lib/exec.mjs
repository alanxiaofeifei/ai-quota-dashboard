import { spawn } from 'node:child_process';
import { CollectError } from './schema.mjs';

const outputCap = 256 * 1024;

// What a CLI needs to start, find its login and reach its service. Everything else (API keys,
// platform credentials, NODE_OPTIONS, LD_* injection) stays in the collector process.
const baseEnv = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'TZ', 'TERM', 'TMPDIR',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
];

/** A minimal environment for one CLI: the base list plus that CLI's own variables. */
export function cliEnv(env, extra = [], allowlist = baseEnv) {
  return Object.fromEntries([...allowlist, ...extra].filter(key => env[key] !== undefined).map(key => [key, env[key]]));
}

/**
 * Runs a CLI in its own process group and always kills the whole group afterwards.
 * `onStdout(allText, child)` may return a value to finish early; `onExit` maps a natural exit.
 */
export function runCli({ command, args, env, cwd, timeoutMs, signal, interactive = false, onStart, onStdout, onStderr, onExit }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CollectError('aborted'));
    const child = spawn(command, args, { env, cwd, detached: true, stdio: [interactive ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ }
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (error) reject(error instanceof CollectError ? error : new CollectError('internal_error'));
      else resolve(value);
    };
    const onAbort = () => finish(new CollectError('aborted'));
    const timer = setTimeout(() => finish(new CollectError('timeout')), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', error => finish(new CollectError(error.code === 'ENOENT' ? 'not_installed' : 'internal_error')));
    child.stdin?.on('error', () => { /* the exit handler reports a closed pipe */ });
    const inspect = (handler, output) => {
      try {
        const value = handler?.(output, child);
        if (value !== undefined) finish(null, value);
      } catch (error) { finish(error); }
    };
    child.stderr.setEncoding('utf8').on('data', chunk => {
      if (settled) return;
      stderr = (stderr + chunk).slice(-4096);
      inspect(onStderr, stderr);
    });
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (settled) return;
      stdout += chunk;
      if (stdout.length > outputCap) return finish(new CollectError('invalid_response'));
      inspect(onStdout, stdout);
    });
    // 'close' fires after the pipes drain, so no trailing output is lost.
    child.on('close', code => {
      if (settled) return;
      try { finish(null, onExit({ code, stdout, stderr })); } catch (error) { finish(error); }
    });
    try { onStart?.(child); } catch (error) { finish(error); }
  });
}
