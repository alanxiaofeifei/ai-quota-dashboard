import { accountEmail, collectorAccountHome, collectorAccountLabel, isCollectorProvider, MAX_COLLECTOR_CARDS, type CollectorAccount, type CollectorAccountStatus, type SeedResult } from '../shared/collector-accounts';
import { InputError, object, only } from '../shared/contracts';

// Deterministic UUID-shaped id: concurrent first pushes converge on the same row.
export async function collectorCardId(provider: string, account: string): Promise<string> {
 const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`quota:collector\0${provider}\0${account}`)));
 const hex = Array.from(hash.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
 return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface Row {
 id: string;
 provider: CollectorAccount['provider'];
 label: string;
 home: string | null;
 enabled: number;
}

export const collectorCardCount = `(SELECT COUNT(*) FROM (
 SELECT id FROM providers WHERE source_mode='collector'
 UNION SELECT id FROM collector_accounts WHERE removed_at IS NULL
))`;
export const allowsCollectorCard = (id: string) => `NOT EXISTS(
 SELECT 1 FROM collector_accounts WHERE id=${id} AND (enabled=0 OR removed_at IS NOT NULL)
)`;

const project = ({id, provider, label, home, enabled}: Row): CollectorAccount => ({id, provider, label, home, enabled: enabled === 1});

export async function deviceCollectorAccounts(db: D1Database) {
 const {results} = await db.prepare('SELECT id,provider,label,home,enabled,removed_at FROM collector_accounts ORDER BY created_at,rowid').all<Row & {removed_at: number | null}>();
 return {configured: results.length > 0, accounts: results.filter(row => row.removed_at === null).map(project)};
}

export async function settingsCollectorAccounts(db: D1Database) {
 const {results} = await db.prepare(`SELECT a.id,a.provider,a.label,a.home,a.enabled,
  json_extract(p.config_json,'$.collector.attemptAt') AS attempt_at,
  json_extract(p.config_json,'$.collector.error') AS error,
  CASE WHEN s.source='collector' THEN s.observed_at END AS observed_at,
  CASE WHEN s.source='collector' THEN json_extract(s.facts_json,'$.accountEmail') END AS email
  FROM collector_accounts a LEFT JOIN providers p ON p.id=a.id
  LEFT JOIN snapshots s ON s.provider_id=a.id
  WHERE a.removed_at IS NULL ORDER BY a.created_at,a.rowid`).all<Row & {
   attempt_at: string | null; error: string | null; observed_at: string | null; email: string | null;
  }>();
 const accounts: CollectorAccountStatus[] = results.map(row => {
  const error = row.attempt_at && (!row.observed_at || row.attempt_at >= row.observed_at) ? row.error : null;
  return {...project(row), accountEmail: accountEmail(row.email), lastObservedAt: row.attempt_at && (!row.observed_at || row.attempt_at >= row.observed_at) ? row.attempt_at : row.observed_at,
   loginState: error === 'login_required' ? 'login_required' : error ? 'unknown' : row.observed_at ? 'ok' : 'never'};
 });
 return {accounts};
}

type Provider = CollectorAccount['provider'];

async function rateLimited(db: D1Database, id: string, limit: number, now: number) {
 const rate = await db.prepare(`INSERT INTO auth_rate(id,hits,reset_at) VALUES(?1,1,?2)
  ON CONFLICT(id) DO UPDATE SET hits=CASE WHEN reset_at<=?3 THEN 1 ELSE hits+1 END,
  reset_at=CASE WHEN reset_at<=?3 THEN excluded.reset_at ELSE reset_at END RETURNING hits`)
  .bind(id, now + 60000, now).first<{hits: number}>();
 return !rate || rate.hits > limit;
}

function accountInput(body: Record<string, unknown>) {
 const {provider} = body, label = collectorAccountLabel(body.label);
 if (!isCollectorProvider(provider)) throw new InputError('invalid_provider');
 if (!label) throw new InputError('invalid_account_label');
 const home = collectorAccountHome(provider, body.home);
 if (home === undefined) throw new InputError('invalid_home');
 return {provider, label, home, homeGiven: body.home !== undefined && body.home !== null};
}

// An existing card for the id is reused and costs no new slot; otherwise the shared cap applies.
const fitsCap = (id: string, limit: string) => `(EXISTS(SELECT 1 FROM providers WHERE id=${id} AND source_mode='collector') OR ${collectorCardCount}<${limit})`;

async function insertAccount(db: D1Database, id: string, provider: Provider, label: string, home: string | null, now: number) {
 // OR IGNORE: the PK, UNIQUE(provider,label) and the live partial indexes (single login, isolated
 // HOME, one primary-HOME Antigravity) decide conflicts, including rows that are soft-removed.
 const inserted = await db.prepare(`INSERT OR IGNORE INTO collector_accounts(id,provider,label,home,created_at,updated_at)
  SELECT ?1,?2,?3,?4,?5,?5 WHERE ${fitsCap('?1', '?6')}`).bind(id, provider, label, home, now, MAX_COLLECTOR_CARDS).run();
 return inserted.meta.changes === 1;
}

/** Why a live row blocks `(provider, home)` for account `id`: same single login, same isolated HOME, or the primary HOME. */
async function liveConflict(db: D1Database, id: string, provider: Provider, home: string | null): Promise<SeedResult | null> {
 const other = await db.prepare(`SELECT provider,home FROM collector_accounts WHERE id<>?1 AND removed_at IS NULL AND (
   home=?2 OR (provider=?3 AND provider IN ('codex','claude')) OR (?3='antigravity' AND ?2 IS NULL AND provider='antigravity' AND home IS NULL)
  ) LIMIT 1`).bind(id, home, provider).first<{provider: string; home: string | null}>();
 if (!other) return null;
 return provider === 'antigravity' && home === null && other.home === null ? 'collector_primary_home_conflict' : 'collector_account_conflict';
}

export async function changeCollectorAccounts(db: D1Database, body: Record<string, unknown>, now: number) {
 if (await rateLimited(db, 'operator:collector-accounts', 60, now)) return Response.json({error: 'rate_limited'}, {status: 429, headers: {'Retry-After': '60'}});

 if (body.action === 'add') {
  only(body, ['action', 'provider', 'label', 'home']);
  const {provider, label, home, homeGiven} = accountInput(body);
  const id = await collectorCardId(provider, label);
  // Re-adding a soft-removed label restores that row; an omitted HOME keeps the previous one.
  // OR IGNORE leaves the row removed when the restore would break a live constraint.
  const restored = await db.prepare(`UPDATE OR IGNORE collector_accounts SET removed_at=NULL,enabled=1,
   home=CASE WHEN ?2 THEN ?3 ELSE home END,updated_at=?4 WHERE id=?1 AND removed_at IS NOT NULL AND ${fitsCap('?1', '?5')}`)
   .bind(id, homeGiven ? 1 : 0, home, now, MAX_COLLECTOR_CARDS).run();
  if (restored.meta.changes === 1) {
   const row = await db.prepare('SELECT home FROM collector_accounts WHERE id=?').bind(id).first<{home: string | null}>();
   return Response.json({id, home: row?.home ?? null, restored: true}, {status: 200});
  }
  if (await insertAccount(db, id, provider, label, home, now)) return Response.json({id, home, restored: false}, {status: 201});
  const row = await db.prepare('SELECT removed_at,home FROM collector_accounts WHERE id=?').bind(id).first<{removed_at: number | null; home: string | null}>();
  if (row && row.removed_at === null) throw new InputError('collector_account_conflict', 409);
  const conflict = await liveConflict(db, id, provider, row && !homeGiven ? row.home : home);
  if (conflict) throw new InputError(conflict, 409);
  throw new InputError('collector_card_limit', 422);
 }

 only(body, ['action', 'id']);
 if (!['disable', 'enable', 'remove'].some(action => action === body.action) ||
     typeof body.id !== 'string' || !/^[a-f0-9-]{36}$/.test(body.id)) throw new InputError();
 const removedAt = body.action === 'remove' ? now : null;
 const result = await db.prepare(`UPDATE collector_accounts SET enabled=?,removed_at=?,updated_at=?
  WHERE id=? AND removed_at IS NULL`).bind(body.action === 'enable' ? 1 : 0, removedAt, now, body.id).run();
 if (!result.meta.changes) throw new InputError('not_found', 404);
 return Response.json({ok: true});
}

/**
 * POST /api/ext/collector-accounts: the collector registers its local config accounts before it
 * relies on the dashboard roster. Additive and idempotent: live rows (and their HOME / enabled
 * state) belong to Settings, soft-removed rows stay removed, and nothing is deleted for room.
 */
export async function seedCollectorAccounts(db: D1Database, deviceId: string, body: Record<string, unknown>, now: number) {
 only(body, ['accounts']);
 if (!Array.isArray(body.accounts) || body.accounts.length > MAX_COLLECTOR_CARDS) throw new InputError();
 const items = body.accounts.map(raw => {
  const item = object(raw);
  only(item, ['provider', 'label', 'home']);
  return accountInput(item);
 });
 if (new Set(items.map(({provider, label}) => `${provider}\0${label}`)).size !== items.length) throw new InputError('duplicate_account_label');
 // Within the device limit: a collector seeds once per start and retries only after failures.
 if (await rateLimited(db, `ext-seed:${deviceId}`, 10, now)) return Response.json({error: 'rate_limited'}, {status: 429, headers: {'Retry-After': '60'}});
 const results: {provider: Provider; label: string; result: SeedResult}[] = [];
 for (const {provider, label, home} of items) {
  const id = await collectorCardId(provider, label);
  let result: SeedResult;
  if (await insertAccount(db, id, provider, label, home, now)) result = 'added';
  else {
   const row = await db.prepare('SELECT removed_at FROM collector_accounts WHERE id=?').bind(id).first<{removed_at: number | null}>();
   result = row ? row.removed_at === null ? 'exists' : 'removed' : await liveConflict(db, id, provider, home) ?? 'collector_card_limit';
  }
  results.push({provider, label, result});
 }
 return Response.json({...await deviceCollectorAccounts(db), results});
}
