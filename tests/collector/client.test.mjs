// Push client, cache, config and scheduling. The network is always a mock.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pushObservation, retryAfterMs } from '../../collector/lib/push.mjs';
import { findEntry, readCache, recordFailure, recordSuccess } from '../../collector/lib/cache.mjs';
import { loadConfig, readToken } from '../../collector/lib/config.mjs';
import { decodePairingCode, pair } from '../../collector/lib/pair.mjs';
import { dueIn, pushPending, runLoop, runOnce } from '../../collector/lib/runner.mjs';
import { CollectError } from '../../collector/lib/schema.mjs';
import { providers } from '../../collector/providers/index.mjs';

const token = 'S'.repeat(43);
const origin = 'https://quota.example.invalid';
const ok = () => Response.json({ accepted: true });
const observation = (observedAt = '2030-01-01T00:00:00.000Z', remaining = 40) => ({
  provider: 'codex', account: 'A', observedAt, plan: null, resetCredits: null,
  windows: [{ id: 'weekly', label: '周额度', remainingPercent: remaining, resetsAt: null, state: 'ok' }],
});
let dir;
beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), 'quota-collector-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('push client', () => {
  const sleep = vi.fn(async () => {});
  beforeEach(() => sleep.mockClear());
  const push = (fetch, extra = {}) => pushObservation({ origin, token, observation: observation(), fetch, sleep, ...extra });

  it('posts the whitelisted body with the bearer token and never follows redirects', async () => {
    const fetch = vi.fn(async () => ok());
    expect(await push(fetch)).toEqual({ status: 'accepted' });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(`${origin}/api/ext/collect`);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    expect(init.headers.Authorization).toBe(`Bearer ${token}`);
    expect(Object.keys(JSON.parse(init.body))).toEqual(['provider', 'account', 'observedAt', 'windows']);
    expect(init.body).not.toContain(token);
  });
  it('honours a short Retry-After and defers a long one', async () => {
    const limited = after => new Response('{"error":"rate_limited"}', { status: 429, headers: { 'Retry-After': after } });
    const fetch = vi.fn().mockResolvedValueOnce(limited('7')).mockResolvedValueOnce(ok());
    expect(await push(fetch)).toEqual({ status: 'accepted' });
    expect(sleep.mock.calls[0][0]).toBe(7000);
    sleep.mockClear();
    expect(await push(vi.fn(async () => limited('600')))).toMatchObject({ status: 'rate_limited', retryAfterMs: 600000 });
    expect(sleep).not.toHaveBeenCalled();
    expect(retryAfterMs(new Date(5000).toUTCString(), 0)).toBe(5000);
    expect(retryAfterMs('garbage')).toBe(60000);
  });
  it('retries with backoff when offline or on 5xx, then reports offline', async () => {
    const fetch = vi.fn(async () => { throw new TypeError('fetch failed'); });
    expect(await push(fetch)).toEqual({ status: 'offline', code: 'network' });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map(c => c[0])).toEqual([1000, 5000]);
    expect(await push(vi.fn(async () => new Response('bad gateway', { status: 502 })))).toEqual({ status: 'offline', code: 'http_502' });
  });
  it('does not retry final answers; an HTML 200 or redirect is not success', async () => {
    for (const [response, status, reason] of [
      [new Response('{"error":"older_observation"}', { status: 409 }), 'older', 'older_observation'],
      [new Response('{"error":"unauthorized"}', { status: 401 }), 'unauthorized', 'unauthorized'],
      [new Response('{"error":"invalid_input"}', { status: 400 }), 'rejected', 'invalid_input'],
      [new Response(null, { status: 302, headers: { Location: 'https://login.example.invalid' } }), 'rejected', 'redirected'],
      [new Response('<html>', { status: 200 }), 'rejected', 'http_200'],
    ]) {
      const fetch = vi.fn(async () => response);
      expect(await push(fetch)).toEqual({ status, code: reason });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });
});

