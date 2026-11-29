// POST /api/ext/collect: one card per (provider, account), fed by the headless collector.
import { collectorItems, collectorTargets, MAX_COLLECTOR_CARDS, mergeItems, parseCollect, resetCreditView, type Observation } from '../shared/collector';
import { preset } from '../shared/catalog';
import { InputError, type QuotaItem, type Snapshot } from '../shared/contracts';
import { snapshotStatement } from './db';

// Deterministic UUID-shaped id: concurrent first pushes converge on the same row.
export async function collectorCardId(provider: string, account: string): Promise<string> {
 const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`quota:collector\0${provider}\0${account}`)));
 const hex = Array.from(hash.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
 return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function snapshotOf(observation: Observation, items: QuotaItem[], accountLabel: string, now: number): Snapshot {
 const credits = observation.resetCredits;
 return {
  accountLabel, items, source: 'collector', observedAt: observation.observedAt, fetchedAt: new Date(now).toISOString(),
  staleAfter: collectorTargets[observation.provider].staleAfter,
  // nextExpiresAt is stored as of the observation; readers recompute it against their own clock.
  facts: {accountLabel, source: 'collector', plan: observation.plan, resetCredits: credits ? {availableCount: credits.availableCount, nextExpiresAt: resetCreditView(credits, Date.parse(observation.observedAt)).nextExpiresAt, credits: credits.credits, ...(credits.moreExpiries ? {moreExpiries: credits.moreExpiries} : {})} : null},
 };
}

export async function ingestCollect(db: D1Database, deviceId: string, body: unknown, now: number) {
 const observation = parseCollect(body, now), {provider, account, observedAt, error} = observation, target = collectorTargets[provider];
 const id = await collectorCardId(provider, account);
 const row = await db.prepare('SELECT config_json FROM providers WHERE id=?').bind(id).first<{config_json: string}>();
 const saved = await db.prepare('SELECT source,observed_at,items_json FROM snapshots WHERE provider_id=?').bind(id).first<{source: string; observed_at: string; items_json: string}>();
 const config = row ? JSON.parse(row.config_json) : null;
 // Values only compete with stored values; a failure must also be newer than the last recorded attempt.
 // This early answer is repeated as SQL predicates below, which decide when pushes race.
 const newest = [saved?.observed_at, error ? config?.collector?.attemptAt : undefined].filter(Boolean).sort().at(-1);
 if (newest && newest > observedAt) throw new InputError('older_observation', 409);

 const state = JSON.stringify({provider, account, error, attemptAt: observedAt});
 const spec = preset(target.type);
 const usageUrl = provider === 'codex' ? spec.extraUsageUrl! : spec.usageUrl;
 const statements = [
  // The card limit is part of the insert, so concurrent first pushes cannot exceed it.
  db.prepare("INSERT OR IGNORE INTO providers(id,provider_type,label,category,source_mode,config_json,created_at,updated_at) SELECT ?,?,?,'subscription','collector',?,?,? WHERE (SELECT COUNT(*) FROM providers WHERE source_mode='collector')<?")
   .bind(id, target.type, target.cardLabel, JSON.stringify({region: 'cn', accountLabel: account, usageUrl, collector: JSON.parse(state)}), now, now, MAX_COLLECTOR_CARDS),
  db.prepare("UPDATE providers SET config_json=json_set(config_json,'$.collector',json(?)),updated_at=? WHERE id=? AND COALESCE(json_extract(config_json,'$.collector.attemptAt'),'')<=? AND NOT EXISTS(SELECT 1 FROM snapshots WHERE provider_id=providers.id AND observed_at>?)")
   .bind(state, now, id, observedAt, observedAt),
  db.prepare('UPDATE devices SET last_seen=? WHERE id=?').bind(now, deviceId),
  // Marks the device so its heartbeat cannot hide an offline browser extension.
  db.prepare('INSERT OR IGNORE INTO meta(key,value,updated_at) VALUES(?,?,?)').bind(`collector_device:${deviceId}`, '1', now),
 ];
 // A failure never touches the snapshot: the last good values and their time are kept.
 // The account label follows the card, which the owner may have renamed.
 if (!error) {
  const previous = saved?.source === 'collector' ? {items: JSON.parse(saved.items_json) as QuotaItem[], observedAt: saved.observed_at} : null;
  const items = mergeItems(provider, collectorItems(observation), observedAt, previous);
  statements.push(snapshotStatement(db, id, snapshotOf(observation, items, config?.accountLabel ?? account, now), now, true));
 }
 const results = await db.batch(statements);
 if (!row && !await db.prepare('SELECT id FROM providers WHERE id=?').bind(id).first()) throw new InputError('collector_card_limit', 422);
 // The write that carries this observation (the failure state, or the snapshot) must have happened.
 if (results[error ? 1 : results.length - 1].meta.changes !== 1) throw new InputError('older_observation', 409);
 return {accepted: true};
}
