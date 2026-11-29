// Real SQLite executes the production SQL. Only the D1 transport is replaced.
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync } from 'node:fs';
export function database(migrate=true): D1Database {
 const sqlite=new DatabaseSync(':memory:');
 sqlite.exec(readFileSync(new URL('../../migrations/0001_init.sql',import.meta.url),'utf8'));
 if(migrate)sqlite.exec(readFileSync(new URL('../../migrations/0002_sync.sql',import.meta.url),'utf8'));
 sqlite.exec(readFileSync(new URL('../../migrations/0003_extension_accounts.sql',import.meta.url),'utf8'));
 sqlite.exec(readFileSync(new URL('../../migrations/0004_collector_accounts.sql',import.meta.url),'utf8'));
 sqlite.exec(readFileSync(new URL('../../migrations/0005_collector_primary_home.sql',import.meta.url),'utf8'));
 const make=(sql: string,values: SQLInputValue[]=[]): D1PreparedStatement=>{
  const statement=()=>sqlite.prepare(sql);
  const run=()=>{const info=statement().run(...values);return {success:true,results:[],meta:{changes:Number(info.changes),last_row_id:Number(info.lastInsertRowid),duration:0,rows_read:0,rows_written:0,size_after:0,changed_db:true}}};
  return {
   bind(...v:unknown[]){return make(sql,v as SQLInputValue[])},
   async first<T>(column?:string):Promise<T|null>{const row=statement().get(...values);return row?(column?row[column]:row) as T:null},
   async all<T>():Promise<D1Result<T>> {return {...runMetadata(),results:statement().all(...values) as T[]}},
   async run<T>():Promise<D1Result<T>> {return run() as D1Result<T>},
   async raw<T>():Promise<T[]> {return statement().all(...values).map(Object.values) as T[]}
  } as D1PreparedStatement;
 };
 // D1 runs write transactions one at a time; concurrent batches queue here.
 let writes: Promise<unknown>=Promise.resolve();
 const transaction=async<T>(statements:D1PreparedStatement[]):Promise<D1Result<T>[]>=>{sqlite.exec('BEGIN');try{const results=[];for(const s of statements)results.push(await s.run<T>());sqlite.exec('COMMIT');return results}catch(e){sqlite.exec('ROLLBACK');throw e}};
 const runMetadata=()=>({success:true as const,meta:{changes:0,last_row_id:0,duration:0,rows_read:0,rows_written:0,size_after:0,changed_db:false}});
 return {
  prepare:make,
  batch<T>(statements:D1PreparedStatement[]):Promise<D1Result<T>[]> {const result=writes.then(()=>transaction<T>(statements));writes=result.catch(()=>{});return result},
  async exec(sql:string){sqlite.exec(sql);return {count:1,duration:0}}
 } as D1Database;
}
