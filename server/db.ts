import { accountEmail } from '../shared/collector-accounts';
import { allowsCollectorCard } from './collector-accounts';
import { officialUrl } from '../shared/catalog';
import { STALE_RETENTION_MS } from '../shared/collector';
import { type Provider, type Snapshot, type ErrorCode } from '../shared/contracts';
interface Row {
 id: string; provider_type: string; label: string; source_mode: Provider['source']; config_json: string; next_allowed_fetch_ms: number;
 provider_id: string | null; last_check_at: number | null; last_check_status: string | null; last_error_code: ErrorCode | null;
 source: Snapshot['source'] | null; items_json: string | null; facts_json: string | null; fetched_at: string | null; observed_at: string | null; stale_after: number | null;
}
export async function overview(db: D1Database, includeAccountEmail = false): Promise<Provider[]> {
 const result=await db.prepare(`SELECT p.*,s.source,s.items_json,s.facts_json,s.fetched_at,s.observed_at,s.stale_after
 FROM providers p LEFT JOIN snapshots s ON s.provider_id=p.id WHERE p.enabled=1 AND ${allowsCollectorCard('p.id')} ORDER BY p.sort_order,p.created_at,p.id`).all<Row>();
 const credentials=(await db.prepare('SELECT provider_id,slot,last_check_at,last_check_status,last_error_code FROM credentials').all<{provider_id:string;slot:string;last_check_at:number|null;last_check_status:string;last_error_code:ErrorCode|null}>()).results;
 const pages=(await db.prepare('SELECT provider_id,snapshot_json FROM extension_snapshots').all<{provider_id:string;snapshot_json:string}>()).results;
 return result.results.map(r=>{
 const slots=credentials.filter(c=>c.provider_id===r.id),c=slots.find(c=>c.last_error_code)||slots.find(c=>c.slot==='management')||slots[0];
 const config=JSON.parse(r.config_json);const {accountEmail: storedEmail,...facts}:Snapshot['facts']=JSON.parse(r.facts_json??'{}');
 const email=includeAccountEmail&&config.collector&&r.source==='collector'?accountEmail(storedEmail):null;
 const apiSnapshot:Snapshot|null=r.items_json===null?null:{accountLabel:facts.accountLabel??'默认账户',items:JSON.parse(r.items_json),facts,source:r.source!,observedAt:r.observed_at!,fetchedAt:r.fetched_at!,staleAfter:r.stale_after!};
 const page=pages.find(x=>x.provider_id===r.id);const pageSnapshot:Snapshot|null=page?JSON.parse(page.snapshot_json):null;
 const usePage=!!pageSnapshot&&(!apiSnapshot||apiSnapshot.items[0]?.amount==null);
 const snapshot=usePage?{...pageSnapshot!,facts:{...(apiSnapshot?.facts??{}),...pageSnapshot!.facts},items:[...pageSnapshot!.items,...(apiSnapshot?.items.filter(i=>!pageSnapshot!.items.some(pageItem=>pageItem.id===i.id))??[])]}:apiSnapshot;
 // A collector failure only matters while no newer snapshot has replaced it.
 const collector=config.collector?{...config.collector,error:config.collector.error&&(!snapshot||config.collector.attemptAt>=snapshot.observedAt)?config.collector.error:null}:undefined;
 return {...(email?{accountEmail:email}:{}),...(collector?{collector}:{}),id:r.id,accountLabel:config.accountLabel??'默认账户',usageUrl:config.usageUrl??officialUrl(r.provider_type,config.region??'cn'),type:r.provider_type,label:r.label,source:snapshot?.source??r.source_mode,region:JSON.parse(r.config_json).region??'cn',nextAllowedFetch:r.next_allowed_fetch_ms,
 credentialSlots:slots.map(c=>c.slot),credential:{configured:slots.length>0,lastCheckAt:c?.last_check_at??null,lastCheckStatus:c?.last_check_status??'unverified',lastErrorCode:c?.last_error_code??null},
 snapshot};
 });
}

