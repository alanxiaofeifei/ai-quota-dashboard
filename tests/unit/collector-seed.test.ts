// Settings add (primary HOME, restore) and the device seed, against the production SQL.
import { describe, expect, it } from 'vitest';
import { database } from './fake-d1';
import { changeCollectorAccounts, collectorCardId, deviceCollectorAccounts, seedCollectorAccounts } from '../../server/collector-accounts';
import { ingestCollect } from '../../server/collector';
import { MAX_COLLECTOR_CARDS } from '../../shared/collector-accounts';

const now = Date.parse('2030-01-01T00:00:00Z');
const add = async (db: D1Database, body: Record<string, unknown>) => {
 try {
  const response = await changeCollectorAccounts(db, {action: 'add', ...body}, now);
  return {status: response.status, body: await response.json<Record<string, unknown>>()};
 } catch (error) {
  return {status: (error as {status: number}).status, body: {error: (error as {code: string}).code}};
 }
};
const change = (db: D1Database, action: string, id: string) => changeCollectorAccounts(db, {action, id}, now);
type Seeded = {configured?: boolean; accounts: Record<string, unknown>[]; results: Record<string, unknown>[]; error?: string};
const seed = async (db: D1Database, accounts: unknown, device = 'synthetic-device'): Promise<{status: number; body: Seeded}> => {
 try {
  const response = await seedCollectorAccounts(db, device, {accounts}, now);
  return {status: response.status, body: await response.json<Seeded>()};
 } catch (error) {
  return {status: (error as {status: number}).status, body: {accounts: [], results: [], error: (error as {code: string}).code}};
 }
};
const local = [
 {provider: 'codex', label: '示例账户'},
 {provider: 'claude', label: '示例账户'},
 {provider: 'antigravity', label: 'Google 账号演示'},
];

describe('primary-HOME Antigravity account', () => {
 it('allows one account without HOME, then requires a distinct isolated HOME', async () => {
  const db = database();
  expect(await add(db, {provider: 'antigravity', label: 'Google 账号演示'})).toMatchObject({status: 201, body: {home: null, restored: false}});
  expect(await add(db, {provider: 'antigravity', label: 'Google 账号演示 2'})).toEqual({status: 409, body: {error: 'collector_primary_home_conflict'}});
  expect(await add(db, {provider: 'antigravity', label: 'Google 账号演示 2', home: '~/.agy-demo2'})).toMatchObject({status: 201, body: {home: '~/.agy-demo2'}});
  expect(await add(db, {provider: 'antigravity', label: 'Google 账号演示 3', home: '~/.agy-demo2'})).toEqual({status: 409, body: {error: 'collector_account_conflict'}});
  for (const home of ['', '~/', '~/.gemini', '/etc/agy', '../x', 42]) {
   expect(await add(db, {provider: 'antigravity', label: 'bad', home})).toEqual({status: 400, body: {error: 'invalid_home'}});
  }
  expect(await add(db, {provider: 'codex', label: '示例账户', home: '~/.agy-codex'})).toEqual({status: 400, body: {error: 'invalid_home'}});
  const roster = await deviceCollectorAccounts(db);
  expect(roster.accounts.map(a => [a.label, a.home])).toEqual([['Google 账号演示', null], ['Google 账号演示 2', '~/.agy-demo2']]);
  // Removing the primary-HOME account frees it for another label.
  await change(db, 'remove', String(roster.accounts[0].id));
  expect(await add(db, {provider: 'antigravity', label: 'Google 账号演示 4'})).toMatchObject({status: 201, body: {home: null}});
 });
});

