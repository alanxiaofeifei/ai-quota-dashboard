// POST /api/ext/collect: one card per (provider, account), fed by the headless collector.
import { collectorItems, collectorTargets, MAX_COLLECTOR_CARDS, parseCollect, resetCreditView, type Observation } from '../shared/collector';
import { preset } from '../shared/catalog';
import { InputError, type Snapshot } from '../shared/contracts';
import { snapshotStatement } from './db';

// Deterministic UUID-shaped id: concurrent first pushes converge on the same row.
export async function collectorCardId(provider: string, account: string): Promise<string> {
 const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`quota:collector\0${provider}\0${account}`)));
 const hex = Array.from(hash.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
 return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function snapshotOf(observation: Observation, accountLabel: string, now: number): Snapshot {
 const credits = observation.resetCredits;
 return {
  accountLabel, items: collectorItems(observation), source: 'collector', observedAt: observation.observedAt, fetchedAt: new Date(now).toISOString(),
  staleAfter: collectorTargets[observation.provider].staleAfter,
  // nextExpiresAt is stored as of the observation; readers recompute it against their own clock.
  facts: {accountLabel, source: 'collector', plan: observation.plan, resetCredits: credits ? {availableCount: credits.availableCount, nextExpiresAt: resetCreditView(credits, Date.parse(observation.observedAt)).nextExpiresAt, credits: credits.credits} : null},
 };
}

export async function ingestCollect(db: D1Database, deviceId: string, body: unknown, now: number) {
 const observation = parseCollect(body, now), {provider, account, observedAt, error} = observation, target = collectorTargets[provider];
 const id = await collectorCardId(provider, account);
 const row = await db.prepare('SELECT config_json FROM providers WHERE id=?').bind(id).first<{config_json: string}>();
 if (!row) {
  const count = await db.prepare("SELECT COUNT(*) AS n FROM providers WHERE source_mode='collector'").first<{n: number}>();
  if ((count?.n ?? 0) >= MAX_COLLECTOR_CARDS) throw new InputError('collector_card_limit', 422);
 }
 const saved = await db.prepare('SELECT observed_at FROM snapshots WHERE provider_id=?').bind(id).first<{observed_at: string}>();
 const config = row ? JSON.parse(row.config_json) : null;
 // Values only compete with stored values; a failure must also be newer than the last recorded attempt.
 const newest = [saved?.observed_at, error ? config?.collector?.attemptAt : undefined].filter(Boolean).sort().at(-1);
 if (newest && newest > observedAt) throw new InputError('older_observation', 409);

 const state = JSON.stringify({provider, account, error, attemptAt: observedAt});
 const spec = preset(target.type);
 const usageUrl = provider === 'codex' ? spec.extraUsageUrl! : spec.usageUrl;
 const statements = [
  db.prepare("INSERT OR IGNORE INTO providers(id,provider_type,label,category,source_mode,config_json,created_at,updated_at) VALUES(?,?,?,'subscription','collector',?,?,?)")
   .bind(id, target.type, target.cardLabel, JSON.stringify({region: 'cn', accountLabel: account, usageUrl, collector: JSON.parse(state)}), now, now),
  db.prepare("UPDATE providers SET config_json=json_set(config_json,'$.collector',json(?)),updated_at=? WHERE id=? AND COALESCE(json_extract(config_json,'$.collector.attemptAt'),'')<=?")
   .bind(state, now, id, observedAt),
  db.prepare('UPDATE devices SET last_seen=? WHERE id=?').bind(now, deviceId),
  // Marks the device so its heartbeat cannot hide an offline browser extension.
  db.prepare('INSERT OR IGNORE INTO meta(key,value,updated_at) VALUES(?,?,?)').bind(`collector_device:${deviceId}`, '1', now),
 ];
 // A failure never touches the snapshot: the last good values and their time are kept.
 // The account label follows the card, which the owner may have renamed.
 if (!error) statements.push(snapshotStatement(db, id, snapshotOf(observation, config?.accountLabel ?? account, now), now));
 const results = await db.batch(statements);
 if (!error && results.at(-1)!.meta.changes !== 1) throw new InputError('older_observation', 409);
 return {accepted: true};
}
