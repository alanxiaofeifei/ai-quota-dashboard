import { spawn } from 'node:child_process';
import { CollectError } from './schema.mjs';

const outputCap = 256 * 1024;

/**
 * Runs a CLI in its own process group and always kills the whole group afterwards.
 * `onStdout(allText, child)` may return a value to finish early; `onExit` maps a natural exit.
 */
export function runCli({ command, args, env, cwd, timeoutMs, signal, interactive = false, onStart, onStdout, onExit }) {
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
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (settled) return;
      stdout += chunk;
      if (stdout.length > outputCap) return finish(new CollectError('invalid_response'));
      try {
        const value = onStdout?.(stdout, child);
        if (value !== undefined) finish(null, value);
      } catch (error) { finish(error); }
    });
    // 'close' fires after the pipes drain, so no trailing output is lost.
    child.on('close', code => {
      if (settled) return;
      try { finish(null, onExit({ code, stdout, stderr })); } catch (error) { finish(error); }
    });
    try { onStart?.(child); } catch (error) { finish(error); }
  });
}
