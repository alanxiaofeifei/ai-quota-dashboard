// The real collector over real (loopback) HTTP into the Worker, with synthetic CLI readings.
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import worker from '../../worker/index';
import { handleApi } from '../../server/api';
import { overview } from '../../server/db';
import { database } from '../unit/fake-d1';
import { collectorErrors, collectorProviders, collectorTargets, MAX_RESET_CREDITS, parseCollect } from '../../shared/collector';
import { errorCodes, maxResetCredits, wireBody } from '../../collector/lib/schema.mjs';
import { providers, reservedProviders } from '../../collector/providers/index.mjs';
import { parseRateLimits } from '../../collector/providers/codex.mjs';
import { parseUsage } from '../../collector/providers/antigravity.mjs';
import { runOnce } from '../../collector/lib/runner.mjs';

// Captured before the shared setup stubs fetch: only loopback is ever contacted.
const realFetch = globalThis.fetch;
const fixture = name => JSON.parse(readFileSync(new URL(`../../fixtures/collector/${name}`, import.meta.url), 'utf8'));
const readings = {
  codex: () => parseRateLimits(fixture('codex-rate-limits.json')),
  antigravity: () => parseUsage(fixture('antigravity-usage.json').join('\n')),
};

describe('collector and server share one contract', () => {
  it('has matching providers, error codes, limits and window ids', () => {
    expect([...Object.keys(providers), ...reservedProviders].sort()).toEqual([...collectorProviders].sort());
    expect(errorCodes).toEqual([...collectorErrors]);
    expect(maxResetCredits).toBe(MAX_RESET_CREDITS);
    for (const [provider, read] of Object.entries(readings)) expect(read().windows.map(w => w.id).sort()).toEqual(Object.keys(collectorTargets[provider].windows).sort());
    // Staleness leaves room for at least two of the longest allowed intervals.
    for (const [name, plugin] of Object.entries(providers)) expect(collectorTargets[name].staleAfter).toBeGreaterThanOrEqual(plugin.maxIntervalMinutes * 120);
  });
  it('every parsed reading and error body passes server validation', () => {
    for (const [provider, read] of Object.entries(readings)) {
      const observation = { provider, account: 'A', observedAt: new Date().toISOString(), ...read() };
      expect(() => parseCollect(wireBody(observation))).not.toThrow();
    }
    for (const error of errorCodes) expect(parseCollect(wireBody({ provider: 'codex', account: 'A', observedAt: new Date().toISOString(), windows: [], error })).error).toBe(error);
  });
});

describe('end to end over loopback', () => {
  const env = { AUTH_MODE: 'access', CF_ACCESS_TEAM_DOMAIN: 'synthetic.cloudflareaccess.com', CF_ACCESS_AUD: 'synthetic', OWNER_EMAIL: 'synthetic@example.invalid' };
  const seen = [];
  let server, origin, dir;
  beforeAll(async () => {
    env.DB = database();
    dir = mkdtempSync(path.join(os.tmpdir(), 'quota-e2e-'));
    server = http.createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      seen.push(request.headers);
      const result = await worker.fetch(new Request(`${origin}${request.url}`, { method: request.method, headers: request.headers, body: chunks.length ? Buffer.concat(chunks) : undefined }), env);
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(Buffer.from(await result.arrayBuffer()));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates both cards from one --once cycle', async () => {
    const paired = await handleApi(new Request(`${origin}/api/extension`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'pair', name: 'Synthetic' }) }), env);
    const { code } = await paired.json();
    const { token } = JSON.parse(Buffer.from(code.slice(5), 'base64url').toString());
    const tokenFile = path.join(dir, 'token');
    writeFileSync(tokenFile, token, { mode: 0o600 });
    const fake = Object.fromEntries(Object.entries(providers).map(([name, plugin]) => [name, { ...plugin, collect: async () => readings[name]() }]));
    const config = { dashboardUrl: origin, tokenFile, accounts: { codex: [{ label: 'A' }], antigravity: [{ label: 'A' }] }, intervals: { codex: 10, antigravity: 10 } };
    const result = await runOnce(config, path.join(dir, 'state'), { providers: fake, push: true, fetch: realFetch, log: () => {}, signal: new AbortController().signal });
    expect(result).toEqual({ failed: 0, push: 'ok' });
    // A server-side client: no browser Origin, which the ext guard requires.
    expect(seen.every(headers => headers.origin === undefined)).toBe(true);
    const cards = await overview(env.DB);
    expect(cards.map(c => c.type).sort()).toEqual(['antigravity', 'chatgpt']);
    expect(cards.find(c => c.type === 'chatgpt').snapshot.items.map(i => i.amount)).toEqual([75, 41]);
    expect(JSON.stringify(cards)).not.toMatch(/SYNTHETIC-/);
  });
});
