// The collector seeds its local accounts into the real Worker before relying on the dashboard roster.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import worker from '../../worker/index';
import { handleApi } from '../../server/api';
import { collectorCardId } from '../../server/collector-accounts';
import { overview } from '../../server/db';
import { database } from '../unit/fake-d1';
import { providers } from '../../collector/providers/index.mjs';
import { runLoop, runOnce } from '../../collector/lib/runner.mjs';

const origin = 'https://quota.example.invalid';
const env = { AUTH_MODE: 'access', CF_ACCESS_TEAM_DOMAIN: 'synthetic.cloudflareaccess.com', CF_ACCESS_AUD: 'synthetic', OWNER_EMAIL: 'synthetic@example.invalid' };
const reading = { windows: [{ id: 'gemini_weekly', label: 'Gemini', remainingPercent: 42, resetsAt: null, state: 'ok' }] };
const windows = {
  codex: [{ id: 'weekly', label: '周', remainingPercent: 50, resetsAt: null, state: 'ok' }],
  claude: [{ id: 'five_hour', label: '5 小时', remainingPercent: 60, resetsAt: null, state: 'ok' }],
  antigravity: reading.windows,
};
const local = { codex: [{ label: '示例账户' }], claude: [{ label: '示例账户' }], antigravity: [{ label: 'Google 账号演示' }] };

let dir, calls, lines, plugins;
const settings = async body => handleApi(new Request(`${origin}/api/collector-accounts`, body === undefined ? {} : {
  method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}), env);
const listed = async () => (await (await settings()).json()).accounts;
const device = (url, init) => worker.fetch(new Request(url, init), env);
const config = accounts => ({ dashboardUrl: origin, tokenFile: path.join(dir, 'token'), accounts, intervals: { codex: 10, antigravity: 10, claude: 45 } });
const collected = () => calls.splice(0).sort();
const once = (accounts, overrides = {}) => runOnce(config(accounts), path.join(dir, 'state'), {
  providers: plugins, push: true, fetch: device, log: (event, fields) => lines.push(JSON.stringify([event, fields])), env: { HOME: dir, PATH: dir },
  force: true, sleep: async () => {}, ...overrides,
});

