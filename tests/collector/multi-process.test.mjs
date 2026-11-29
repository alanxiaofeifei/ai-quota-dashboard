// Real processes sharing one state directory: cache transactions and lock ownership.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { findEntry, readCache } from '../../collector/lib/cache.mjs';
import { acquireLock, isLocked } from '../../collector/lib/lock.mjs';

const execute = promisify(execFile);
const library = name => JSON.stringify(new URL(`../../collector/lib/${name}.mjs`, import.meta.url).href);
let dir, state;
const children = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'quota-multi-'));
  state = path.join(dir, 'state');
});
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform !== 'linux')('two processes', () => {
  it('keeps every update when both write the cache at the same time', async () => {
    const rounds = 60, go = path.join(dir, 'go'), file = path.join(dir, 'writer.mjs');
    writeFileSync(file, `
      import { existsSync, writeFileSync } from 'node:fs';
      import { recordFailure, recordSuccess } from ${library('cache')};
      const [state, name, go] = process.argv.slice(2);
      writeFileSync(go + '.' + name, '');
      while (!existsSync(go)) await new Promise(r => setTimeout(r, 2));
      for (let i = 0; i < ${rounds}; i++) {
        recordSuccess(state, { provider: 'codex', account: name + i, observedAt: new Date().toISOString(), windows: [] });
        recordFailure(state, 'antigravity', name, 'timeout');
      }`);
    const writers = ['a', 'b'].map(name => execute(process.execPath, [file, state, name, go], { timeout: 30000 }));
    while (!existsSync(`${go}.a`) || !existsSync(`${go}.b`)) await sleep(5);
    writeFileSync(go, '');
    await Promise.all(writers);
    const cache = readCache(state);
    for (const name of ['a', 'b']) {
      expect(cache.accounts.filter(e => e.provider === 'codex' && e.account.startsWith(name))).toHaveLength(rounds);
      expect(findEntry(cache, 'antigravity', name)?.lastError?.code).toBe('timeout');
    }
    expect(readdirSync(state)).toEqual(['latest.json']);
  }, 40000);

  it('lets at most one of many simultaneous starters take the loop lock', async () => {
    const go = path.join(dir, 'go'), file = path.join(dir, 'starter.mjs');
    writeFileSync(file, `
      import { existsSync } from 'node:fs';
      import { acquireLock } from ${library('lock')};
      const [state, go] = process.argv.slice(2);
      while (!existsSync(go)) await new Promise(r => setTimeout(r, 2));
      console.log(await acquireLock(state) ? 'won' : 'busy');
      setInterval(() => {}, 1000);`);
    const results = Array.from({ length: 6 }, () => {
      const child = spawn(process.execPath, [file, state, go], { stdio: ['ignore', 'pipe', 'inherit'] });
      children.push(child);
      return new Promise(resolve => child.stdout.once('data', chunk => resolve(String(chunk).trim())));
    });
    writeFileSync(go, '');
    const outcomes = await Promise.all(results);
    expect(outcomes.filter(o => o === 'won').length).toBeLessThanOrEqual(1);
    // Contenders that collided backed off completely; a later start still succeeds or sees the winner.
    expect(await isLocked(state)).toBe(outcomes.includes('won'));
  }, 20000);
});

describe.skipIf(process.platform !== 'linux')('lock files', () => {
  const claims = () => readdirSync(state).filter(f => f.startsWith('loop.lock.'));
  it('lives as a private file inside the state directory, and probing creates nothing', async () => {
    expect(await isLocked(state)).toBe(false);
    expect(readdirSync(state)).toEqual([]);
    const release = await acquireLock(state);
    expect(statSync(state).mode & 0o777).toBe(0o700);
    expect(claims()).toHaveLength(1);
    expect(statSync(path.join(state, claims()[0])).mode & 0o777).toBe(0o600);
    expect(await acquireLock(state)).toBeNull();
    expect(claims()).toHaveLength(1);
    await release();
    expect(readdirSync(state)).toEqual([]);
  });
  it('ignores and removes claims of dead processes, reused pids and earlier boots', async () => {
    await (await acquireLock(state))();
    const stale = ['loop.lock.999999999-1-abc123-aa', `loop.lock.${process.pid}-1-abc123-bb`];
    for (const file of stale) writeFileSync(path.join(state, file), '');
    expect(await isLocked(state)).toBe(false);
    for (const file of stale) writeFileSync(path.join(state, file), '');
    const release = await acquireLock(state);
    expect(release).toBeTypeOf('function');
    expect(claims()).toHaveLength(1);
    await release();
  });
});