describe('cache', () => {
  it('is private, versioned and replaced atomically', () => {
    const state = path.join(dir, 'state');
    recordSuccess(state, observation());
    expect(statSync(state).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(state, 'latest.json')).mode & 0o777).toBe(0o600);
    chmodSync(path.join(state, 'latest.json'), 0o644);
    recordSuccess(state, observation('2030-01-01T00:10:00.000Z'));
    expect(statSync(path.join(state, 'latest.json')).mode & 0o777).toBe(0o600);
    expect(readdirSync(state)).toEqual(['latest.json']);
    expect(readCache(state)).toMatchObject({ version: 3, accounts: [{ provider: 'codex', account: 'A', observedAt: '2030-01-01T00:10:00.000Z' }] });
  });
  it('loads both v1 window shapes and persists v3 on the next locked update', () => {
    const file = path.join(dir, 'latest.json'), reading = observation();
    const entries = [
      { provider: 'codex', account: 'A', observation: reading, observedAt: reading.observedAt, fetchedAt: reading.observedAt, lastAttemptAt: reading.observedAt, lastError: null, pushed: null },
      { provider: 'codex', account: 'B', observation: { ...reading, account: 'B', windows: [{ ...reading.windows[0], state: 'stale', observedAt: '2029-12-31T23:00:00.000Z' }] }, observedAt: reading.observedAt, fetchedAt: reading.observedAt, lastAttemptAt: reading.observedAt, lastError: { code: 'timeout', at: reading.observedAt }, pushed: { origin, observedAt: reading.observedAt } },
    ];
    for (const version of [1,2]) {
      const legacy = { version, updatedAt: reading.observedAt, accounts: entries };
      writeFileSync(file, JSON.stringify(legacy), { mode: 0o600 });
      expect(readCache(dir)).toEqual({ ...legacy, version: 3 });
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(legacy);
    }

    const next = '2030-01-01T00:10:00.000Z';
    recordFailure(dir, 'codex', 'A', 'timeout', Date.parse(next));
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      version: 3, updatedAt: next,
      accounts: [{ ...entries[0], lastAttemptAt: next, lastError: { code: 'timeout', at: next } }, entries[1]],
    });
  });
  it('failures keep the last good values and their times', () => {
    recordSuccess(dir, observation(), Date.parse('2030-01-01T00:00:01Z'));
    recordFailure(dir, 'codex', 'A', 'timeout', Date.parse('2030-01-01T00:10:00Z'));
    const entry = findEntry(readCache(dir), 'codex', 'A');
    expect(entry.observation.windows[0].remainingPercent).toBe(40);
    expect(entry).toMatchObject({ observedAt: '2030-01-01T00:00:00.000Z', fetchedAt: '2030-01-01T00:00:01.000Z', lastAttemptAt: '2030-01-01T00:10:00.000Z', lastError: { code: 'timeout', at: '2030-01-01T00:10:00.000Z' } });
    recordFailure(dir, 'antigravity', 'B', 'login_required');
    expect(findEntry(readCache(dir), 'antigravity', 'B')).toMatchObject({ observation: null, observedAt: null });
  });
  it('recovers from a damaged file', () => {
    writeFileSync(path.join(dir, 'latest.json'), '{"version":1,');
    expect(readCache(dir).accounts).toEqual([]);
  });
});