beforeEach(async () => {
  env.DB = database();
  dir = mkdtempSync(path.join(os.tmpdir(), 'quota-seed-'));
  calls = [];
  lines = [];
  // Zero spacing so every run reads every target; Claude's 30-minute rule is covered elsewhere.
  plugins = Object.fromEntries(Object.entries(providers).map(([name, plugin]) => [name, { ...plugin, minimumSpacingMinutes: 0,
    collect: vi.fn(async ({ account }) => {
      calls.push(`${name}:${account.label}:${account.home ?? 'primary'}`);
      return { windows: windows[name] };
    }) }]));
  const paired = await handleApi(new Request(`${origin}/api/extension`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'pair', name: 'Synthetic' }) }), env);
  const { code } = await paired.json();
  writeFileSync(path.join(dir, 'token'), JSON.parse(Buffer.from(code.slice(5), 'base64url').toString()).token, { mode: 0o600 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('seeding the dashboard roster from local config', () => {
  it('registers three local accounts on an empty dashboard and keeps them after a Settings add', async () => {
    expect(await listed()).toEqual([]);
    expect(await once(local)).toEqual({ failed: 0, push: 'ok' });
    expect(collected()).toEqual(['antigravity:Google 账号演示:primary', 'claude:示例账户:primary', 'codex:示例账户:primary']);
    const accounts = await listed();
    expect(accounts.map(a => [a.provider, a.label, a.home, a.enabled])).toEqual([
      ['codex', '示例账户', null, true], ['claude', '示例账户', null, true], ['antigravity', 'Google 账号演示', null, true],
    ]);
    // Cards keep their (provider, label) ids, so the existing cards are reused.
    const cards = await overview(env.DB);
    for (const a of accounts) {
      expect(a.id).toBe(await collectorCardId(a.provider, a.label));
      expect(cards.find(c => c.id === a.id)?.snapshot?.source).toBe('collector');
    }

    mkdirSync(path.join(dir, '.agy-demo2'));
    expect((await settings({ action: 'add', provider: 'antigravity', label: 'Google 账号演示 2', home: '~/.agy-demo2' })).status).toBe(201);
    expect(await once(local)).toEqual({ failed: 0, push: 'ok' });
    expect(collected()).toEqual(['antigravity:Google 账号演示 2:' + path.join(dir, '.agy-demo2'), 'antigravity:Google 账号演示:primary', 'claude:示例账户:primary', 'codex:示例账户:primary']);
    expect((await listed()).map(a => a.label)).toEqual(['示例账户', '示例账户', 'Google 账号演示', 'Google 账号演示 2']);
    expect(lines.join('\n')).not.toMatch(/@|S{43}/);
  });

  it('keeps Settings edits: no re-enable, no HOME overwrite, no auto-restore of a removed label', async () => {
    await once(local);
    collected();
    const [codex, claude, agy] = await listed();
    for (const [action, id] of [['disable', codex.id], ['remove', claude.id], ['remove', agy.id]]) expect((await settings({ action, id })).status).toBe(200);
    mkdirSync(path.join(dir, '.agy-moved'));
    expect((await settings({ action: 'add', provider: 'antigravity', label: 'Google 账号演示', home: '~/.agy-moved' })).status).toBe(200);
    expect(await once(local)).toEqual({ failed: 0, push: 'ok' });
    // Disabled Codex and removed Claude stay out, although both remain in the local config.
    expect(collected()).toEqual(['antigravity:Google 账号演示:' + path.join(dir, '.agy-moved')]);
    expect((await listed()).map(a => [a.provider, a.home, a.enabled])).toEqual([['codex', null, false], ['antigravity', '~/.agy-moved', true]]);
    expect(lines.some(line => line.includes('"result":"removed"'))).toBe(true);
    const rows = (await env.DB.prepare('SELECT COUNT(*) AS n FROM collector_accounts').first()).n;
    await once(local);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM collector_accounts').first()).n).toBe(rows);
    // The private roster cache remembers the acknowledged labels, so a cached-only read agrees.
    const cache = readFileSync(path.join(dir, 'state', 'collector-accounts.json'), 'utf8');
    expect(JSON.parse(cache)).toMatchObject({ version: 2, configured: true });
    expect(cache).not.toMatch(/@|S{43}/);
  });

  it('merges the remaining local accounts when Settings got the first entry before the collector seeded', async () => {
    mkdirSync(path.join(dir, '.agy-demo2'));
    expect((await settings({ action: 'add', provider: 'antigravity', label: 'Google 账号演示 2', home: '~/.agy-demo2' })).status).toBe(201);
    const roster = await (await device(`${origin}/api/ext/collector-accounts`, { headers: { Authorization: `Bearer ${readFileSync(path.join(dir, 'token'), 'utf8')}` } })).json();
    expect(roster.configured).toBe(true);
    expect(await once(local)).toEqual({ failed: 0, push: 'ok' });
    expect(collected()).toHaveLength(4);
    expect((await listed()).map(a => a.label)).toEqual(['Google 账号演示 2', '示例账户', '示例账户', 'Google 账号演示']);
  });

  it('fails open: a failed seed never narrows collection to a roster missing local accounts', async () => {
    mkdirSync(path.join(dir, '.agy-demo2'));
    await settings({ action: 'add', provider: 'antigravity', label: 'Google 账号演示 2', home: '~/.agy-demo2' });
    const broken = async (url, init) => init?.method === 'POST' && url.endsWith('/collector-accounts') ? new Response(null, { status: 503 }) : device(url, init);
    expect(await once(local, { fetch: broken })).toEqual({ failed: 0, push: 'ok' });
    expect(collected()).toHaveLength(4);
    expect(lines.some(line => line.includes('collector_seed_failed'))).toBe(true);
    // Offline after that: the cached roster plus the still unregistered local accounts.
    expect(await once(local, { fetch: async () => { throw new TypeError('offline'); } })).toEqual({ failed: 0, push: 'offline' });
    expect(collected()).toHaveLength(4);
    // --no-push never seeds, and still keeps unregistered local accounts.
    expect(await once(local, { push: false })).toEqual({ failed: 0, push: 'disabled' });
    expect(collected()).toHaveLength(4);
    expect((await listed()).map(a => a.label)).toEqual(['Google 账号演示 2']);
    // The next pushing run seeds them.
    await once(local);
    expect((await listed()).map(a => a.label)).toEqual(['Google 账号演示 2', '示例账户', '示例账户', 'Google 账号演示']);
  });

  it('keeps collecting a local account the card cap refused, without deleting rows', async () => {
    for (let n = 0; n < 15; n++) await settings({ action: 'add', provider: 'antigravity', label: `A${n}`, home: `~/agy-${n}` });
    await once(local, { providers: { codex: plugins.codex, claude: plugins.claude }, provider: undefined });
    expect(collected()).toEqual(['claude:示例账户:primary', 'codex:示例账户:primary']);
    expect(lines.some(line => line.includes('collector_card_limit'))).toBe(true);
    expect(await listed()).toHaveLength(16);
  });

  it('collects a Settings primary-HOME Antigravity account with the primary HOME and rejects a roster with two', async () => {
    expect((await settings({ action: 'add', provider: 'antigravity', label: 'Google 账号演示' })).status).toBe(201);
    expect(await once({})).toEqual({ failed: 0, push: 'ok' });
    expect(collected()).toEqual(['antigravity:Google 账号演示:primary']);
    const account = { provider: 'antigravity', home: null, enabled: true };
    const two = async () => Response.json({ configured: true, accounts: [{ ...account, label: 'P1' }, { ...account, label: 'P2' }] });
    rmSync(path.join(dir, 'state'), { recursive: true });
    await once({ antigravity: [{ label: 'local' }] }, { fetch: two, push: false });
    expect(collected()).toEqual(['antigravity:local:primary']);
    expect(lines.some(line => line.includes('collector_roster_unavailable'))).toBe(true);
  });

  it('seeds at the start of a loop before collecting and then only pulls', async () => {
    const signal = new AbortController(), fetch = vi.fn(device);
    let time = Date.now();
    const wait = vi.fn(async ms => { time += ms; if (wait.mock.calls.length === 2) signal.abort(); });
    await runLoop(config(local), path.join(dir, 'state'), { providers: plugins, push: true, fetch, log: () => {}, env: { HOME: dir, PATH: dir }, signal: signal.signal, wait, now: () => time });
    const roster = fetch.mock.calls.filter(([url]) => url.endsWith('/collector-accounts')).map(([, init]) => init?.method ?? 'GET');
    expect(roster).toEqual(['POST', 'GET']);
    expect((await listed()).map(a => a.label)).toEqual(['示例账户', '示例账户', 'Google 账号演示']);
  });
});
