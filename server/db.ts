import { officialUrl } from '../shared/catalog';
import { type Provider, type Snapshot, type ErrorCode } from '../shared/contracts';
interface Row {
 id: string; provider_type: string; label: string; source_mode: Provider['source']; config_json: string; next_allowed_fetch_ms: number;
 provider_id: string | null; last_check_at: number | null; last_check_status: string | null; last_error_code: ErrorCode | null;
 source: Snapshot['source'] | null; items_json: string | null; facts_json: string | null; fetched_at: string | null; observed_at: string | null; stale_after: number | null;
}
export async function overview(db: D1Database): Promise<Provider[]> {
 const result=await db.prepare(`SELECT p.*,s.source,s.items_json,s.facts_json,s.fetched_at,s.observed_at,s.stale_after
 FROM providers p LEFT JOIN snapshots s ON s.provider_id=p.id WHERE p.enabled=1 ORDER BY p.sort_order,p.created_at,p.id`).all<Row>();
 const credentials=(await db.prepare('SELECT provider_id,slot,last_check_at,last_check_status,last_error_code FROM credentials').all<{provider_id:string;slot:string;last_check_at:number|null;last_check_status:string;last_error_code:ErrorCode|null}>()).results;
 const pages=(await db.prepare('SELECT provider_id,snapshot_json FROM extension_snapshots').all<{provider_id:string;snapshot_json:string}>()).results;
 return result.results.map(r=>{
 const slots=credentials.filter(c=>c.provider_id===r.id),c=slots.find(c=>c.last_error_code)||slots.find(c=>c.slot==='management')||slots[0];
 const config=JSON.parse(r.config_json);const apiSnapshot:Snapshot|null=r.items_json===null?null:{accountLabel:JSON.parse(r.facts_json??'{}').accountLabel??'默认账户',items:JSON.parse(r.items_json),facts:JSON.parse(r.facts_json??'{}'),source:r.source!,observedAt:r.observed_at!,fetchedAt:r.fetched_at!,staleAfter:r.stale_after!};
 const page=pages.find(x=>x.provider_id===r.id);const pageSnapshot:Snapshot|null=page?JSON.parse(page.snapshot_json):null;
 const usePage=!!pageSnapshot&&(!apiSnapshot||apiSnapshot.items[0]?.amount==null);
 const snapshot=usePage?{...pageSnapshot!,facts:{...(apiSnapshot?.facts??{}),...pageSnapshot!.facts},items:[...pageSnapshot!.items,...(apiSnapshot?.items.filter(i=>!pageSnapshot!.items.some(pageItem=>pageItem.id===i.id))??[])]}:apiSnapshot;
 // A collector failure only matters while no newer snapshot has replaced it.
 const collector=config.collector?{...config.collector,error:config.collector.error&&(!snapshot||config.collector.attemptAt>=snapshot.observedAt)?config.collector.error:null}:undefined;
 return {...(collector?{collector}:{}),id:r.id,accountLabel:config.accountLabel??'默认账户',usageUrl:config.usageUrl??officialUrl(r.provider_type,config.region??'cn'),type:r.provider_type,label:r.label,source:snapshot?.source??r.source_mode,region:JSON.parse(r.config_json).region??'cn',nextAllowedFetch:r.next_allowed_fetch_ms,
 credentialSlots:slots.map(c=>c.slot),credential:{configured:slots.length>0,lastCheckAt:c?.last_check_at??null,lastCheckStatus:c?.last_check_status??'unverified',lastErrorCode:c?.last_error_code??null},
 snapshot};
 });
}

// `ifCard` makes the write a no-op (not a foreign-key error) when the card was not created.
export function snapshotStatement(db: D1Database,id: string,s: Snapshot,now: number,ifCard=false) {
 return db.prepare(`INSERT INTO snapshots(provider_id,source,items_json,facts_json,fetched_at,observed_at,stale_after,updated_at)
 ${ifCard?'SELECT ?1,?2,?3,?4,?5,?6,?7,?8 WHERE EXISTS(SELECT 1 FROM providers WHERE id=?1)':'VALUES(?,?,?,?,?,?,?,?)'} ON CONFLICT(provider_id) DO UPDATE SET source=excluded.source,items_json=excluded.items_json,
 facts_json=excluded.facts_json,fetched_at=excluded.fetched_at,observed_at=excluded.observed_at,stale_after=excluded.stale_after,updated_at=excluded.updated_at
 WHERE excluded.observed_at>=snapshots.observed_at`).bind(id,s.source,JSON.stringify(s.items),JSON.stringify(s.facts),s.fetchedAt,s.observedAt,s.staleAfter,now);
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
