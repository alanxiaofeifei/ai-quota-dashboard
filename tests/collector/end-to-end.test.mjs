// The real collector into the real Worker through an in-process fetch adapter: no sockets at all.
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import worker from '../../worker/index';
import { handleApi } from '../../server/api';
import { extensionSummary } from '../../server/extension';
import { overview } from '../../server/db';
import { database } from '../unit/fake-d1';
import { collectorErrors, collectorProviders, collectorTargets, MAX_MORE_EXPIRIES, MAX_RESET_CREDITS, parseCollect, STALE_RETENTION_MS } from '../../shared/collector';
import { errorCodes, maxMoreExpiries, maxResetCredits, staleRetentionMs, wireBody } from '../../collector/lib/schema.mjs';
import { providers } from '../../collector/providers/index.mjs';
import { parseRateLimits } from '../../collector/providers/codex.mjs';
import { parseUsage } from '../../collector/providers/antigravity.mjs';
import { parseStream } from '../../collector/providers/claude.mjs';
import { runOnce } from '../../collector/lib/runner.mjs';
import { readCache } from '../../collector/lib/cache.mjs';

const fixture = name => JSON.parse(readFileSync(new URL(`../../fixtures/collector/${name}`, import.meta.url), 'utf8'));
const readings = {
  codex: () => parseRateLimits(fixture('codex-rate-limits.json')),
  antigravity: () => parseUsage(fixture('antigravity-usage.json').join('\n')),
  claude: () => parseStream(readFileSync(new URL('../../fixtures/collector/claude-extra.jsonl', import.meta.url), 'utf8')),
};

describe('collector and server share one contract', () => {
  it('has matching providers, error codes, limits and window ids', () => {
    expect(Object.keys(providers).sort()).toEqual([...collectorProviders].sort());
    expect(errorCodes).toEqual([...collectorErrors]);
    expect(maxResetCredits).toBe(MAX_RESET_CREDITS);
    expect(maxMoreExpiries).toBe(MAX_MORE_EXPIRIES);
    expect(staleRetentionMs).toBe(STALE_RETENTION_MS);
    for (const [provider, read] of Object.entries(readings)) expect(read().windows.map(w => w.id).sort()).toEqual(Object.keys(collectorTargets[provider].windows).sort());
    expect(collectorTargets.claude.staleAfter).toBe(7200);
    for (const name of ['codex', 'antigravity']) expect(collectorTargets[name].staleAfter).toBeGreaterThanOrEqual(providers[name].maxIntervalMinutes * 120);
  });
  it('every parsed reading and error body passes server validation', () => {
    for (const [provider, read] of Object.entries(readings)) {
      const observation = { provider, account: 'A', observedAt: new Date().toISOString(), ...read() };
      expect(() => parseCollect(wireBody(observation))).not.toThrow();
    }
    for (const error of errorCodes) expect(parseCollect(wireBody({ provider: 'codex', account: 'A', observedAt: new Date().toISOString(), windows: [], error })).error).toBe(error);
  });
});

