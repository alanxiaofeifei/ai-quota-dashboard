import { accountEmail, collectorAccountLabel, isolatedHome, isCollectorProvider, MAX_COLLECTOR_CARDS, type CollectorAccount, type CollectorAccountStatus } from '../shared/collector-accounts';
import { InputError, only } from '../shared/contracts';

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
 const {results} = await db.prepare('SELECT id,provider,label,home,enabled,removed_at FROM collector_accounts ORDER BY created_at,id').all<Row & {removed_at: number | null}>();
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
  WHERE a.removed_at IS NULL ORDER BY a.created_at,a.id`).all<Row & {
   attempt_at: string | null; error: string | null; observed_at: string | null; email: string | null;
  }>();
 const accounts: CollectorAccountStatus[] = results.map(row => {
  const error = row.attempt_at && (!row.observed_at || row.attempt_at >= row.observed_at) ? row.error : null;
  return {...project(row), accountEmail: accountEmail(row.email), lastObservedAt: row.attempt_at && (!row.observed_at || row.attempt_at >= row.observed_at) ? row.attempt_at : row.observed_at,
   loginState: error === 'login_required' ? 'login_required' : error ? 'unknown' : row.observed_at ? 'ok' : 'never'};
 });
 return {accounts};
}

export async function changeCollectorAccounts(db: D1Database, body: Record<string, unknown>, now: number) {
 const rate = await db.prepare(`INSERT INTO auth_rate(id,hits,reset_at) VALUES('operator:collector-accounts',1,?)
  ON CONFLICT(id) DO UPDATE SET hits=CASE WHEN reset_at<=? THEN 1 ELSE hits+1 END,
  reset_at=CASE WHEN reset_at<=? THEN excluded.reset_at ELSE reset_at END RETURNING hits`)
  .bind(now + 60000, now, now).first<{hits: number}>();
 if (!rate || rate.hits > 60) return Response.json({error: 'rate_limited'}, {status: 429, headers: {'Retry-After': '60'}});

 if (body.action === 'add') {
  only(body, ['action', 'provider', 'label', 'home']);
  const {provider} = body, label = collectorAccountLabel(body.label);
  if (!isCollectorProvider(provider)) throw new InputError('invalid_provider');
  if (!label) throw new InputError('invalid_account_label');
  const home = provider === 'antigravity' ? isolatedHome(body.home) : null;
  if (provider === 'antigravity' ? home === null : body.home !== undefined) throw new InputError('invalid_home');
  const id = await collectorCardId(provider, label);
  const inserted = await db.prepare(`INSERT OR IGNORE INTO collector_accounts(id,provider,label,home,created_at,updated_at)
   SELECT ?1,?2,?3,?4,?5,?5 WHERE EXISTS(SELECT 1 FROM providers WHERE id=?1 AND source_mode='collector')
    OR ${collectorCardCount}<?6`).bind(id, provider, label, home, now, MAX_COLLECTOR_CARDS).run();
  if (inserted.meta.changes === 1) return Response.json({id}, {status: 201});
  const conflict = await db.prepare(`SELECT id FROM collector_accounts WHERE id=?1 OR (
    removed_at IS NULL AND (home=?2 OR (provider=?3 AND provider IN ('codex','claude')))
   ) LIMIT 1`).bind(id, home, provider).first();
  if (conflict) throw new InputError('collector_account_conflict', 409);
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
