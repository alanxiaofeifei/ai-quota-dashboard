import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { database } from './fake-d1';
import { handleApi } from '../../server/api';
import { overview } from '../../server/db';
import { collectorCardId } from '../../server/collector';
import { extensionSummary, syncConfig } from '../../server/extension';
import { cardState, type Provider } from '../../shared/contracts';
import { MAX_COLLECTOR_CARDS, parseCollect, RESET_CREDIT_EXPIRY_WARNING_MS, resetCreditView, type ResetCredit } from '../../shared/collector';
import { syncAlerts, VALUE_REGEX, type SyncSource } from '../../shared/extension';
import { demoProviders } from '../../server/demo';
import { CollectorErrorMessage, CollectorWindows, ResetCreditsRow } from '../../web/src/CollectorCard';
import worker, { type Env } from '../../worker/index';

const env = (): Env => ({ AUTH_MODE: 'access', CF_ACCESS_TEAM_DOMAIN: 'synthetic.cloudflareaccess.com', CF_ACCESS_AUD: 'synthetic-audience', OWNER_EMAIL: 'synthetic@example.invalid', DB: database(), ASSETS: {} as Fetcher });
const operator = (path: string, body: unknown) => new Request(`https://quota.test${path}`, { method: 'POST', headers: { Origin: 'https://quota.test', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
// The collector sends no Origin header.
const ext = (path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) => new Request(`https://quota.test/api/ext/${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
async function pair(e: Env) {
 const r = await handleApi(operator('/api/extension', { action: 'pair', name: 'Synthetic collector' }), e);
 const { code } = await r.json() as { code: string };
 return JSON.parse(atob(code.slice(5).replace(/-/g, '+').replace(/_/g, '/'))).token as string;
}
const iso = (offset = 0) => new Date(Date.now() + offset).toISOString();
const win = (id: string, remainingPercent: number | null, state = 'ok', resetsAt: string | null = iso(3600000)) => ({ id, label: id, remainingPercent, resetsAt, state });
const credit = (expiresAt: string | null, status: ResetCredit['status'] = 'available') => ({ title: 'Synthetic credit', status, grantedAt: iso(-86400000), expiresAt });
const codex = (changes: Record<string, unknown> = {}) => ({ provider: 'codex', account: 'Synthetic A', observedAt: iso(), plan: 'pro', windows: [win('five_hour', 75), win('weekly', 41)], resetCredits: { availableCount: 1, credits: [credit(iso(40 * 3600000))] }, ...changes });
const antigravity = (changes: Record<string, unknown> = {}) => ({ provider: 'antigravity', account: 'Synthetic A', observedAt: iso(), windows: [win('gemini_weekly', 61), win('gemini_five_hour', 100), win('claude_gpt_weekly', 0), win('claude_gpt_five_hour', null, 'disabled', null)], ...changes });
const send = (e: Env, token: string, body: unknown) => worker.fetch(ext('collect', token, body), e);
const failure = (changes: Record<string, unknown> = {}) => ({ provider: 'codex', account: 'Synthetic A', observedAt: iso(), windows: [], error: 'timeout', ...changes });

describe('POST /api/ext/collect guards', () => {
 it('uses the device token only, with the same origin, content-type, size, JSON, mode and rate guards', async () => {
  const e = env(), token = await pair(e), body = codex();
  expect((await worker.fetch(ext('collect', undefined, body), e)).status).toBe(401);
  expect((await send(e, 'x'.repeat(43), body)).status).toBe(401);
  expect((await worker.fetch(ext('collect', undefined, body, { 'Cf-Access-Jwt-Assertion': 'synthetic.jwt.value' }), e)).status).toBe(401);
  expect((await worker.fetch(ext('collect', token, body, { Origin: 'https://evil.invalid' }), e)).status).toBe(403);
  expect((await worker.fetch(ext('collect', token, body, { 'Content-Type': 'text/plain' }), e)).status).toBe(415);
  expect((await send(e, token, 'x'.repeat(32769))).status).toBe(413);
  expect((await send(e, token, '{')).status).toBe(400);
  expect((await worker.fetch(ext('collect', token), e)).status).toBe(404);
  expect((await worker.fetch(ext('collect', token, body), { ...e, AUTH_MODE: 'demo' })).status).toBe(401);
  expect((await worker.fetch(ext('collect', token, body), { ...e, AUTH_MODE: undefined })).status).toBe(503);
  expect(await overview(e.DB)).toEqual([]);
  expect((await worker.fetch(new Request('https://quota.test/api/overview', { headers: { Authorization: `Bearer ${token}` } }), e)).status).toBe(401);
  await e.DB.prepare('INSERT INTO auth_rate(id,hits,reset_at) SELECT ?||id,120,? FROM devices WHERE true ON CONFLICT(id) DO UPDATE SET hits=120,reset_at=excluded.reset_at').bind('ext:', Date.now() + 60000).run();
  const limited = await send(e, token, body);
  expect(limited.status).toBe(429);
  expect(limited.headers.get('Retry-After')).toBe('60');
  const { id } = (await e.DB.prepare('SELECT id FROM devices').first<{ id: string }>())!;
  await handleApi(operator('/api/extension', { action: 'revoke', id }), e);
  expect((await send(e, token, body)).status).toBe(401);
  expect(fetch).not.toHaveBeenCalled();
 });
 it('rejects anything outside the schema without echoing it or storing it', async () => {
  const e = env(), token = await pair(e), secret = 'SYNTHETIC_PRIVATE_VALUE';
  const w = win('weekly', 1);
  const bad: unknown[] = [
   codex({ extra: secret }), codex({ provider: 'openai' }), codex({ account: '' }), codex({ account: 'a'.repeat(81) }), codex({ account: 'a\nb' }),
   codex({ observedAt: '2030-01-01' }), codex({ observedAt: '1h' }), codex({ observedAt: '2026-02-30T00:00:00Z' }), codex({ observedAt: iso(120000) }),
   codex({ windows: [] }), codex({ windows: Array(9).fill(w) }), codex({ windows: [w, w] }), codex({ windows: [win('gemini_weekly', 1)] }), codex({ windows: [win('toString', 1)] }),
   codex({ windows: [{ ...w, id2: secret }] }), codex({ windows: [win('weekly', 101)] }), codex({ windows: [win('weekly', -1)] }), codex({ windows: [{ ...w, remainingPercent: '5' }] }),
   codex({ windows: [win('weekly', null)] }), codex({ windows: [win('weekly', 0, 'disabled')] }), codex({ windows: [win('weekly', null, 'unknown')] }), codex({ windows: [{ ...w, resetsAt: '2h' }] }),
   codex({ plan: '<script>' }), codex({ resetCredits: { availableCount: -1, credits: [] } }), codex({ resetCredits: { availableCount: 1, credits: Array(21).fill(credit(null)) } }),
   codex({ resetCredits: { availableCount: 1, credits: [{ ...credit(null), id: secret }] } }), codex({ resetCredits: { availableCount: 1, credits: [{ ...credit(null), status: secret }] } }),
   failure({ error: secret }), failure({ windows: [w] }), failure({ plan: 'pro' }),
  ];
  for (const body of bad) {
   const r = await send(e, token, body);
   expect(r.status, JSON.stringify(body)).toBe(400);
   expect(await r.text()).not.toContain(secret);
  }
  expect(await overview(e.DB)).toEqual([]);
 });
});

describe('collector cards', () => {
 it('shows four Claude windows on a dedicated card and includes them in the device summary', async () => {
  const e = env(), token = await pair(e), account = 'Synthetic Claude', observedAt = iso();
  const windows = [win('five_hour', 0), win('weekly', 54), win('weekly_opus', 38.5), win('weekly_sonnet', 72)];
  const body = { provider: 'claude', account, observedAt, windows };
  expect((await handleApi(operator('/api/providers', { type: 'claude', accountLabel: account }), e)).status).toBe(201);
  const manualId = (await overview(e.DB))[0].id;
  expect((await handleApi(operator(`/api/providers/${manualId}/manual`, { items: [{ id: 'weekly_percent', unit: 'percent', amount: 15 }] }), e)).status).toBe(200);
  expect((await send(e, token, body)).status).toBe(200);
  for (const invalid of [
   { ...body, provider: 'codex' }, { ...body, windows: [win('seven_day_opus', 80)] },
   { ...body, windows: [win('weekly_opus', 101)] }, { ...body, windows: [win('weekly_sonnet', 0, 'unknown')] },
  ]) expect((await send(e, token, invalid)).status).toBe(400);
  const cards = await overview(e.DB), id = await collectorCardId('claude', account);
  const card = cards.find(p => p.id === id)!;
  expect(cards).toHaveLength(2);
  expect(cards.find(p => p.id === manualId)).toMatchObject({ source: 'manual', snapshot: { items: [{ amount: 15 }] } });
  const sources = (await syncConfig(e.DB)).sources;
  expect(sources.map(s => s.providerId)).toEqual([manualId]);
  expect(card).toMatchObject({ type: 'claude', label: 'Claude Code', source: 'collector', snapshot: { staleAfter: 7200 } });
  const response = await worker.fetch(ext('summary', token), e);
  const summary = await response.json() as {providers: {id: string}[]};
  expect(response.status).toBe(200);
  const keys = [['five_hour', '5 小时', 0], ['weekly', '周额度', 54], ['weekly_opus', 'Opus · 周额度', 38.5], ['weekly_sonnet', 'Sonnet · 周额度', 72]];
  expect(summary.providers.find(row => row.id === id)).toMatchObject({ windows: keys.map(([id, label, remainingPercent]) => ({ id, label, remainingPercent, state: 'ok' })) });
  expect(summary.providers.find(row => row.id === manualId)).not.toHaveProperty('windows');
  const markup = renderToStaticMarkup(createElement(CollectorWindows, { items: card.snapshot!.items, locale: 'zh-CN', now: Date.now() }));
  for (const text of ['Opus · 周额度', 'Sonnet · 周额度', '剩余 38.5%', '剩余 0%']) expect(markup).toContain(text);
 });

 it('projects sorted summary alerts and collector identity without internals', async () => {
  const e = env(), token = await pair(e), now = Date.now();
  const account = 'Synthetic alerts', observedAt = new Date(now - 1000).toISOString();
  const resetsAt = new Date(now + 3600000).toISOString();
  const expiresAt = new Date(now + 23 * 3600000).toISOString();
  expect((await send(e, token, codex({ account, observedAt, windows: [win('weekly', 0, 'ok', resetsAt), win('five_hour', 20, 'ok', resetsAt)],
   resetCredits: {availableCount: 1, credits: [credit(expiresAt)]} }))).status).toBe(200);
  expect((await send(e, token, failure({ provider: 'claude', error: 'login_required' }))).status).toBe(200);
  const id = await collectorCardId('codex', account);
  const response = await worker.fetch(ext('summary', token), e);
  expect(response.status).toBe(200);
  const summary = await response.json() as Awaited<ReturnType<typeof extensionSummary>>;
  expect(summary.providers.find(p => p.id === id)).toMatchObject({collectorProvider: 'codex', source: 'collector'});
  expect(summary.providers.find(p => p.collectorProvider === 'claude')).toMatchObject({source: null, status: 'login_required'});
  expect(summary.alerts).toEqual([
   {id: `credits_expiring:${id}`, severity: 'critical', provider: 'codex', account, message: '重置券即将过期', resetsAt: expiresAt},
   {id: `limit_reached:${id}:weekly`, severity: 'critical', provider: 'codex', account, window: 'weekly', message: '额度已用尽', resetsAt},
   {id: expect.stringMatching(/^login_required:/), severity: 'critical', provider: 'claude', account: 'Synthetic A', message: '需要登录'},
   {id: `near_limit:${id}:five_hour`, severity: 'warning', provider: 'codex', account, window: 'five_hour', message: '额度偏低 · 剩余 20%', resetsAt},
  ]);
  const later = await extensionSummary(e.DB, now + 7200001);
  expect(later.alerts.find(a => a.id === `collector_offline:${id}`)).toMatchObject({severity: 'critical'});
  expect(later.alerts.find(a => a.id === `collector_stale:${id}`)).toMatchObject({severity: 'warning'});
 });

 it('shows actionable login guidance on the Antigravity card', () => {
  const collector = { provider: 'antigravity' as const, account: 'Synthetic B', error: 'login_required' as const, attemptAt: iso() };
  const markup = renderToStaticMarkup(createElement(CollectorErrorMessage, { collector, hasSnapshot: true, locale: 'zh-CN' }));
  for (const text of ['需要登录', '用该账户配置的 HOME 运行 agy', '保留上次成功记录']) expect(markup).toContain(text);
 });

 it('creates one card per provider and account, with stable ids and remaining percentages', async () => {
  const e = env(), token = await pair(e);
  for (const body of [codex(), codex({ account: 'Synthetic B' }), antigravity(), codex({ provider: 'claude', plan: undefined, resetCredits: undefined })]) expect((await send(e, token, body)).status).toBe(200);
  expect((await send(e, token, codex())).status).toBe(200);
  const providers = await overview(e.DB);
  expect(providers.map(p => [p.type, p.label, p.accountLabel, p.source]).sort()).toEqual([
   ['antigravity', 'Antigravity', 'Synthetic A', 'collector'], ['chatgpt', 'Codex', 'Synthetic A', 'collector'], ['chatgpt', 'Codex', 'Synthetic B', 'collector'], ['claude', 'Claude Code', 'Synthetic A', 'collector'],
  ]);
  const card = providers.find(p => p.id === providers.find(p => p.type === 'antigravity')!.id)!;
  expect(card.id).toBe(await collectorCardId('antigravity', 'Synthetic A'));
  expect(card.id).toMatch(/^[a-f0-9-]{36}$/);
  expect(card.snapshot!.items.map(i => [i.id, i.amount, i.unit, i.state ?? 'ok'])).toEqual([
   ['gemini_weekly', 61, 'percent', 'ok'], ['gemini_five_hour', 100, 'percent', 'ok'], ['claude_gpt_weekly', 0, 'percent', 'ok'], ['claude_gpt_five_hour', null, 'percent', 'disabled'],
  ]);
  const first = providers.find(p => p.type === 'chatgpt' && p.accountLabel === 'Synthetic A')!;
  expect(first.snapshot!.items.map(i => i.id)).toEqual(['five_hour_percent', 'weekly_percent']);
  expect(first.snapshot!.staleAfter).toBe(1800);
  expect(first.snapshot!.facts).toMatchObject({ accountLabel: 'Synthetic A', source: 'collector', plan: 'pro', resetCredits: { availableCount: 1, nextExpiresAt: expect.any(String), credits: [{ status: 'available' }] } });
  expect(first.usageUrl).toBe('https://chatgpt.com/codex/settings/usage');
  expect(cardState(first)).toBe('healthy');
 });
 it('rejects older observations with 409 and never overwrites values with a failure', async () => {
  const e = env(), token = await pair(e), at = iso(-60000);
  expect((await send(e, token, codex({ observedAt: at }))).status).toBe(200);
  const older = await send(e, token, codex({ observedAt: iso(-120000), windows: [win('weekly', 99)] }));
  expect(older.status).toBe(409);
  expect(await older.json()).toEqual({ error: 'older_observation' });
  expect((await send(e, token, failure({ observedAt: iso(-120000) }))).status).toBe(409);
  const before = (await overview(e.DB))[0].snapshot;
  const failedAt = iso(-30000);
  expect((await send(e, token, failure({ observedAt: failedAt, error: 'login_required' }))).status).toBe(200);
  let card = (await overview(e.DB))[0];
  expect(card.snapshot).toEqual(before);
  expect(card.collector).toMatchObject({ error: 'login_required', attemptAt: failedAt });
  expect(cardState(card)).toBe('error_with_cache');
  expect((await extensionSummary(e.DB)).providers[0]).toMatchObject({ status: 'login_required', reason: 'login_required', last_sync_at: at, windows: [{ remainingPercent: 75 }, { remainingPercent: 41 }] });
  // A late, successfully pushed reading from before the failure does not hide the failure.
  expect((await send(e, token, codex({ observedAt: iso(-45000) }))).status).toBe(200);
  expect((await overview(e.DB))[0].collector!.error).toBe('login_required');
  expect((await send(e, token, codex())).status).toBe(200);
  card = (await overview(e.DB))[0];
  expect(card.collector!.error).toBeNull();
  expect(cardState(card)).toBe('healthy');
 });
 it('shows a first-read failure without inventing a value', async () => {
  const e = env(), token = await pair(e);
  expect((await send(e, token, failure({ error: 'not_installed' }))).status).toBe(200);
  const card = (await overview(e.DB))[0];
  expect(card.snapshot).toBeNull();
  expect(card.source).toBe('collector');
  expect(cardState(card)).toBe('error');
  const row = (await extensionSummary(e.DB)).providers[0];
  expect(row).toMatchObject({ primary: null, status: 'error', reason: 'not_installed', source: null });
  expect(row).not.toHaveProperty('windows');
 });
 it('keeps manual and browser cards separate and survives stale extension readings', async () => {
  const e = env(), token = await pair(e);
  await handleApi(operator('/api/providers', { type: 'chatgpt', accountLabel: 'Synthetic A' }), e);
  const manualId = (await overview(e.DB))[0].id;
  await handleApi(operator(`/api/providers/${manualId}/manual`, { items: [{ id: 'weekly_percent', unit: 'percent', amount: 5 }] }), e);
  const observedAt = iso();
  await send(e, token, codex({ observedAt }));
  const collectedId = await collectorCardId('codex', 'Synthetic A');
  expect((await overview(e.DB)).find(p => p.id === manualId)!.snapshot).toMatchObject({ source: 'manual', items: [{ amount: 5 }] });
  const config = await syncConfig(e.DB);
  expect(config.sources.length).toBeGreaterThan(0);
  expect(config.sources.every(s => s.providerId === manualId)).toBe(true);
  // "Add this page" never attaches a browser source to a collector card.
  await e.DB.prepare('DELETE FROM extension_sources').run();
  await e.DB.prepare('DELETE FROM providers WHERE id=?').bind(manualId).run();
  const added = await worker.fetch(ext('config', token, { addPage: { url: 'https://chatgpt.com/codex/settings/usage', accountLabel: 'Synthetic A' } }), e);
  expect(added.status).toBe(201);
  expect(((await added.json()) as { source: SyncSource }).source.providerId).not.toBe(collectedId);
  // An explicitly attached source still obeys observation time.
  const source: SyncSource = { id: 'explicit', providerId: collectedId, label: 'Explicit', accountLabel: 'Synthetic A', url: 'https://chatgpt.com/settings/usage?tab=overview', enabled: true, intervalMinutes: 60, parser: 'taught', locators: [{ id: 'weekly_percent', name: 'Weekly', label: 'Weekly', css: '#q', valueRegex: VALUE_REGEX, unit: 'percent', kind: 'percent_remaining' }] };
  expect((await worker.fetch(ext('config', token, { sources: [source] }), e)).status).toBe(200);
  const stale = await worker.fetch(ext('ingest', token, { sourceId: 'explicit', providerId: collectedId, status: 'ok', observed_at: new Date(Date.parse(observedAt) - 60000).toISOString(), items: [{ id: 'weekly_percent', unit: 'percent', amount: 3 }] }), e);
  // Refused as a whole: the browser must not see a successful sync.
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ error: 'older_observation' });
  expect((await syncConfig(e.DB)).statuses).toEqual([]);
  const card = (await overview(e.DB)).find(p => p.id === collectedId)!;
  expect(card.snapshot).toMatchObject({ source: 'collector', observedAt });
  expect(card.snapshot!.items.map(i => i.amount)).toEqual([75, 41]);
 });
 it('preserves an owner-renamed account label and caps automatically created cards', async () => {
  const e = env(), token = await pair(e);
  await send(e, token, codex());
  const id = (await overview(e.DB))[0].id;
  await handleApi(operator(`/api/providers/${id}/account`, { accountLabel: 'Renamed' }), e);
  expect((await send(e, token, codex())).status).toBe(200);
  expect(await overview(e.DB)).toHaveLength(1);
  expect((await overview(e.DB))[0]).toMatchObject({ accountLabel: 'Renamed', collector: { account: 'Synthetic A' }, snapshot: { facts: { accountLabel: 'Renamed' } } });
  for (let i = 1; i < MAX_COLLECTOR_CARDS; i++) expect((await send(e, token, codex({ account: `extra ${i}` }))).status).toBe(200);
  const full = await send(e, token, codex({ account: 'one too many' }));
  expect(full.status).toBe(422);
  expect((await send(e, token, codex())).status).toBe(200);
  expect(await overview(e.DB)).toHaveLength(MAX_COLLECTOR_CARDS);
 });
 it('isolates instances', async () => {
  const e = env(), token = await pair(e), other = env(), otherToken = await pair(other);
  await send(e, token, codex());
  expect((await send(other, token, codex())).status).toBe(401);
  expect(await (await worker.fetch(ext('summary', otherToken), other)).json()).toEqual({ providers: [], alerts: [] });
 });
 it('a collector heartbeat does not hide an offline browser extension', async () => {
  const e = env(), token = await pair(e);
  await send(e, token, codex());
  const config = await syncConfig(e.DB);
  expect(config.devices[0].collector).toBe(true);
  const source: SyncSource = { id: 's', providerId: 'p', label: 'S', url: 'https://claude.ai/settings/usage', enabled: true, intervalMinutes: 15, parser: 'taught', locators: [] };
  expect(syncAlerts([source], [], config.devices).map(a => a.state)).toContain('extension_offline');
 });
});

describe('summary projection', () => {
 it('exposes windows and reset credits field by field, with live expiry and reset confirmation', async () => {
  const e = env(), token = await pair(e), observedAt = iso(-10000), reset = iso(3600000), past = iso(-5000), soon = iso(3600000), late = iso(90 * 86400000), granted = iso(-86400000);
  const c = (expiresAt: string, status = 'available') => ({ title: 'Synthetic credit', status, grantedAt: granted, expiresAt });
  await send(e, token, codex({ observedAt, windows: [win('five_hour', 75, 'ok', past), win('weekly', 41, 'ok', reset)], resetCredits: { availableCount: 3, credits: [c(past), c(soon), c(late)] } }));
  const response = await worker.fetch(ext('summary', token), e);
  const row = ((await response.json()) as { providers: Record<string, unknown>[] }).providers[0];
  expect(row).toEqual({
   id: await collectorCardId('codex', 'Synthetic A'), name: 'Codex', providerType: 'chatgpt', collectorProvider: 'codex', accountLabel: 'Synthetic A', source: 'collector', reason: null, status: 'ok',
   usageUrl: 'https://chatgpt.com/codex/settings/usage', primary: { value: 75, unit: 'percent' }, reset_at: past, last_sync_at: observedAt, plan: 'pro',
   windows: [
    { id: 'five_hour', label: '5 小时窗口', remainingPercent: 75, resetsAt: past, state: 'ok', needsConfirmation: true },
    { id: 'weekly', label: '周额度', remainingPercent: 41, resetsAt: reset, state: 'ok', needsConfirmation: false },
   ],
   resetCredits: { availableCount: 2, nextExpiresAt: soon, expiringSoon: true, credits: [c(soon), c(late)] },
  });
  expect(JSON.stringify(row)).not.toMatch(new RegExp(`${token}|token|cipher|credential|attemptAt`));
 });
 it('marks an old collector reading stale', async () => {
  const e = env(), token = await pair(e);
  await send(e, token, codex({ observedAt: iso(-1801000) }));
  expect((await extensionSummary(e.DB)).providers[0].status).toBe('stale');
  expect(cardState((await overview(e.DB))[0])).toBe('stale');
 });
});

describe('reset credit expiry boundary', () => {
 const now = Date.parse('2030-01-01T00:00:00Z'), at = (ms: number) => new Date(now + ms).toISOString();
 const view = (credits: ResetCredit[], availableCount = credits.length) => resetCreditView({ availableCount, credits }, now);
 it('flags within 72 hours inclusive', () => {
  expect(RESET_CREDIT_EXPIRY_WARNING_MS).toBe(72 * 3600000);
  expect(view([credit(at(RESET_CREDIT_EXPIRY_WARNING_MS))]).expiringSoon).toBe(true);
  expect(view([credit(at(RESET_CREDIT_EXPIRY_WARNING_MS + 1))]).expiringSoon).toBe(false);
  expect(view([credit(at(1))]).expiringSoon).toBe(true);
 });
 it('excludes expired credits from the count and ignores non-available ones', () => {
  expect(view([credit(at(0))])).toMatchObject({ availableCount: 0, nextExpiresAt: null, expiringSoon: false, credits: [] });
  expect(view([credit(at(1000), 'redeemed'), credit(at(1000), 'redeeming'), credit(at(1000), 'unknown')], 0)).toMatchObject({ availableCount: 0, expiringSoon: false, nextExpiresAt: null });
  expect(view([credit(at(-1)), credit(null), credit(at(86400000 * 30))], 5)).toMatchObject({ availableCount: 4, nextExpiresAt: at(86400000 * 30), expiringSoon: false });
  expect(view([], 3)).toMatchObject({ availableCount: 3, nextExpiresAt: null, expiringSoon: false });
 });
});

describe('dashboard rendering and demo', () => {
 const now = Date.now();
 it('renders words, not numbers, for disabled and unread windows, and asks to reconfirm passed resets', () => {
  const html = renderToStaticMarkup(createElement(CollectorWindows, { locale: 'zh-CN', now, items: [
   { id: 'gemini_weekly', label: 'gemini_weekly', unit: 'percent', amount: 61, resetAt: new Date(now - 1000).toISOString() },
   { id: 'claude_gpt_weekly', label: 'claude_gpt_weekly', unit: 'percent', amount: null, resetAt: null, state: 'unknown' },
   { id: 'claude_gpt_five_hour', label: 'claude_gpt_five_hour', unit: 'percent', amount: null, resetAt: null, state: 'disabled' },
  ] }));
  expect(html).toContain('剩余 61%');
  expect(html).toContain('Gemini · 周额度');
  expect(html).toContain('本次未读到');
  expect(html).toContain('已停用');
  expect(html).toContain('预计已到重置时间');
  expect(html.match(/role="progressbar"/g)).toHaveLength(1);
  expect(html).not.toMatch(/剩余 0%|剩余 100%/);
 });
 it('renders the reset-credit row', () => {
  const view = resetCreditView({ availableCount: 2, credits: [credit(new Date(now + 5 * 3600000).toISOString())] }, now);
  const html = renderToStaticMarkup(createElement(ResetCreditsRow, { view, locale: 'zh-CN', now }));
  expect(html).toContain('重置券');
  expect(html).toMatch(/2(<!-- -->)? (<!-- -->)?张可用/);
  expect(html).toContain('最近过期');
  expect(html).toContain('5h');
 });
 it('demo previews both collector cards, one with an expiring credit', async () => {
  const cards = demoProviders().filter((p): p is Provider => p.source === 'collector');
  expect(cards.map(p => p.type)).toEqual(['chatgpt', 'antigravity']);
  expect(resetCreditView(cards[0].snapshot!.facts.resetCredits!).expiringSoon).toBe(true);
  const demo = await (await handleApi(new Request('https://quota.test/api/extension'), { ...env(), AUTH_MODE: 'demo' })).json() as { sources: SyncSource[] };
  expect(demo.sources.some(s => s.providerId.startsWith('demo-collector'))).toBe(false);
 });
 it('parseCollect canonicalises dates and labels', () => {
  const parsed = parseCollect(codex({ observedAt: '2030-01-01T08:00:00+08:00', windows: [{ ...win('weekly', 1), label: 'client text', resetsAt: null }] }), Date.parse('2030-01-02T00:00:00Z'));
  expect(parsed.observedAt).toBe('2030-01-01T00:00:00.000Z');
  expect(parsed.windows[0].label).toBe('周额度');
 });
});

it('normalizes or drops observation emails at the wire boundary',()=>{
 expect(parseCollect(codex({accountEmail:' user@example.com '})).accountEmail).toBe('user@example.com');
 for(const accountEmail of [null,'','not-an-email','a@','a@@example.com','a@example.com\n','a\u200b@example.com',`${'a'.repeat(260)}@example.com`,123]){
  expect(parseCollect(codex({accountEmail}))).not.toHaveProperty('accountEmail');
 }
 expect(parseCollect(failure({accountEmail:'user@example.com'}))).not.toHaveProperty('accountEmail');
});

it('keeps the collector card ID and display label when the account email changes',async()=>{
 const e=env(), token=await pair(e);
 const id=await collectorCardId('codex','Synthetic A');
 const old=codex({observedAt:iso(-2000),accountEmail:'user@example.com'});
 expect((await send(e,token,old)).status).toBe(200);
 expect((await handleApi(operator(`/api/providers/${id}/account`,{accountLabel:'New display label'}),e)).status).toBe(200);
 expect((await send(e,token,codex({observedAt:iso(-1000),accountEmail:'second@example.com',windows:[win('weekly',17)]}))).status).toBe(200);
 const cards=await overview(e.DB,true);
 expect(cards).toHaveLength(1);
 expect(cards[0]).toMatchObject({id,accountLabel:'New display label',accountEmail:'second@example.com',snapshot:{items:[{id:'weekly_percent',amount:17}]}});
 expect((await send(e,token,codex({accountEmail:'malformed'}))).status).toBe(200);
 expect((await overview(e.DB,true))[0]).not.toHaveProperty('accountEmail');
});