describe('config, token file and pairing', () => {
  const write = (name, content, mode = 0o600) => {
    const file = path.join(dir, name);
    writeFileSync(file, content);
    chmodSync(file, mode);
    return file;
  };
  const load = value => loadConfig(providers, { HOME: dir, QUOTA_COLLECTOR_CONFIG: write('config.json', JSON.stringify(value)) });
  const base = { accounts: { codex: [{ label: 'A' }], antigravity: [{ label: 'one' }, { label: 'two', home: '~/second' }] } };

  it('parses accounts, per-account HOME, and the default and clamped Claude intervals', async () => {
    const config = await load({ ...base, dashboardUrl: `${origin}/some/path`, tokenFile: 'device-token', intervals: { codex: 15, claude: 5 } });
    expect(config.dashboardUrl).toBe(origin);
    expect(config.tokenFile).toBe(path.join(dir, 'device-token'));
    expect(config.accounts.antigravity[1].home).toBe(path.join(dir, 'second'));
    expect(config.intervals).toEqual({ codex: 15, antigravity: 10, claude: 30 });
    expect((await load({ ...base, intervals: { claude: 90 } })).intervals.claude).toBe(90);
    const fallback = await loadConfig(providers, { HOME: dir });
    expect(fallback.dashboardUrl).toBeNull();
    expect(fallback.accounts.codex).toEqual([{ label: '默认账户' }]);
    expect(fallback.intervals.claude).toBe(45);
  });
  it('rejects unsafe or ambiguous configuration', async () => {
    for (const value of [
      { ...base, token }, { ...base, dashboardUrl: origin }, { ...base, dashboardUrl: 'http://quota.example.invalid', tokenFile: 't' },
      { ...base, dashboardUrl: 'https://user:pass@quota.example.invalid', tokenFile: 't' }, { accounts: { other: [] } },
      { accounts: { codex: [{ label: 'A' }, { label: 'B' }] } }, { accounts: { codex: [{ label: 'A', home: '/x' }] } },
      { accounts: { antigravity: [{ label: 'A' }, { label: 'B' }] } }, { accounts: { antigravity: [{ label: 'A' }, { label: 'A', home: '/x' }] } },
      { ...base, intervals: { codex: 1 } }, { ...base, intervals: { antigravity: 60 } },
    ]) await expect(load(value)).rejects.toThrow();
    await expect(loadConfig(providers, { HOME: dir, QUOTA_COLLECTOR_CONFIG: path.join(dir, 'missing.json') })).rejects.toThrow();
  });
  it('refuses a group or world readable token file', async () => {
    for (const mode of [0o640, 0o604, 0o644]) await expect(readToken(write('token', `${token}\n`, mode))).rejects.toMatchObject({ code: 'token_file_permissions' });
    expect(await readToken(write('token', `${token}\n`, 0o400))).toBe(token);
    chmodSync(path.join(dir, 'token'), 0o600);
    await expect(readToken(write('token', 'short'))).rejects.toMatchObject({ code: 'token_file_invalid' });
  });
  it('stores a pairing code as a 0600 token file and keeps existing config keys', async () => {
    const code = `aiq1.${Buffer.from(JSON.stringify({ url: origin, token })).toString('base64url')}`;
    const env = { HOME: dir, QUOTA_COLLECTOR_CONFIG: write('config.json', JSON.stringify(base)) };
    const saved = await pair(`${code}\n`, providers, env);
    expect(statSync(saved.tokenFile).mode & 0o777).toBe(0o600);
    expect(await readToken(saved.tokenFile)).toBe(token);
    expect(readFileSync(saved.configFile, 'utf8')).not.toContain(token);
    const config = await loadConfig(providers, env);
    expect(config).toMatchObject({ dashboardUrl: origin, accounts: { antigravity: [{ label: 'one' }, { label: 'two' }] } });
    expect(() => decodePairingCode('aiq1.bm90LWpzb24')).toThrow();
    expect(() => decodePairingCode(token)).toThrow();
  });
});

