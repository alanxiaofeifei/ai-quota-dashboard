import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findEntry, readCache } from '../../collector/lib/cache.mjs';
import { collect, parseAuthStatus, parseStream } from '../../collector/providers/claude.mjs';

const fixture = name => readFileSync(new URL(`../../fixtures/collector/claude-${name}.jsonl`, import.meta.url), 'utf8');
const auth = JSON.parse(readFileSync(new URL('../../fixtures/collector/claude-auth-status.json', import.meta.url), 'utf8'));
const cli = fileURLToPath(new URL('../../collector/collect.mjs', import.meta.url));
const quota = fileURLToPath(new URL('../../collector/quota.mjs', import.meta.url));
const exec = promisify(execFile);
const command = 'claude -p ok --model haiku --output-format stream-json --verbose --no-session-persistence';

describe('Claude Code stream-json', () => {
  it('projects current and future auth status JSON without exposing upstream fields', () => {
    expect(parseAuthStatus(JSON.stringify(auth.current))).toEqual({loggedIn:true,email:null});
    expect(parseAuthStatus(JSON.stringify(auth.future))).toEqual({loggedIn:true,email:'user@example.com'});
    expect(parseAuthStatus(JSON.stringify(auth.signedOut))).toEqual({loggedIn:false,email:null});
    expect(parseAuthStatus('unexpected text')).toBeNull();
  });
  it('uses the last applicable event, rounds remaining percent and converts reset times', () => {
    expect(parseStream(fixture('normal'))).toEqual({ plan: null, resetCredits: null, windows: [
      { id: 'five_hour', label: '5 小时', remainingPercent: 77.7, resetsAt: '2026-11-29T05:20:00.000Z', state: 'ok' },
      { id: 'weekly', label: '周额度', remainingPercent: 54, resetsAt: '2026-12-04T05:20:00.000Z', state: 'ok' },
    ] });
  });

  it('returns valid zero readings for rejection and full utilization despite an error result', () => {
    expect(parseStream(fixture('rejected'), { code: 1 }).windows.map(w => [w.state, w.remainingPercent])).toEqual([['ok', 0], ['ok', 0]]);
  });

  it('ignores malformed lines and unrecognized windows, and clamps finite utilization', () => {
    const reading = parseStream(fixture('extra'));
    expect(reading.plan).toBe('max');
    expect(reading.windows.map(w => [w.id, w.remainingPercent])).toEqual([
      ['five_hour', 80], ['weekly', 50], ['weekly_opus', 100], ['weekly_sonnet', 0],
    ]);
  });

  it('uses fixed errors without inventing a reading from missing fields or earlier events', () => {
    expect(() => parseStream(fixture('auth-error'))).toThrow(/^login_required$/);
    expect(() => parseStream('', { code: 127 })).toThrow(/^not_installed$/);
    expect(() => parseStream('{"type":"result","is_error":true,"result":"API error 500"}')).toThrow(/^upstream_error$/);
    const last = '{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{"five_hour":{"utilization":null,"resetsAt":9999999999999999},"seven_day":{}}}}';
    expect(() => parseStream(`${fixture('normal')}\n${last}`)).toThrow(/^invalid_response$/);
    const partial = last.replace('"seven_day":{}', '"seven_day":{"utilization":0.3}');
    expect(parseStream(partial).windows[0]).toMatchObject({ remainingPercent: null, resetsAt: null, state: 'unknown' });
  });
});