// Read carried windows in the upsert itself so a concurrent snapshot cannot be lost.
// The complete list of window ids preserves the provider's order when a window is missing.
const collectorSnapshotValues = `SELECT ?1,?2,(
 SELECT json_group_array(json(item)) FROM (
  SELECT CASE WHEN previous.value IS NOT NULL
   AND NOT (json_extract(saved.facts_json,'$.accountEmail') IS NOT NULL
     AND json_extract(?4,'$.accountEmail') IS NOT NULL
     AND json_extract(saved.facts_json,'$.accountEmail')<>json_extract(?4,'$.accountEmail'))
   AND json_extract(previous.value,'$.amount') IS NOT NULL
   AND COALESCE(json_extract(previous.value,'$.state'),'stale')='stale'
   AND COALESCE(json_extract(previous.value,'$.observedAt'),saved.observed_at)>=?10
   AND (incoming.value IS NULL OR json_extract(incoming.value,'$.state')='unknown')
  THEN json_set(previous.value,'$.state','stale','$.observedAt',COALESCE(json_extract(previous.value,'$.observedAt'),saved.observed_at))
  ELSE incoming.value END AS item
  FROM json_each(?9) AS window_id
  LEFT JOIN json_each(?3) AS incoming ON json_extract(incoming.value,'$.id')=window_id.value
  LEFT JOIN snapshots AS saved ON saved.provider_id=?1 AND saved.source='collector'
  LEFT JOIN json_each(saved.items_json) AS previous ON json_extract(previous.value,'$.id')=window_id.value
  ORDER BY window_id.key
 ) WHERE item IS NOT NULL
),?4,?5,?6,?7,?8 WHERE EXISTS(SELECT 1 FROM providers WHERE id=?1) AND ${allowsCollectorCard('?1')}`;

export function snapshotStatement(db: D1Database,id: string,s: Snapshot,now: number,collectorWindowIds?: string[]) {
 const values = [id,s.source,JSON.stringify(s.items),JSON.stringify(s.facts),s.fetchedAt,s.observedAt,s.staleAfter,now];
 if (collectorWindowIds) values.push(JSON.stringify(collectorWindowIds),new Date(Date.parse(s.observedAt)-STALE_RETENTION_MS).toISOString());
 return db.prepare(`INSERT INTO snapshots(provider_id,source,items_json,facts_json,fetched_at,observed_at,stale_after,updated_at)
 ${collectorWindowIds?collectorSnapshotValues:'VALUES(?,?,?,?,?,?,?,?)'} ON CONFLICT(provider_id) DO UPDATE SET source=excluded.source,items_json=excluded.items_json,
 facts_json=excluded.facts_json,fetched_at=excluded.fetched_at,observed_at=excluded.observed_at,stale_after=excluded.stale_after,updated_at=excluded.updated_at
 WHERE excluded.observed_at>=snapshots.observed_at`).bind(...values);
}
export async function claimRefresh(db: D1Database,id: string,now: number): Promise<boolean> {
 const r=await db.prepare('UPDATE providers SET next_allowed_fetch_ms=? WHERE id=? AND next_allowed_fetch_ms<=?').bind(now+60000,id,now).run();
 return r.meta.changes===1;
}
export async function deferRefresh(db: D1Database,id: string,until: number) {
 await db.prepare('UPDATE providers SET next_allowed_fetch_ms=MAX(next_allowed_fetch_ms,?) WHERE id=?').bind(until,id).run();
}
export async function checkStatus(db: D1Database,id: string,now: number,error: ErrorCode | null) {
 await db.prepare('UPDATE credentials SET last_check_at=?,last_check_status=?,last_error_code=?,updated_at=? WHERE provider_id=?').bind(now,error??'ok',error,now,id).run();
}
export async function concurrent<T>(items: T[], limit: number, fn: (item: T)=>Promise<void>): Promise<void> {
 let next=0;
 await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{while(next<items.length){const item=items[next++];await fn(item)}}));
}