describe('collect and push cycle', () => {
  const lines = [];
  const log = (event, fields) => lines.push(`${event} ${JSON.stringify(fields ?? {})}`);
  const config = () => {
    const tokenFile = path.join(dir, 'token');
    writeFileSync(tokenFile, token, { mode: 0o600 });
    return { dashboardUrl: origin, tokenFile, accounts: { codex: [{ label: 'A' }] }, intervals: { codex: 10 } };
  };
  const plugin = (collect, minimumSpacingMinutes = 0) => ({ codex: { collect, minimumSpacingMinutes } });
  const reading = remaining => async () => ({ plan: null, windows: observation(undefined, remaining).windows, resetCredits: null });
  const failing = async () => { throw new CollectError('timeout'); };
  const options = (extra = {}) => ({ log, push: true, signal: new AbortController().signal, sleep: async () => {}, ...extra });
  const bodies = fetch => fetch.mock.calls.filter(c => c[1].method === 'POST' && c[0].endsWith('/api/ext/collect')).map(c => JSON.parse(c[1].body));
  let clock;
  beforeEach(() => { lines.length = 0; clock = Date.parse('2030-01-01T00:00:00Z'); });
  const now = () => clock;

  it('keeps the reading while offline and later pushes it with its real observation time', async () => {
    const offline = vi.fn(async () => { throw new TypeError('offline'); });
    expect(await runOnce(config(), dir, options({ providers: plugin(reading(40)), fetch: offline, now }))).toEqual({ failed: 0, push: 'offline' });
    const observedAt = new Date(clock).toISOString();
    clock += 600000;
    const online = vi.fn(async () => ok());
    // The next read fails: the old reading goes out as old, followed by the newer failure.
    expect(await runOnce(config(), dir, options({ providers: plugin(failing), fetch: online, now }))).toEqual({ failed: 1, push: 'ok' });
    expect(bodies(online)).toEqual([
      { provider: 'codex', account: 'A', observedAt, windows: observation().windows },
      { provider: 'codex', account: 'A', observedAt: new Date(clock).toISOString(), windows: [], error: 'timeout' },
    ]);
    await pushPending(dir, config(), [{ provider: 'codex', account: { label: 'A' } }], options({ fetch: online }));
    expect(bodies(online)).toHaveLength(2);
    expect(lines.join('\n')).not.toContain(token);
    expect(readFileSync(path.join(dir, 'latest.json'), 'utf8')).not.toContain(token);
  });
  it('defers pushing after a long 429 and does not push with an unreadable token', async () => {
    const limited = vi.fn(async () => new Response('{}', { status: 429, headers: { 'Retry-After': '900' } }));
    const state = {}, target = [{ provider: 'codex', account: { label: 'A' } }];
    recordSuccess(dir, observation());
    expect(await pushPending(dir, config(), target, options({ fetch: limited, state, now }))).toEqual({ status: 'rate_limited' });
    clock += 600000;
    await pushPending(dir, config(), target, options({ fetch: limited, state, now }));
    expect(limited).toHaveBeenCalledTimes(1);
    const open = config();
    chmodSync(open.tokenFile, 0o644);
    expect(await pushPending(dir, open, target, options({ fetch: limited, now }))).toEqual({ status: 'unauthorized' });
    expect(limited).toHaveBeenCalledTimes(1);
  });
  it('--no-push only reads the roster, and a missing dashboard never touches the network', async () => {
    const fetch = vi.fn(async () => Response.json({configured:false, accounts:[]}));
    await runOnce(config(), dir, options({ providers: plugin(reading(1)), fetch, push: false }));
    await runOnce({ ...config(), dashboardUrl: null }, dir, options({ providers: plugin(reading(1)), fetch }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe(`${origin}/api/ext/collector-accounts`);
    expect(fetch.mock.calls[0][1].body).toBeUndefined();
  });
  it('respects a provider minimum spacing using the cache timestamp', async () => {
    const collect = vi.fn(reading(5));
    const run = () => runOnce(config(), dir, options({ providers: plugin(collect, 30), push: false, now }));
    await run();
    clock += 29 * 60000;
    await run();
    expect(collect).toHaveBeenCalledTimes(1);
    clock += 60000;
    await run();
    expect(collect).toHaveBeenCalledTimes(2);
    expect(dueIn({ lastAttemptAt: new Date(clock + 3600000).toISOString() }, 30, clock)).toBe(0);
    expect(dueIn({ fetchedAt: new Date(clock).toISOString() }, 30, clock)).toBe(1800000);
  });
  it('honors the configured Claude interval across successful reads, failure and loop restart', async () => {
    const config = { accounts: { claude: [{ label: 'A' }] }, intervals: { claude: 45 } };
    const collect = vi.fn().mockImplementationOnce(reading(5)).mockImplementation(failing);
    const base = options({ providers: { claude: { ...providers.claude, collect } }, push: false, now });
    const run = () => runOnce(config, dir, base);
    await run();
    clock += 44 * 60000;
    await run();
    expect(collect).toHaveBeenCalledTimes(1);
    clock += 60000;
    expect((await run()).failed).toBe(1);
    expect(collect).toHaveBeenCalledTimes(2);
    expect(findEntry(readCache(dir), 'claude', 'A')).toMatchObject({
      observation: { windows: [{ remainingPercent: 5 }] }, lastAttemptAt: new Date(clock).toISOString(), lastError: { code: 'timeout' },
    });
    const retryAt = new Date(clock + 45 * 60000).toISOString();
    const controller = new AbortController();
    const wait = async ms => {
      clock += ms;
      if (collect.mock.calls.length === 3) controller.abort();
    };
    await runLoop(config, dir, { ...base, signal: controller.signal, wait });
    expect(collect).toHaveBeenCalledTimes(3);
    expect(findEntry(readCache(dir), 'claude', 'A').lastAttemptAt).toBe(retryAt);
  });
  it('loops on the configured interval, survives failures and stops on abort', async () => {
    const controller = new AbortController(), waits = [];
    const collect = vi.fn().mockImplementationOnce(reading(5)).mockImplementation(failing);
    const wait = async ms => {
      waits.push(ms);
      clock += ms;
      if (waits.length === 3) controller.abort();
    };
    await runLoop({ ...config(), dashboardUrl: null }, dir, options({ providers: plugin(collect), push: false, signal: controller.signal, wait, now }));
    expect(collect).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([600000, 600000, 600000]);
    expect(findEntry(readCache(dir), 'codex', 'A').observation.windows[0].remainingPercent).toBe(5);
  });
});
