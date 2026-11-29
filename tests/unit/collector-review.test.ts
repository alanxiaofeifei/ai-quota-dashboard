// Races, truthfulness and freshness of collector-fed cards. Concurrent writes are forced, not timed.
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { database } from './fake-d1';
import { handleApi } from '../../server/api';
import { overview } from '../../server/db';
import { collectorCardId } from '../../server/collector';
import { extensionSummary, syncConfig } from '../../server/extension';
import { cardState } from '../../shared/contracts';
import { MAX_COLLECTOR_CARDS, parseCollect, resetCreditView, RESET_CREDIT_EXPIRY_WARNING_MS, type ResetCredit } from '../../shared/collector';
import { VALUE_REGEX, type SyncSource } from '../../shared/extension';
import { CollectorWindows, ResetCreditsRow } from '../../web/src/CollectorCard';
import worker, { type Env } from '../../worker/index';

const env = (): Env => ({ AUTH_MODE: 'access', CF_ACCESS_TEAM_DOMAIN: 'synthetic.cloudflareaccess.com', CF_ACCESS_AUD: 'synthetic-audience', OWNER_EMAIL: 'synthetic@example.invalid', DB: database(), ASSETS: {} as Fetcher });
const ext = (path: string, token: string, body?: unknown) => new Request(`https://quota.test/api/ext/${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
async function pair(e: Env) {
 const r = await handleApi(new Request('https://quota.test/api/extension', { method: 'POST', headers: { Origin: 'https://quota.test', 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'pair', name: 'Synthetic collector' }) }), e);
 const { code } = await r.json() as { code: string };
 return JSON.parse(atob(code.slice(5).replace(/-/g, '+').replace(/_/g, '/'))).token as string;
}
const iso = (offset = 0) => new Date(Date.now() + offset).toISOString();
const win = (id: string, remainingPercent: number | null, state = 'ok', resetsAt: string | null = iso(3600000)) => ({ id, label: id, remainingPercent, resetsAt, state });
const codex = (changes: Record<string, unknown> = {}) => ({ provider: 'codex', account: 'Synthetic A', observedAt: iso(), windows: [win('five_hour', 75), win('weekly', 41)], ...changes });
const failure = (changes: Record<string, unknown> = {}) => ({ provider: 'codex', account: 'Synthetic A', observedAt: iso(), windows: [], error: 'timeout', ...changes });
const send = (e: Env, token: string, body: unknown) => worker.fetch(ext('collect', token, body), e);

/** Holds every batch until `parties` requests have finished their reads and want to write. */
function gated(db: D1Database, parties: number): D1Database {
 let waiting = 0, open!: () => void;
 const gate = new Promise<void>(resolve => { open = resolve; });
 return { prepare: db.prepare, exec: db.exec, batch: async (s: D1PreparedStatement[]) => { if (++waiting >= parties) open(); await gate; return db.batch(s); } } as D1Database;
}
/** Commits `first` after the request's reads and before its own batch. */
function interleaved(db: D1Database, first: () => Promise<unknown>): D1Database {
 let done = false;
 return { prepare: db.prepare, exec: db.exec, batch: async (s: D1PreparedStatement[]) => { if (!done) { done = true; await first(); } return db.batch(s); } } as D1Database;
}

const sourceFor = (providerId: string): SyncSource => ({ id: 'explicit', providerId, label: 'Explicit', accountLabel: 'Synthetic A', url: 'https://chatgpt.com/settings/usage?tab=overview', enabled: true, intervalMinutes: 60, parser: 'taught', locators: [{ id: 'weekly_percent', name: 'Weekly', label: 'Weekly', css: '#q', valueRegex: VALUE_REGEX, unit: 'percent', kind: 'percent_remaining' }] });
async function attach(e: Env, token: string) {
 const id = await collectorCardId('codex', 'Synthetic A');
 expect((await worker.fetch(ext('config', token, { sources: [sourceFor(id)] }), e)).status).toBe(200);
 return id;
}
const ingest = (providerId: string, observedAt: string, amount = 3) => ({ sourceId: 'explicit', providerId, status: 'ok', observed_at: observedAt, items: [{ id: 'weekly_percent', unit: 'percent', amount }] });

describe('card limit under concurrency', () => {
 it('creates at most the limit when two new labels race for the last slot', async () => {
  const e = env(), token = await pair(e);
  for (let i = 1; i < MAX_COLLECTOR_CARDS; i++) expect((await send(e, token, codex({ account: `card ${i}` }))).status).toBe(200);
  const racing = { ...e, DB: gated(e.DB, 2) };
  const replies = await Promise.all(['last A', 'last B'].map(account => send(racing, token, codex({ account }))));
  expect(replies.map(r => r.status).sort()).toEqual([200, 422]);
  expect(await replies.find(r => r.status === 422)!.json()).toEqual({ error: 'collector_card_limit' });
  expect(await overview(e.DB)).toHaveLength(MAX_COLLECTOR_CARDS);
  const orphans = await e.DB.prepare('SELECT COUNT(*) AS n FROM snapshots WHERE provider_id NOT IN (SELECT id FROM providers)').first<{ n: number }>();
  expect(orphans!.n).toBe(0);
  // A failure for a card that cannot be created is refused too.
  expect((await send(e, token, failure({ account: 'last C' }))).status).toBe(422);
 });
 it('two concurrent first pushes of the same label share one card', async () => {
  const e = env(), token = await pair(e), body = codex();
  const racing = { ...e, DB: gated(e.DB, 2) };
  expect((await Promise.all([send(racing, token, body), send(racing, token, body)])).map(r => r.status)).toEqual([200, 200]);
  expect(await overview(e.DB)).toHaveLength(1);
 });
});

describe('a failure that loses a race', () => {
 it('is refused when a newer collector reading commits first', async () => {
  const e = env(), token = await pair(e);
  await send(e, token, codex({ observedAt: iso(-60000) }));
  const racing = { ...e, DB: interleaved(e.DB, () => send(e, token, codex({ observedAt: iso(-10000) }))) };
  const reply = await send(racing, token, failure({ observedAt: iso(-30000) }));
  expect(reply.status).toBe(409);
  expect((await overview(e.DB))[0].collector!.error).toBeNull();
 });
 it('is refused, and not written, when a newer browser reading commits first', async () => {
  const e = env(), token = await pair(e), first = iso(-60000);
  await send(e, token, codex({ observedAt: first }));
  const id = await attach(e, token);
  const racing = { ...e, DB: interleaved(e.DB, async () => expect((await worker.fetch(ext('ingest', token, ingest(id, iso(-10000))), e)).status).toBe(200)) };
  expect((await send(racing, token, failure({ observedAt: iso(-30000) }))).status).toBe(409);
  const row = (await e.DB.prepare('SELECT config_json FROM providers WHERE id=?').bind(id).first<{ config_json: string }>())!;
  expect(JSON.parse(row.config_json).collector).toMatchObject({ error: null, attemptAt: first });
 });
});

describe('browser readings against a collector card', () => {
 it('rejects a reading that loses to a newer collector push inside the transaction', async () => {
  const e = env(), token = await pair(e);
  await send(e, token, codex({ observedAt: iso(-60000) }));
  const id = await attach(e, token), newer = iso(-5000);
  const racing = { ...e, DB: interleaved(e.DB, () => send(e, token, codex({ observedAt: newer }))) };
  expect((await worker.fetch(ext('ingest', token, ingest(id, iso(-30000))), racing)).status).toBe(409);
  expect((await syncConfig(e.DB)).statuses).toEqual([]);
  expect((await overview(e.DB))[0].snapshot).toMatchObject({ source: 'collector', observedAt: newer });
 });
 it('keeps the collector freshness threshold while the collector snapshot is active', async () => {
  const e = env(), token = await pair(e);
  await send(e, token, codex({ observedAt: iso(-31 * 60000) }));
  await attach(e, token);
  // The browser is its own paired device and online, so only the age decides.
  const browser = await pair(e);
  expect((await worker.fetch(ext('heartbeat', browser, {}), e)).status).toBe(200);
  expect((await extensionSummary(e.DB)).providers[0].status).toBe('stale');
 });
});

describe('partial readings keep the last good values', () => {
 const antigravity = (observedAt: string, windows: unknown[]) => ({ provider: 'antigravity', account: 'Synthetic A', observedAt, windows });
 const items = async (e: Env) => (await overview(e.DB))[0].snapshot!.items.map(i => [i.id, i.amount, i.state ?? 'ok', i.observedAt ?? null]);
 it('marks unknown and omitted windows stale with their own time; disabled stays empty', async () => {
  const e = env(), token = await pair(e), t0 = iso(-120000);
  await send(e, token, antigravity(t0, [win('gemini_weekly', 61), win('gemini_five_hour', 88), win('claude_gpt_weekly', 7), win('claude_gpt_five_hour', 50)]));
  expect((await send(e, token, antigravity(iso(-60000), [win('gemini_weekly', 60), win('gemini_five_hour', null, 'unknown', null), win('claude_gpt_five_hour', null, 'disabled')]))).status).toBe(200);
  expect(await items(e)).toEqual([['gemini_weekly', 60, 'ok', null], ['gemini_five_hour', 88, 'stale', t0], ['claude_gpt_weekly', 7, 'stale', t0], ['claude_gpt_five_hour', null, 'disabled', null]]);
  // A disabled-only reply keeps what was known, still dated to when it was really read.
  const t2 = iso(-30000);
  await send(e, token, antigravity(t2, [win('gemini_weekly', null, 'unknown', null), win('gemini_five_hour', null, 'unknown', null), win('claude_gpt_weekly', null, 'unknown', null), win('claude_gpt_five_hour', null, 'disabled', iso(-1000))]));
  expect(await items(e)).toEqual([['gemini_weekly', 60, 'stale', expect.any(String)], ['gemini_five_hour', 88, 'stale', t0], ['claude_gpt_weekly', 7, 'stale', t0], ['claude_gpt_five_hour', null, 'disabled', null]]);
  const card = (await overview(e.DB))[0];
  expect(card.snapshot!.items[3].resetAt).toBeNull();
  expect(cardState(card)).toBe('stale');
  const row = (await extensionSummary(e.DB)).providers[0] as { status: string; windows: unknown[] };
  expect(row.status).toBe('stale');
  expect(row.windows[1]).toMatchObject({ id: 'gemini_five_hour', remainingPercent: 88, state: 'stale', observedAt: t0 });
  const html = renderToStaticMarkup(createElement(CollectorWindows, { locale: 'zh-CN', now: Date.now(), items: card.snapshot!.items }));
  expect(html).toContain('沿用旧读数');
  // A full reading clears the stale marks.
  await send(e, token, antigravity(iso(), [win('gemini_weekly', 59), win('gemini_five_hour', 80), win('claude_gpt_weekly', 6), win('claude_gpt_five_hour', 40)]));
  expect((await items(e)).map(i => i[2])).toEqual(['ok', 'ok', 'ok', 'ok']);
 });
 it('drops a value too old to mean anything, and never accepts stale input', async () => {
  const e = env(), token = await pair(e);
  await send(e, token, codex({ observedAt: iso(-9 * 86400000) }));
  await send(e, token, codex({ windows: [win('weekly', 40)] }));
  expect((await items(e)).map(i => i[0])).toEqual(['weekly_percent']);
  expect((await send(e, token, codex({ windows: [win('weekly', 40, 'stale')] }))).status).toBe(400);
 });
 it('carries the complete reading committed between a partial read and its write', async () => {
  const e = env(), token = await pair(e), t0 = iso(-120000), t1 = iso(-60000), t2 = iso(-30000);
  expect((await send(e, token, codex({ observedAt: t0, windows: [win('five_hour', 10), win('weekly', 30)] }))).status).toBe(200);
  const racing = { ...e, DB: interleaved(e.DB, async () => {
   expect((await send(e, token, codex({ observedAt: t1, windows: [win('five_hour', 77), win('weekly', 35)] }))).status).toBe(200);
  }) };
  expect((await send(racing, token, codex({ observedAt: t2, windows: [win('weekly', 40)] }))).status).toBe(200);
  expect((await overview(e.DB))[0].snapshot?.observedAt).toBe(t2);
  expect(await items(e)).toEqual([['five_hour_percent', 77, 'stale', t1], ['weekly_percent', 40, 'ok', null]]);
 });
});

describe('disabled windows and reset credits', () => {
 const now = Date.parse('2030-01-01T00:00:00Z'), at = (ms: number) => new Date(now + ms).toISOString();
 const credit = (expiresAt: string | null): ResetCredit => ({ title: null, status: 'available', grantedAt: null, expiresAt });
 it('shows no countdown or reconfirmation for a disabled window', () => {
  const html = renderToStaticMarkup(createElement(CollectorWindows, { locale: 'zh-CN', now, items: [{ id: 'claude_gpt_five_hour', label: 'claude_gpt_five_hour', unit: 'percent', amount: null, resetAt: at(-1000), state: 'disabled' }] }));
  expect(html).toContain('已停用');
  expect(html).not.toContain('<small');
  expect(parseCollect({ provider: 'codex', account: 'A', observedAt: at(0), windows: [win('weekly', 1, 'ok', null), win('five_hour', null, 'disabled', at(5))] }, now).windows[1].resetsAt).toBeNull();
 });
 it('ages the count with expiries beyond the detail cap, at 0 and at 72 hours inclusive', () => {
  const credits = Array.from({ length: 20 }, () => credit(at(0)));
  const view = (more: (string | null)[]) => resetCreditView({ availableCount: 20 + more.length, credits, moreExpiries: more }, now);
  expect(view([at(0)])).toMatchObject({ availableCount: 0, expiringSoon: false, incomplete: false });
  expect(view([at(RESET_CREDIT_EXPIRY_WARNING_MS)])).toMatchObject({ availableCount: 1, expiringSoon: true, nextExpiresAt: at(RESET_CREDIT_EXPIRY_WARNING_MS) });
  expect(view([at(RESET_CREDIT_EXPIRY_WARNING_MS + 1), null])).toMatchObject({ availableCount: 2, expiringSoon: false });
 });
 it('says the count is incomplete when expiry details are missing', () => {
  const view = resetCreditView({ availableCount: 3, credits: [credit(at(-1))] }, now);
  expect(view).toMatchObject({ availableCount: 2, incomplete: true, nextExpiresAt: null });
  expect(renderToStaticMarkup(createElement(ResetCreditsRow, { view, locale: 'zh-CN', now }))).toContain('部分无过期明细');
  expect(resetCreditView({ availableCount: 1, credits: [credit(null)] }, now).incomplete).toBe(false);
 });
 it('keeps an omitted expiry distinct from explicit null through storage, summary and rendering', async () => {
  const e = env(), token = await pair(e);
  const unknown = { title: 'Unknown expiry', status: 'available', grantedAt: null };
  const permanent = { ...credit(null), title: 'No expiry' };
  expect((await send(e, token, codex({ resetCredits: { availableCount: 2, credits: [unknown, permanent] } }))).status).toBe(200);
  const expected = { availableCount: 2, nextExpiresAt: null, expiringSoon: false, incomplete: true, credits: [unknown, permanent] };
  const view = resetCreditView((await overview(e.DB))[0].snapshot!.facts.resetCredits!, now);
  expect(view).toStrictEqual(expected);
  expect((await (await worker.fetch(ext('summary', token), e)).json() as { providers: { resetCredits: unknown }[] }).providers[0].resetCredits).toStrictEqual(expected);
  const html = renderToStaticMarkup(createElement(ResetCreditsRow, { view, locale: 'zh-CN', now }));
  expect(html).toContain('待确认');
  expect(html).not.toContain('永不过期');
 });
 it('carries later expiries and the incomplete mark through the endpoint and summary', async () => {
  const e = env(), token = await pair(e), soon = iso(3600000);
  const later = Array.from({ length: 20 }, () => ({ title: null, status: 'available', grantedAt: null, expiresAt: iso(30 * 86400000) }));
  expect((await send(e, token, codex({ resetCredits: { availableCount: 23, credits: later, moreExpiries: [soon, null] } }))).status).toBe(200);
  expect(((await extensionSummary(e.DB)).providers[0] as { resetCredits: unknown }).resetCredits).toMatchObject({ availableCount: 23, nextExpiresAt: soon, expiringSoon: true, incomplete: true });
  for (const moreExpiries of [Array(201).fill(null), ['2h'], [{ id: 'x' }]]) expect((await send(e, token, codex({ resetCredits: { availableCount: 1, credits: [], moreExpiries } }))).status).toBe(400);
 });
});