describe('re-adding a soft-removed label', () => {
 it('restores the row, keeps or replaces its HOME, and keeps its snapshot', async () => {
  const db = database();
  const label = 'Google 账号演示', id = await collectorCardId('antigravity', label);
  expect((await add(db, {provider: 'antigravity', label, home: '~/.agy-a'})).status).toBe(201);
  const observedAt = new Date(now - 1000).toISOString();
  await ingestCollect(db, 'synthetic', {provider: 'antigravity', account: label, accountEmail: 'user@example.com', observedAt,
   windows: [{id: 'gemini_weekly', label: 'Gemini', state: 'ok', remainingPercent: 42, resetsAt: null}]}, now);
  await change(db, 'disable', id);
  await change(db, 'remove', id);
  expect((await deviceCollectorAccounts(db)).accounts).toEqual([]);
  expect(await add(db, {provider: 'antigravity', label})).toEqual({status: 200, body: {id, home: '~/.agy-a', restored: true}});
  expect((await deviceCollectorAccounts(db)).accounts).toEqual([{id, provider: 'antigravity', label, home: '~/.agy-a', enabled: true}]);
  expect((await db.prepare('SELECT observed_at FROM snapshots WHERE provider_id=?').bind(id).first())?.observed_at).toBe(observedAt);
  expect(JSON.stringify(await deviceCollectorAccounts(db))).not.toContain('user@example.com');
  await change(db, 'remove', id);
  expect(await add(db, {provider: 'antigravity', label, home: '/home/synthetic/.agy-b'})).toEqual({status: 200, body: {id, home: '/home/synthetic/.agy-b', restored: true}});
  expect(await add(db, {provider: 'antigravity', label})).toEqual({status: 409, body: {error: 'collector_account_conflict'}});
 });

 it('still refuses a restore that would break a live constraint', async () => {
  const db = database();
  const removed = async (body: Record<string, unknown>) => {
   const {body: {id}} = await add(db, body);
   await change(db, 'remove', String(id));
  };
  await removed({provider: 'antigravity', label: 'A', home: '~/.agy-shared'});
  expect((await add(db, {provider: 'antigravity', label: 'B', home: '~/.agy-shared'})).status).toBe(201);
  expect(await add(db, {provider: 'antigravity', label: 'A'})).toEqual({status: 409, body: {error: 'collector_account_conflict'}});
  expect(await add(db, {provider: 'antigravity', label: 'A', home: '~/.agy-own'})).toMatchObject({status: 200, body: {restored: true}});

  await removed({provider: 'codex', label: 'C1'});
  expect((await add(db, {provider: 'codex', label: 'C2'})).status).toBe(201);
  expect(await add(db, {provider: 'codex', label: 'C1'})).toEqual({status: 409, body: {error: 'collector_account_conflict'}});

  await removed({provider: 'antigravity', label: 'P1'});
  expect((await add(db, {provider: 'antigravity', label: 'P2'})).status).toBe(201);
  expect(await add(db, {provider: 'antigravity', label: 'P1'})).toEqual({status: 409, body: {error: 'collector_primary_home_conflict'}});
  expect((await db.prepare('SELECT removed_at FROM collector_accounts WHERE label=?').bind('P1').first())?.removed_at).toEqual(expect.any(Number));
 });
});