describe('end to end in process', () => {
  const env = { AUTH_MODE: 'access', CF_ACCESS_TEAM_DOMAIN: 'synthetic.cloudflareaccess.com', CF_ACCESS_AUD: 'synthetic', OWNER_EMAIL: 'synthetic@example.invalid' };
  const origin = 'https://quota.example.invalid', seen = [];
  let dir;
  const adapter = async (url, init) => {
    const request = new Request(url, init);
    seen.push(request.headers);
    return worker.fetch(request, env);
  };
  beforeAll(() => {
    env.DB = database();
    dir = mkdtempSync(path.join(os.tmpdir(), 'quota-e2e-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('creates separate Antigravity accounts and Claude and Codex cards, then reports the isolated login failure', async () => {
    const paired = await handleApi(new Request(`${origin}/api/extension`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'pair', name: 'Synthetic' }) }), env);
    const { code } = await paired.json();
    const { token } = JSON.parse(Buffer.from(code.slice(5), 'base64url').toString());
    const tokenFile = path.join(dir, 'token');
    writeFileSync(tokenFile, token, { mode: 0o600 });
    const secondary = path.join(dir, 'second'), state = path.join(dir, 'state');
    mkdirSync(secondary);
    const usage = fixture('antigravity-usage.json').join('\n');
    writeFileSync(path.join(dir, 'agy'), `#!${process.execPath}
const fs = require('node:fs');
const assert = require('node:assert/strict');
const home = process.env.HOME;
const isolated = home === ${JSON.stringify(secondary)};
assert.ok(isolated || home === ${JSON.stringify(dir)});
assert.deepEqual(Object.keys(process.env).sort(), isolated ? ['HOME', 'PATH'] : ['HOME', 'PATH', 'XDG_CONFIG_HOME']);
assert.deepEqual(process.argv.slice(2), ['--print', '/usage']);
assert.equal(fs.readFileSync(0, 'utf8'), '');
if (isolated && fs.existsSync(home + '/signed-out')) {
  console.error('Authentication required (synthetic diagnostic)');
  setInterval(() => {}, 1000);
} else {
  const usage = ${JSON.stringify(usage)};
  console.log(isolated ? usage.replace('61%', '17%') : usage);
}
`, { mode: 0o700 });
    const plugins = { ...providers, codex: { ...providers.codex, collect: readings.codex }, claude: { ...providers.claude, collect: readings.claude } };
    const config = { dashboardUrl: origin, tokenFile, accounts: { codex: [{ label: 'A' }], antigravity: [{ label: 'A' }, { label: 'B', home: secondary }], claude: [{ label: 'A' }] }, intervals: { codex: 10, antigravity: 10, claude: 45 } };
    const childEnv = { HOME: dir, PATH: dir, XDG_CONFIG_HOME: '/synthetic-xdg', SYNTHETIC_UNRELATED_SECRET: 'synthetic-secret' };
    const options = { providers: plugins, push: true, fetch: adapter, log: () => {}, env: childEnv, signal: new AbortController().signal };
    const result = await runOnce(config, state, options);
    expect(result).toEqual({ failed: 0, push: 'ok' });
    // A server-side client: no browser Origin, which the ext guard requires.
    expect(seen).toHaveLength(4);
    expect(seen.every(headers => headers.get('Origin') === null)).toBe(true);
    const cards = await overview(env.DB);
    expect(cards.map(c => c.type).sort()).toEqual(['antigravity', 'antigravity', 'chatgpt', 'claude']);
    expect(cards.find(c => c.type === 'chatgpt').snapshot.items.map(i => i.amount)).toEqual([75, 41]);
    const accountA = cards.find(c => c.type === 'antigravity' && c.accountLabel === 'A');
    const accountB = cards.find(c => c.type === 'antigravity' && c.accountLabel === 'B');
    expect(accountA.id).not.toBe(accountB.id);
    expect(accountA.snapshot.items[0].amount).toBe(61);
    expect(accountB.snapshot.items[0].amount).toBe(17);
    expect(readCache(state).accounts.filter(e => e.provider === 'antigravity').map(e => [e.account, e.observation.windows[0].remainingPercent])).toEqual([['A', 61], ['B', 17]]);

    writeFileSync(path.join(secondary, 'signed-out'), '');
    expect(await runOnce({ ...config, accounts: { antigravity: config.accounts.antigravity } }, state, options)).toEqual({ failed: 1, push: 'ok' });
    const summary = (await extensionSummary(env.DB)).providers;
    expect(summary.find(row => row.id === accountA.id)).toMatchObject({ status: 'ok', reason: null });
    expect(summary.find(row => row.id === accountB.id)).toMatchObject({ status: 'login_required', reason: 'login_required', last_sync_at: accountB.snapshot.observedAt, primary: { value: 17 } });
    expect(JSON.stringify({ summary, cache: readCache(state) })).not.toMatch(/signed-out|synthetic diagnostic|synthetic-secret/);
  });
});
