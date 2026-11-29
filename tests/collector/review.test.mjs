// Pairing, environment isolation, log hygiene, file safety, clocks and parsers. Synthetic data only.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, constants, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import * as codex from '../../collector/providers/codex.mjs';
import * as antigravity from '../../collector/providers/antigravity.mjs';
import { providers } from '../../collector/providers/index.mjs';
import { findEntry, readCache, recordFailure, recordSuccess } from '../../collector/lib/cache.mjs';
import { loadConfig, readToken } from '../../collector/lib/config.mjs';
import { pair } from '../../collector/lib/pair.mjs';
import { pushObservation, retryAfterMs } from '../../collector/lib/push.mjs';
import { pushPending, runOnce } from '../../collector/lib/runner.mjs';
import { CollectError, wireBody } from '../../collector/lib/schema.mjs';
import { resetCreditView } from '../../shared/collector';

let dir;
beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), 'quota-review-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const options = (extra = {}) => ({ log: () => {}, push: true, signal: new AbortController().signal, sleep: async () => {}, ...extra });
const ok = () => Response.json({ accepted: true });
const write = (name, content, mode = 0o600) => {
  const file = path.join(dir, name);
  writeFileSync(file, content);
  chmodSync(file, mode);
  return file;
};
const w = (id, remainingPercent, state = 'ok') => ({ id, label: id, remainingPercent, resetsAt: null, state });
const reading = (observedAt, windows) => ({ provider: 'antigravity', account: 'A', observedAt, plan: null, resetCredits: null, windows });
const target = [{ provider: 'codex', account: { label: 'A' } }];

describe('pairing again', () => {
  const first = { url: 'https://one.example.invalid', token: 'A'.repeat(43) }, second = { url: 'https://two.example.invalid', token: 'B'.repeat(43) };
  const codeFor = value => `aiq1.${Buffer.from(JSON.stringify(value)).toString('base64url')}`;
  const env = () => ({ HOME: dir, QUOTA_COLLECTOR_CONFIG: path.join(dir, 'config.json') });

  it('never gives the new token to a process still bound to the old origin', async () => {
    await pair(codeFor(first), providers, env());
    const running = await loadConfig(providers, env());
    await pair(codeFor(second), providers, env());
    const state = path.join(dir, 'state');
    recordSuccess(state, { provider: 'codex', account: 'A', observedAt: new Date().toISOString(), windows: [w('weekly', 1)] });
    const fetch = vi.fn(async () => ok());
    await pushPending(state, running, target, options({ fetch }));
    expect(fetch.mock.calls[0][0]).toBe(`${first.url}/api/ext/collect`);
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe(`Bearer ${first.token}`);
    const fresh = await loadConfig(providers, env());
    expect(fresh.dashboardUrl).toBe(second.url);
    expect(fresh.tokenFile).not.toBe(running.tokenFile);
    expect(await readToken(fresh.tokenFile)).toBe(second.token);
    expect(statSync(fresh.tokenFile).mode & 0o777).toBe(0o600);
  });
  it('leaves the old pair intact and no new token behind when publishing the config fails', async () => {
    await pair(codeFor(first), providers, env());
    const before = readFileSync(env().QUOTA_COLLECTOR_CONFIG, 'utf8'), files = readdirSync(dir).sort();
    const failing = (file, content) => {
      if (file.endsWith('config.json')) throw new Error('synthetic interruption');
      writeFileSync(file, content, { mode: 0o600 });
    };
    await expect(pair(codeFor(second), providers, env(), { write: failing })).rejects.toThrow('synthetic interruption');
    expect(readFileSync(env().QUOTA_COLLECTOR_CONFIG, 'utf8')).toBe(before);
    expect(readdirSync(dir).sort()).toEqual(files);
    const config = await loadConfig(providers, env());
    expect(await readToken(config.tokenFile)).toBe(first.token);
  });
  it('validates the resulting config before writing anything', async () => {
    write('config.json', JSON.stringify({ accounts: {}, intervals: { codex: 1 } }));
    await expect(pair(codeFor(first), providers, env())).rejects.toMatchObject({ code: 'invalid_interval' });
    expect(readdirSync(dir)).toEqual(['config.json']);
  });
});