describe('Claude Code through the collector CLI', () => {
  let dir, env, input, calls, state, authFile;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'quota-claude-'));
    input = path.join(dir, 'stream.jsonl');
    calls = path.join(dir, 'calls');
    authFile = path.join(dir, 'auth-status.json');
    state = path.join(dir, 'state');
    const config = path.join(dir, 'config.json');
    env = {
      HOME: dir, PATH: `${dir}:/usr/bin:/bin`, USER: 'synthetic', LANG: 'C', TERM: 'dumb', TMPDIR: os.tmpdir(),
      QUOTA_COLLECTOR_CONFIG: config, QUOTA_COLLECTOR_STATE_DIR: state,
      CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-unrelated-oauth-value', SYNTHETIC_UNRELATED_SECRET: 'synthetic-secret',
      CODEX_HOME: '/synthetic-codex', XDG_CONFIG_HOME: '/synthetic-xdg', HTTPS_PROXY: 'http://proxy.example.invalid',
    };
    writeFileSync(config, JSON.stringify({ accounts: { claude: [{ label: 'Synthetic Claude' }] } }));
    writeFileSync(input, fixture('normal'));
    writeFileSync(authFile, JSON.stringify(auth.current));
    // Stand in for the login startup files so the test can use PATH without touching real profiles.
    writeFileSync(path.join(dir, 'bash'), `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const assert = require('node:assert/strict');
assert.equal(process.argv[2], '-lc');
assert.ok([${JSON.stringify(command)}, 'claude auth status --json'].includes(process.argv[3]));
assert.deepEqual(Object.keys(process.env).sort(), ['HOME', 'LANG', 'PATH', 'TERM', 'TMPDIR', 'USER']);
const child = spawnSync('/bin/bash', ['--noprofile', '-c', process.argv[3]], {stdio: 'inherit', env: process.env});
process.exitCode = child.status ?? 2;
`, { mode: 0o700 });
    writeFileSync(path.join(dir, 'claude'), `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
assert.equal(process.cwd(), ${JSON.stringify(os.tmpdir())});
assert.equal(fs.readFileSync(0, 'utf8'), '');
if (process.argv[2] === 'auth') {
  assert.deepEqual(process.argv.slice(2), ['auth','status','--json']);
  process.stdout.write(fs.readFileSync(${JSON.stringify(authFile)}));
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(calls)}, 'call\\n');
process.stdout.write(fs.readFileSync(${JSON.stringify(input)}));
`, { mode: 0o700 });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = async (env, ...args) => {
    try { return { ...(await exec(process.execPath, [args[0] === 'refresh' ? quota : cli, ...args], { env })), code: 0 }; }
    catch (error) { return { code: error.code, stdout: error.stdout, stderr: error.stderr }; }
  };

  it('reuses cached output after a restart and honors both --force entry points', async () => {
    const first = await run(env, '--print');
    expect(first.code).toBe(0);
    expect(JSON.parse(first.stdout)[0].windows[0].remainingPercent).toBe(77.7);
    expect((await run(env, '--once', '--no-push')).stdout).toContain('reason=min_interval');
    expect((await run(env, '--print')).stdout).toBe(first.stdout);
    expect(readFileSync(calls, 'utf8')).toBe('call\n');
    expect((await run(env, '--once', '--force', '--no-push')).code).toBe(0);
    writeFileSync(input, fixture('rejected'));
    const refreshed = await run(env, '--print', '--force');
    expect(refreshed.code).toBe(0);
    expect(JSON.parse(refreshed.stdout)[0].windows.map(w => w.remainingPercent)).toEqual([0, 0]);
    expect(readFileSync(calls, 'utf8')).toBe('call\n'.repeat(3));
  });

  it('persists a failed attempt without sending credentials or retrying from another invocation', async () => {
    writeFileSync(input, fixture('auth-error'));
    const first = await run(env, '--once', '--no-push');
    expect(first.code).toBe(1);
    expect(first.stdout).toContain('code=login_required');
    const cached = await run(env, '--print');
    expect(cached.code).toBe(1);
    expect(JSON.parse(cached.stdout)[0]).toMatchObject({ error: 'login_required', windows: [] });
    expect(readFileSync(calls, 'utf8')).toBe('call\n');
    expect(findEntry(readCache(state), 'claude', 'Synthetic Claude')).toMatchObject({ observation: null, lastAttemptAt: expect.any(String) });
    expect(`${first.stdout}${first.stderr}${cached.stdout}${cached.stderr}${readFileSync(path.join(state, 'latest.json'), 'utf8')}`).not.toMatch(/synthetic diagnostic|synthetic-secret|synthetic-unrelated-oauth-value/);
  });

  it('refreshes only the requested provider locally and enforces 30 minutes atomically', async () => {
    // Another enabled provider would report a failure if the filter were ignored.
    writeFileSync(path.join(dir, 'agy'), '#!/bin/sh\nexit 1\n', {mode: 0o700});
    writeFileSync(env.QUOTA_COLLECTOR_CONFIG, JSON.stringify({
      accounts: { claude: [{label:'Synthetic Claude'}], antigravity: [{label:'Synthetic agy'}] },
      dashboardUrl: 'https://quota.example.invalid', tokenFile: 'synthetic-missing-token-file',
    }));
    const results = await Promise.all([run(env, 'refresh', 'claude'), run(env, 'refresh', 'claude')]);
    expect(results.map(r => r.code).sort()).toEqual([0, 20]);
    expect(results.find(r => r.code === 20).stdout).toContain('reason=min_interval');
    expect(readFileSync(calls, 'utf8')).toBe('call\n');
    expect(readCache(state).accounts.map(e => e.provider)).toEqual(['claude']);

    const cached = readCache(state), entry = cached.accounts[0];
    entry.lastAttemptAt = entry.fetchedAt = new Date(Date.now() - 31 * 60000).toISOString();
    writeFileSync(path.join(state, 'latest.json'), JSON.stringify(cached));
    expect((await run(env, 'refresh', 'claude')).code).toBe(0); // earlier than the normal 45-minute interval
    expect((await run(env, 'refresh', 'claude')).code).toBe(20);
    expect((await run(env, 'refresh', 'claude', '--force')).code).toBe(0);
    expect(readFileSync(calls, 'utf8')).toBe('call\n'.repeat(3));
  });

  it('classifies a confirmed sign-out without spawning the model request', async () => {
    writeFileSync(authFile, JSON.stringify(auth.signedOut));
    const result = await run(env, '--once', '--no-push');
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('code=login_required');
    expect(() => readFileSync(calls, 'utf8')).toThrow();
  });

  it('stores a future email privately while collector output, logs and quota JSON omit it', async () => {
    writeFileSync(authFile, JSON.stringify(auth.future));
    const once = await run(env, '--once', '--no-push');
    expect(once.code).toBe(0);
    expect(readCache(state).accounts[0].observation.accountEmail).toBe('user@example.com');
    const printed = await run(env, '--print');
    const quotaResult = await exec(process.execPath, [quota, '--json'], {env});
    expect(printed.code).toBe(0);
    expect(JSON.parse(quotaResult.stdout).entries).toHaveLength(1);
    expect(once.stdout + once.stderr + printed.stdout + quotaResult.stdout).not.toContain('user@example.com');
  });

  it('uses the same reservation when independent CLI invocations overlap', async () => {
    const outcomes = await Promise.all([run(env, '--once', '--no-push'), run(env, '--once', '--no-push')]);
    expect(outcomes.map(o => o.code)).toEqual([0, 0]);
    expect(outcomes.filter(o => o.stdout.includes('reason=min_interval'))).toHaveLength(1);
    expect(readFileSync(calls, 'utf8')).toBe('call\n');
  });

  it('marks cached values stale after a failed refresh and keeps their observation time', async () => {
    const first = JSON.parse((await run(env, '--print')).stdout)[0];
    writeFileSync(input, fixture('auth-error'));
    expect((await run(env, '--print', '--force')).code).toBe(1);
    const skipped = await run(env, '--print');
    expect(skipped.code).toBe(0);
    expect(JSON.parse(skipped.stdout)[0]).toEqual({ ...first, windows: first.windows.map(w => ({ ...w, state: 'stale', observedAt: first.observedAt })) });
    expect(readFileSync(calls, 'utf8')).toBe('call\n'.repeat(2));
  });

  it('returns a fixed failure when the shell emits an API error without an event', async () => {
    writeFileSync(input, fixture('auth-error'));
    await expect(collect({ env })).rejects.toMatchObject({ code: 'login_required', message: 'login_required' });
  });
});
