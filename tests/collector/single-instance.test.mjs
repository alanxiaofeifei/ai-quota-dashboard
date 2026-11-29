// Real processes: the loop holds a claim file naming its process, so a second loop cannot start.
import { describe, it, expect, afterEach } from 'vitest';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { acquireLock, isLocked } from '../../collector/lib/lock.mjs';

const script = fileURLToPath(new URL('../../collector/collect.mjs', import.meta.url));
const execute = promisify(execFile);
const dirs = [], children = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function environment() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'quota-lock-'));
  dirs.push(dir);
  // No accounts: the loop idles without ever starting a real CLI.
  const config = path.join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ accounts: {} }));
  return { ...process.env, HOME: dir, QUOTA_COLLECTOR_CONFIG: config, QUOTA_COLLECTOR_STATE_DIR: path.join(dir, 'state') };
}
function start(env) {
  const child = spawn(process.execPath, [script, '--loop'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let output = '';
  const started = new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { output += chunk; if (output.includes('loop_started')) resolve(); });
    child.on('exit', () => reject(new Error(`exited early: ${output}`)));
  });
  const exited = new Promise(resolve => child.on('close', code => resolve({ code, output })));
  return { child, started, exited };
}

describe.skipIf(process.platform !== 'linux')('single instance', () => {
  it('refuses a second loop, then stops gracefully on SIGTERM', async () => {
    const env = environment(), first = start(env);
    await first.started;
    const second = await execute(process.execPath, [script, '--loop'], { env, timeout: 10000 });
    expect(second.stdout).toContain('already_running');
    expect(second.stdout).not.toContain('loop_started');
    await execute(process.execPath, [script, '--is-running'], { env });
    expect(readFileSync(path.join(env.QUOTA_COLLECTOR_STATE_DIR, 'collector.pid'), 'utf8').trim()).toBe(String(first.child.pid));
    first.child.kill('SIGTERM');
    const result = await first.exited;
    expect(result.code).toBe(0);
    expect(result.output).toContain('loop_stopped');
    expect(existsSync(path.join(env.QUOTA_COLLECTOR_STATE_DIR, 'collector.pid'))).toBe(false);
    await expect(execute(process.execPath, [script, '--is-running'], { env })).rejects.toMatchObject({ code: 1 });
  });
  it('recognises a killed holder as stale after SIGKILL', async () => {
    const env = environment(), first = start(env);
    await first.started;
    expect(await isLocked(env.QUOTA_COLLECTOR_STATE_DIR)).toBe(true);
    expect(await acquireLock(env.QUOTA_COLLECTOR_STATE_DIR)).toBeNull();
    first.child.kill('SIGKILL');
    await first.exited;
    const release = await acquireLock(env.QUOTA_COLLECTOR_STATE_DIR);
    expect(release).toBeTypeOf('function');
    await release();
  });
});