describe('child environment', () => {
  const secrets = { SYNTHETIC_UNRELATED_SECRET: 'x', OPENAI_API_KEY: 'x', CLOUDFLARE_API_TOKEN: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'x', NODE_OPTIONS: '--no-warnings' };
  const leaked = `Object.keys(${JSON.stringify(secrets)}).some(k => k in process.env) || !process.env.PATH`;
  const script = source => write('fake.mjs', source);
  it('agy gets no unrelated secret or runtime injection variable', async () => {
    const file = script(`console.log(['Gemini Models', 'Weekly Limit Remaining', (${leaked}) ? '99%' : '7%', ''].join('\\t'));`);
    const result = await antigravity.collect({ command: process.execPath, args: [file], env: { ...process.env, ...secrets } });
    expect(result.windows[0].remainingPercent).toBe(7);
  });
  it('codex gets no unrelated secret but keeps CODEX_HOME', async () => {
    const file = script(`
      import { createInterface } from 'node:readline';
      createInterface({ input: process.stdin }).on('line', line => {
        const m = JSON.parse(line);
        if (m.id === 1) console.log(JSON.stringify({ id: 1, result: {} }));
        if (m.id === 3) console.log(JSON.stringify({ id: 3, result: { account: null } }));
        if (m.id === 2) console.log(JSON.stringify({ id: 2, result: { rateLimits: { primary: { windowDurationMins: 10080, usedPercent: (${leaked}) || process.env.CODEX_HOME !== '/synthetic' ? 99 : 7 } } } }));
      });`);
    const result = await codex.collect({ command: process.execPath, args: [file], env: { ...process.env, ...secrets, CODEX_HOME: '/synthetic' }, timeoutMs: 5000 });
    expect(result.windows[0].remainingPercent).toBe(93);
  });
});

describe('remote replies stay out of the log', () => {
  it('maps unknown error text to a status code', async () => {
    const tokenFile = write('token', 'S'.repeat(43)), lines = [];
    const config = { dashboardUrl: 'https://quota.example.invalid', tokenFile };
    recordSuccess(dir, { provider: 'codex', account: 'A', observedAt: new Date().toISOString(), windows: [w('weekly', 1)] });
    const fetch = vi.fn(async () => Response.json({ error: 'sk_live_synthetic_secret' }, { status: 400 }));
    await pushPending(dir, config, target, options({ fetch, log: (event, fields) => lines.push(JSON.stringify([event, fields])) }));
    expect(lines.join('')).toContain('http_400');
    expect(lines.join('')).not.toContain('secret');
    expect(await pushObservation({ origin: config.dashboardUrl, token: 'S'.repeat(43), observation: { provider: 'codex', account: 'A', windows: [] }, fetch: async () => Response.json({ error: 'invalid_date' }, { status: 400 }) })).toEqual({ status: 'rejected', code: 'invalid_date' });
  });
});

describe.skipIf(process.platform !== 'linux')('token and log files', () => {
  it('refuses a FIFO without hanging, and a symlink', async () => {
    const fifo = path.join(dir, 'fifo');
    execFileSync('mkfifo', ['-m', '600', fifo]);
    const outcome = await Promise.race([readToken(fifo).then(() => 'read', e => e.code), sleep(1500, 'hung')]);
    // Releases a reader that blocked in open(), so a regression fails instead of stalling the run.
    try { closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)); } catch { /* no reader */ }
    expect(outcome).toBe('token_file_invalid');
    const real = write('real', 'S'.repeat(43)), link = path.join(dir, 'link');
    symlinkSync(real, link);
    await expect(readToken(link)).rejects.toMatchObject({ code: 'token_file_invalid' });
  });

  const runner = fileURLToPath(new URL('../../collector/run-loop.sh', import.meta.url));
  const start = state => {
    const config = write('config.json', JSON.stringify({ accounts: {} }));
    execFileSync('bash', [runner], { env: { ...process.env, HOME: dir, QUOTA_COLLECTOR_CONFIG: config, QUOTA_COLLECTOR_STATE_DIR: state }, stdio: 'pipe' });
  };
  it('tightens an existing log before appending', async () => {
    const state = path.join(dir, 'state'), log = path.join(state, 'collector.log');
    mkdirSync(state);
    writeFileSync(log, '');
    chmodSync(log, 0o644);
    start(state);
    let pid;
    for (let i = 0; i < 100 && !pid; i++) {
      await sleep(50);
      try { pid = Number(readFileSync(path.join(state, 'collector.pid'), 'utf8')); } catch { /* still starting */ }
    }
    process.kill(pid, 'SIGTERM');
    for (let i = 0; i < 100 && !readFileSync(log, 'utf8').includes('loop_stopped'); i++) await sleep(50);
    expect(statSync(log).mode & 0o777).toBe(0o600);
  });
  it('refuses to append through a symlinked log', () => {
    const state = path.join(dir, 'state'), victim = write('victim', 'unchanged', 0o644);
    mkdirSync(state);
    symlinkSync(victim, path.join(state, 'collector.log'));
    expect(() => start(state)).toThrow();
    expect(readFileSync(victim, 'utf8')).toBe('unchanged');
    expect(statSync(victim).mode & 0o777).toBe(0o644);
  });
});