describe('device seed', () => {
 it('registers local accounts additively and idempotently', async () => {
  const db = database();
  expect(await deviceCollectorAccounts(db)).toEqual({configured: false, accounts: []});
  const first = await seed(db, local);
  expect(first.status).toBe(200);
  expect(first.body.configured).toBe(true);
  expect(first.body.results).toEqual(local.map(a => ({...a, result: 'added'})));
  expect(first.body.accounts).toEqual(await Promise.all(local.map(async a => ({id: await collectorCardId(a.provider, a.label), ...a, home: null, enabled: true}))));
  for (const account of first.body.accounts) expect(Object.keys(account).sort()).toEqual(['enabled', 'home', 'id', 'label', 'provider']);

  // Settings edits stay: disable codex, move the Antigravity account to an isolated HOME, remove Claude.
  const [codex, claude, agy] = first.body.accounts.map(a => String(a.id));
  await change(db, 'disable', codex);
  await change(db, 'remove', agy);
  expect((await add(db, {provider: 'antigravity', label: 'Google 账号演示', home: '~/.agy-moved'})).status).toBe(200);
  await change(db, 'remove', claude);
  const again = await seed(db, [...local, {provider: 'antigravity', label: 'Google 账号演示 2', home: '~/.agy-demo2'}]);
  expect(again.body.results.map(r => r.result)).toEqual(['exists', 'removed', 'exists', 'added']);
  expect(again.body.accounts.map(a => [a.provider, a.label, a.home, a.enabled])).toEqual([
   ['codex', '示例账户', null, false],
   ['antigravity', 'Google 账号演示', '~/.agy-moved', true],
   ['antigravity', 'Google 账号演示 2', '~/.agy-demo2', true],
  ]);
  expect((await seed(db, local)).body.accounts).toEqual(again.body.accounts);
  expect((await db.prepare('SELECT COUNT(*) AS n FROM collector_accounts').first())?.n).toBe(4);
 });

 it('merges with an account added in Settings first and reports conflicts per item', async () => {
  const db = database();
  expect((await add(db, {provider: 'antigravity', label: 'Google 账号演示 2', home: '~/.agy-demo2'})).status).toBe(201);
  const merged = await seed(db, local);
  expect(merged.body.accounts.map(a => a.label)).toEqual(['Google 账号演示 2', '示例账户', '示例账户', 'Google 账号演示']);
  const other = await seed(db, [{provider: 'codex', label: '另一个示例'}, {provider: 'antigravity', label: '主目录示例'}, {provider: 'antigravity', label: '同目录示例', home: '~/.agy-demo2'}]);
  expect(other.body.results.map(r => r.result)).toEqual(['collector_account_conflict', 'collector_primary_home_conflict', 'collector_account_conflict']);
  expect(other.body.accounts).toEqual(merged.body.accounts);
 });

 it('never deletes rows to fit the card cap', async () => {
  const db = database();
  for (let n = 0; n < MAX_COLLECTOR_CARDS - 1; n++) expect((await add(db, {provider: 'antigravity', label: `A${n}`, home: `~/agy-${n}`})).status).toBe(201);
  const full = await seed(db, local);
  expect(full.body.results.map(r => r.result)).toEqual(['added', 'collector_card_limit', 'collector_card_limit']);
  expect(full.body.accounts).toHaveLength(MAX_COLLECTOR_CARDS);
  // An existing collector card is reused and needs no new slot.
  await change(db, 'remove', String(full.body.accounts[0].id));
  expect((await seed(db, local)).body.results.map(r => r.result)).toEqual(['exists', 'added', 'collector_card_limit']);
 });

 it('validates items like Settings add and rate-limits seeding', async () => {
  const db = database();
  for (const accounts of [
   [{provider: 'codex', label: '示例账户', accountEmail: 'user@example.com'}],
   [{provider: 'codex', label: '示例账户', token: 'S'.repeat(43)}],
   [{provider: 'gemini', label: '示例账户'}],
   [{provider: 'codex', label: ' '}],
   [{provider: 'codex', label: '示例账户', home: '~/.agy'}],
   [{provider: 'antigravity', label: '示例账户', home: '~/.ssh'}],
   [local[0], local[0]],
   Array.from({length: MAX_COLLECTOR_CARDS + 1}, (_, n) => ({provider: 'antigravity', label: `A${n}`, home: `~/a${n}`})),
   'not-a-list',
  ]) {
   const result = await seed(db, accounts);
   expect(result.status).toBe(400);
  }
  await expect(seedCollectorAccounts(db, 'synthetic-device', {accounts: [], extra: true}, now)).rejects.toMatchObject({status: 400});
  expect(await deviceCollectorAccounts(db)).toEqual({configured: false, accounts: []});
  for (let n = 0; n < 10; n++) expect((await seed(db, [])).status).toBe(200);
  const limited = await seedCollectorAccounts(db, 'synthetic-device', {accounts: []}, now);
  expect(limited.status).toBe(429);
  expect(limited.headers.get('Retry-After')).toBe('60');
  expect((await seed(db, [], 'other-device')).status).toBe(200);
 });
});
