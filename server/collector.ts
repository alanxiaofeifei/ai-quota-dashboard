// POST /api/ext/collect: one card per (provider, account), fed by the headless collector.
import { collectorItems, collectorTargets, MAX_COLLECTOR_CARDS, parseCollect, resetCreditView, type Observation } from '../shared/collector';
import { preset } from '../shared/catalog';
import { InputError, type QuotaItem, type Snapshot } from '../shared/contracts';
import { allowsCollectorCard, collectorCardCount, collectorCardId } from './collector-accounts';
import { snapshotStatement } from './db';

export { collectorCardId } from './collector-accounts';

function snapshotOf(observation: Observation, items: QuotaItem[], accountLabel: string, now: number): Snapshot {
 const credits = observation.resetCredits;
 return {
  accountLabel, items, source: 'collector', observedAt: observation.observedAt, fetchedAt: new Date(now).toISOString(),
  staleAfter: collectorTargets[observation.provider].staleAfter,
  // nextExpiresAt is stored as of the observation; readers recompute it against their own clock.
  facts: {accountLabel, ...(observation.accountEmail ? {accountEmail: observation.accountEmail} : {}), source: 'collector', plan: observation.plan, resetCredits: credits ? {availableCount: credits.availableCount, nextExpiresAt: resetCreditView(credits, Date.parse(observation.observedAt)).nextExpiresAt, credits: credits.credits, ...(credits.moreExpiries ? {moreExpiries: credits.moreExpiries} : {})} : null},
 };
}

export async function ingestCollect(db: D1Database, deviceId: string, body: unknown, now: number) {
 const observation = parseCollect(body, now), {provider, account, observedAt, error} = observation, target = collectorTargets[provider];
 const id = await collectorCardId(provider, account);
 const row = await db.prepare('SELECT config_json FROM providers WHERE id=?').bind(id).first<{config_json: string}>();
 const saved = await db.prepare('SELECT observed_at FROM snapshots WHERE provider_id=?').bind(id).first<{observed_at: string}>();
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
  db.prepare(`INSERT OR IGNORE INTO providers(id,provider_type,label,category,source_mode,config_json,created_at,updated_at) SELECT ?1,?2,?3,'subscription','collector',?4,?5,?6 WHERE ${allowsCollectorCard('?1')} AND (EXISTS(SELECT 1 FROM collector_accounts WHERE id=?1) OR ${collectorCardCount}<?7)`)
   .bind(id, target.type, target.cardLabel, JSON.stringify({region: 'cn', accountLabel: account, usageUrl, collector: JSON.parse(state)}), now, now, MAX_COLLECTOR_CARDS),
  db.prepare(`UPDATE providers SET config_json=json_set(config_json,'$.collector',json(?)),updated_at=? WHERE id=? AND COALESCE(json_extract(config_json,'$.collector.attemptAt'),'')<=? AND NOT EXISTS(SELECT 1 FROM snapshots WHERE provider_id=providers.id AND observed_at>?) AND ${allowsCollectorCard('providers.id')}`)
   .bind(state, now, id, observedAt, observedAt),
  db.prepare('UPDATE devices SET last_seen=? WHERE id=?').bind(now, deviceId),
  // Marks the device so its heartbeat cannot hide an offline browser extension.
  db.prepare('INSERT OR IGNORE INTO meta(key,value,updated_at) VALUES(?,?,?)').bind(`collector_device:${deviceId}`, '1', now),
 ];
 // A failure never touches the snapshot: the last good values and their time are kept.
 // The account label follows the card, which the owner may have renamed.
 if (!error) {
  const windowIds = Object.values(target.windows).map(({item}) => item);
  statements.push(snapshotStatement(db, id, snapshotOf(observation, collectorItems(observation), config?.accountLabel ?? account, now), now, windowIds));
 }
 const results = await db.batch(statements);
 const wroteObservation = results[error ? 1 : results.length - 1].meta.changes === 1;
 if (!wroteObservation &&
     !await db.prepare(`SELECT 1 WHERE ${allowsCollectorCard('?1')}`).bind(id).first()) {
  throw new InputError('collector_account_inactive', 422);
 }
 if (!row && !await db.prepare('SELECT id FROM providers WHERE id=?').bind(id).first()) throw new InputError('collector_card_limit', 422);
 // The write that carries this observation (the failure state, or the snapshot) must have happened.
 if (!wroteObservation) throw new InputError('older_observation', 409);
 return {accepted: true};
}