describe('retry deadlines and observation times', () => {
  it('keeps a Retry-After longer than an hour', async () => {
    expect(retryAfterMs('7200')).toBe(7200000);
    const tokenFile = write('token', 'S'.repeat(43)), config = { dashboardUrl: 'https://quota.example.invalid', tokenFile };
    recordSuccess(dir, { provider: 'codex', account: 'A', observedAt: new Date().toISOString(), windows: [w('weekly', 1)] });
    const fetch = vi.fn(async () => new Response('{}', { status: 429, headers: { 'Retry-After': '7200' } }));
    const state = {};
    let clock = Date.parse('2030-01-01T00:00:00Z');
    await pushPending(dir, config, target, options({ fetch, state, now: () => clock }));
    clock += 3601000;
    expect(await pushPending(dir, config, target, options({ fetch, state, now: () => clock }))).toEqual({ status: 'rate_limited' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('pushes a failure with the time it was observed, not the time it was written', async () => {
    const observed = Date.parse('2030-01-01T00:00:00Z'), written = observed + 5000;
    let phase = 'before';
    const now = () => {
      if (phase !== 'observing') return phase === 'after' ? written : observed - 1000;
      phase = 'after';
      return observed;
    };
    const plugin = { codex: { minimumSpacingMinutes: 0, collect: async () => { phase = 'observing'; throw new CollectError('timeout'); } } };
    const fetch = vi.fn(async () => ok());
    await runOnce({ dashboardUrl: 'https://quota.example.invalid', tokenFile: write('token', 'S'.repeat(43)), accounts: { codex: [{ label: 'A' }] } }, dir, options({ providers: plugin, fetch, now }));
    expect(JSON.parse(fetch.mock.calls.find(([url, init]) => init.method === 'POST' && url.endsWith('/api/ext/collect'))[1].body).observedAt).toBe(new Date(observed).toISOString());
    expect(findEntry(readCache(dir), 'codex', 'A')).toMatchObject({ lastAttemptAt: new Date(written).toISOString(), lastError: { at: new Date(observed).toISOString() } });
  });
});

describe('cache ordering and partial readings', () => {
  const at = minute => new Date(Date.parse('2026-01-01T00:00:00Z') + minute * 60000).toISOString();
  const entry = () => findEntry(readCache(dir), 'antigravity', 'A');
  it('does not let an older observation or failure replace a newer one', () => {
    recordSuccess(dir, reading(at(10), [w('gemini_weekly', 50)]));
    recordSuccess(dir, reading(at(5), [w('gemini_weekly', 90)]));
    recordFailure(dir, 'antigravity', 'A', 'timeout', Date.parse(at(11)), at(6));
    expect(entry()).toMatchObject({ observedAt: at(10), lastError: null, observation: { windows: [{ remainingPercent: 50 }] } });
    recordFailure(dir, 'antigravity', 'A', 'timeout', Date.parse(at(12)));
    recordSuccess(dir, reading(at(11), [w('gemini_weekly', 40)]));
    expect(entry().lastError).toEqual({ code: 'timeout', at: at(12) });
  });
  it('keeps unknown and omitted windows with their own time, and sends them as unknown', () => {
    recordSuccess(dir, reading(at(0), [w('gemini_weekly', 61), w('gemini_five_hour', 88), w('claude_gpt_weekly', 7)]));
    recordSuccess(dir, reading(at(10), [w('gemini_weekly', null, 'unknown'), w('claude_gpt_weekly', null, 'disabled')]));
    recordSuccess(dir, reading(at(20), [w('gemini_weekly', null, 'unknown'), w('claude_gpt_weekly', null, 'disabled')]));
    expect(entry().observation.windows.map(x => [x.id, x.remainingPercent, x.state, x.observedAt ?? null])).toEqual([
      ['gemini_weekly', 61, 'stale', at(0)], ['claude_gpt_weekly', null, 'disabled', null], ['gemini_five_hour', 88, 'stale', at(0)],
    ]);
    expect(wireBody(entry().observation).windows.map(x => [x.remainingPercent, x.state])).toEqual([[null, 'unknown'], [null, 'disabled'], [null, 'unknown']]);
    expect(JSON.stringify(wireBody(entry().observation))).not.toMatch(/stale|observedAt":"2026-01-01T00:00:00/);
  });
});

describe('parser edge cases', () => {
  it('rejects calendar rollovers and drops resets of disabled windows', () => {
    const { windows } = antigravity.parseUsage([
      'Gemini Models\tWeekly Limit Remaining\t50%\t2030-02-30T00:00:00Z',
      'Gemini Models\tFive Hour Limit Remaining\t50%\t2030-13-01T00:00:00Z',
      'Claude and GPT models\tWeekly Limit Remaining\tdisabled\t2030-01-05T00:00:00Z',
      'Claude and GPT models\tFive Hour Limit Remaining\t50%\t2032-02-29T08:00:00+08:00',
    ].join('\n'));
    expect(windows.map(x => x.resetsAt)).toEqual([null, null, null, '2032-02-29T00:00:00.000Z']);
  });

  const now = Date.parse('2030-01-01T00:00:00Z'), seconds = ms => Math.round((now + ms) / 1000);
  const parse = (availableCount, credits) => codex.parseRateLimits({ rateLimits: { primary: { windowDurationMins: 10080, usedPercent: 1 } }, rateLimitResetCredits: { availableCount, credits } }, now).resetCredits;
  const credit = (offset, title = 'c') => ({ status: 'available', title, grantedAt: 1, expiresAt: offset === null ? null : seconds(offset) });
  it('does not let expired rows crowd a live credit out of the capped detail', () => {
    const result = parse(22, [...Array.from({ length: 20 }, (_, i) => credit(-1000 * (i + 1))), credit(0), credit(3600000, 'live')]);
    expect(result.credits.map(c => c.title)).toEqual(['live']);
    expect(resetCreditView(result, now)).toMatchObject({ availableCount: 1, expiringSoon: true, incomplete: false });
  });
  it('keeps enough expiries beyond the cap to age the count', () => {
    const day = 86400000, result = parse(25, Array.from({ length: 25 }, (_, i) => credit((i + 1) * day)));
    expect(result.credits).toHaveLength(20);
    expect(result.moreExpiries).toHaveLength(5);
    expect(resetCreditView(result, now + 20 * day)).toMatchObject({ availableCount: 5, expiringSoon: true, incomplete: false });
    expect(resetCreditView(result, now + 25 * day)).toMatchObject({ availableCount: 0, expiringSoon: false });
  });
  it('reports missing or unreadable expiry details as incomplete, not as never expiring', () => {
    expect(resetCreditView(parse(3, null), now)).toMatchObject({ availableCount: 3, incomplete: true });
    const garbled = parse(1, [{ status: 'available', grantedAt: 1, expiresAt: -5 }]);
    expect(garbled.credits).toEqual([]);
    expect(resetCreditView(garbled, now).incomplete).toBe(true);
    expect(resetCreditView(parse(1, [credit(null)]), now).incomplete).toBe(false);
  });
  it('preserves omitted expiry through the detail cap while retaining explicit null', () => {
    const omitted = { status: 'available', title: 'missing', grantedAt: 1 };
    const resetCredits = parse(2, [omitted, credit(null, 'permanent')]);
    const observation = { provider: 'codex', account: 'A', observedAt: new Date(now).toISOString(), windows: [w('weekly', 99)], resetCredits };
    const result = JSON.parse(JSON.stringify(wireBody(observation))).resetCredits;
    expect(result.credits.find(c => c.title === 'missing')).not.toHaveProperty('expiresAt');
    expect(result.credits.find(c => c.title === 'permanent')).toHaveProperty('expiresAt', null);
    expect(resetCreditView(result, now)).toMatchObject({ availableCount: 2, incomplete: true, nextExpiresAt: null });

    const capped = parse(21, [...Array.from({ length: 20 }, () => credit(3600000)), omitted]);
    expect(capped.credits).toHaveLength(20);
    expect(capped.moreExpiries).toBeUndefined();
    expect(resetCreditView(capped, now + 3600000)).toMatchObject({ availableCount: 1, incomplete: true, nextExpiresAt: null });
  });
});
