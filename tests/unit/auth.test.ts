import { beforeAll,describe,it,expect,vi } from 'vitest';
import { verifyAccess } from '../../server/auth';
import worker, { type Env } from '../../worker/index';
import { base64 } from '../../server/security';
let pair:CryptoKeyPair,jwk:JsonWebKey;
const b64url=(s:string)=>base64(new TextEncoder().encode(s)).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
beforeAll(async()=>{pair=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);jwk=await crypto.subtle.exportKey('jwk',pair.publicKey)});
function config(){return {CF_ACCESS_TEAM_DOMAIN:`test-${crypto.randomUUID()}.cloudflareaccess.com`,CF_ACCESS_AUD:'synthetic-audience',OWNER_EMAIL:'owner@example.invalid'}}
async function token(env: ReturnType<typeof config>,claims:Record<string,unknown>={},header:Record<string,unknown>={}) {
 const now=Math.floor(Date.now()/1000);const h=b64url(JSON.stringify({alg:'RS256',kid:'first',...header})),p=b64url(JSON.stringify({iss:`https://${env.CF_ACCESS_TEAM_DOMAIN}`,aud:[env.CF_ACCESS_AUD],exp:now+3600,nbf:now-1,email:'OWNER@example.invalid',...claims}));
 const s=await crypto.subtle.sign('RSASSA-PKCS1-v1_5',pair.privateKey,new TextEncoder().encode(`${h}.${p}`));return `${h}.${p}.${base64(new Uint8Array(s)).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_')}`;
}
function mockKeys(kid='first'){vi.mocked(fetch).mockResolvedValue(Response.json({keys:[{...jwk,kid}]}))}
describe('Cloudflare Access JWT',()=>{
 it('accepts valid RS256, audience array, and case-insensitive owner',async()=>{const env=config();mockKeys();expect(await verifyAccess(await token(env),env)).toBe(200);expect(fetch).toHaveBeenCalledWith(`https://${env.CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`,expect.objectContaining({redirect:'manual'}))});
 it.each([
  [{aud:['wrong']},401],[{iss:'https://wrong.cloudflareaccess.com'},401],[{exp:1},401],[{exp:'9999999999'},401],
  [{nbf:9999999999},401],[{nbf:'1'},401],[{email:'other@example.invalid'},403],[{email:null},403]
 ])('rejects invalid claims %j',async(claims,status)=>{const env=config();mockKeys();expect(await verifyAccess(await token(env,claims),env)).toBe(status)});
 it('applies only 30 seconds of clock skew',async()=>{const env=config(),now=Math.floor(Date.now()/1000);mockKeys();expect(await verifyAccess(await token(env,{exp:now-29,nbf:now+29}),env)).toBe(200);expect(await verifyAccess(await token(env,{exp:now-31}),env)).toBe(401)});
 it.each(['none','HS256','RS512'])('rejects algorithm %s before fetching keys',async alg=>{const env=config();expect(await verifyAccess(await token(env,{}, {alg}),env)).toBe(401);expect(fetch).not.toHaveBeenCalled()});
 it('rejects forged signatures',async()=>{const env=config();mockKeys();const valid=await token(env);expect(await verifyAccess(valid.slice(0,-20)+'AAAAAAAAAAAAAAAAAAAA',env)).toBe(401)});
 it('caches JWKS one hour and refreshes once for an unknown kid',async()=>{
  const env=config();mockKeys();expect(await verifyAccess(await token(env),env)).toBe(200);expect(await verifyAccess(await token(env),env)).toBe(200);expect(fetch).toHaveBeenCalledTimes(1);
  mockKeys('rotated');expect(await verifyAccess(await token(env,{}, {kid:'rotated'}),env)).toBe(200);expect(fetch).toHaveBeenCalledTimes(2);
  expect(await verifyAccess(await token(env,{}, {kid:'missing'}),env)).toBe(401);expect(fetch).toHaveBeenCalledTimes(2);
  const later=Date.now()+3600001;mockKeys('first');expect(await verifyAccess(await token(env,{exp:Math.floor(later/1000)+3600}),env,later)).toBe(200);expect(fetch).toHaveBeenCalledTimes(3);
 });
 it('refreshes once on an initially unknown kid',async()=>{const env=config();vi.mocked(fetch).mockResolvedValueOnce(Response.json({keys:[{...jwk,kid:'old'}]})).mockResolvedValueOnce(Response.json({keys:[{...jwk,kid:'first'}]}));expect(await verifyAccess(await token(env),env)).toBe(200);expect(fetch).toHaveBeenCalledTimes(2)});
 it('fails closed on JWKS errors or invalid team domains',async()=>{const env=config();vi.mocked(fetch).mockRejectedValue(new Error('network'));expect(await verifyAccess(await token(env),env)).toBe(401);expect(await verifyAccess(await token(env),{...env,CF_ACCESS_TEAM_DOMAIN:'evil.invalid/path'})).toBe(401)});
});
describe('Worker auth boundaries',()=>{
 function bindings(mode?:string,access=config()):Env {return {...access,AUTH_MODE:mode,DB:{} as D1Database,ASSETS:{fetch:vi.fn(async()=>new Response('asset')),connect:()=>{throw new Error('unused')}}}}
 it.each([undefined,'password','invalid'])('fails closed for AUTH_MODE=%s except health',async mode=>{
  const env=bindings(mode);
  for(const path of ['/','/api/overview','/assets/main.js'])expect((await worker.fetch(new Request(`https://quota.test${path}`),env)).status).toBe(503);
  expect((await worker.fetch(new Request('https://quota.test/healthz'),env)).status).toBe(200);expect(env.ASSETS.fetch).not.toHaveBeenCalled();expect(fetch).not.toHaveBeenCalled();
 });
 it('gates HTML, API, and static assets in access mode',async()=>{
  const env=bindings('access');for(const path of ['/','/api/overview','/assets/main.js']){
   const r=await worker.fetch(new Request(`https://quota.test${path}`),env);expect(r.status).toBe(401);expect(r.headers.get('Content-Type')).toContain(path.startsWith('/api')?'application/json':'text/html');
   expect(r.headers.get('Cache-Control')).toContain('no-store');expect(r.headers.get('Content-Security-Policy')).toContain("script-src 'self'");
  }expect(env.ASSETS.fetch).not.toHaveBeenCalled();expect(fetch).not.toHaveBeenCalled();
 });
 it('requires complete Access configuration',async()=>{const env=bindings('access');delete env.CF_ACCESS_AUD;expect((await worker.fetch(new Request('https://quota.test/'),env)).status).toBe(503)});
 it('serves assets only after valid owner verification',async()=>{const env=bindings('access');mockKeys();expect((await worker.fetch(new Request('https://quota.test/assets/main.js',{headers:{'Cf-Access-Jwt-Assertion':await token(env as ReturnType<typeof config>)}}),env)).status).toBe(200);expect(env.ASSETS.fetch).toHaveBeenCalledTimes(1)});
 it('demo returns all states and rejects all writes without outbound fetch',async()=>{
  const env=bindings('demo');const r=await worker.fetch(new Request('https://quota.test/api/overview'),env);expect(r.status).toBe(200);const body=await r.json() as {providers:unknown[]};expect(body.providers.length).toBeGreaterThanOrEqual(10);
  for(const path of ['/api/refresh','/api/providers','/api/providers/test','/api/providers/fake/credential']){
   const result=await worker.fetch(new Request(`https://quota.test${path}`,{method:'POST',headers:{Origin:'https://quota.test','Content-Type':'application/json'},body:'{}'}),env);expect(result.status).toBe(403);expect(await result.text()).toContain('demo_read_only');
  }
  expect(fetch).not.toHaveBeenCalled();
 });
});

describe('Access collector Settings and private identity',()=>{
 it('manages two accounts, strictly projects the roster, and keeps soft-removed snapshots',async()=>{
  const {database}=await import('./fake-d1');
  const env:Env={...config(),AUTH_MODE:'access',DB:database(),ASSETS:{} as Fetcher};
  mockKeys();
  const jwt=await token(env as ReturnType<typeof config>);
  const origin='https://quota.test';
  const settings='/api/collector-accounts', overview='/api/overview';
  const owner=(path:string, body?:unknown, from=origin)=>worker.fetch(new Request(origin+path,{
   method:body===undefined?'GET':'POST',headers:{'Cf-Access-Jwt-Assertion':jwt,...(body===undefined?{}:{Origin:from,'Content-Type':'application/json'})},
   ...(body===undefined?{}:{body:JSON.stringify(body)}),
  }),env);
  const {code}=await (await owner('/api/extension',{action:'pair',name:'Synthetic collector'})).json<{code:string}>();
  const bearer=JSON.parse(Buffer.from(code.slice(5),'base64url').toString()).token;
  const device=(path:string, body?:unknown, from?:string)=>worker.fetch(new Request(origin+'/api/ext/'+path,{
   method:body===undefined?'GET':'POST',headers:{Authorization:`Bearer ${bearer}`,...(from?{Origin:from}:{}),...(body===undefined?{}:{'Content-Type':'application/json'})},
   ...(body===undefined?{}:{body:JSON.stringify(body)}),
  }),env);
  expect((await device('collector-accounts')).status).toBe(200);
  expect(await (await device('collector-accounts')).json()).toEqual({configured:false,accounts:[]});
  expect((await device('collector-accounts',undefined,'https://elsewhere.invalid')).status).toBe(403);
  for(const path of [settings,overview,'/settings']){
   expect((await worker.fetch(new Request(origin+path,{headers:{Authorization:`Bearer ${bearer}`}}),env)).status).toBe(401);
  }
  expect((await owner('/api/ext/collector-accounts')).status).toBe(401);
  expect((await worker.fetch(new Request(origin+'/api/ext/collector-accounts',{method:'POST',headers:{'Cf-Access-Jwt-Assertion':jwt,'Content-Type':'application/json'},body:'{"accounts":[]}'}),env)).status).toBe(401);
  expect((await device('collector-accounts',{accounts:[]},'https://elsewhere.invalid')).status).toBe(403);
  expect((await worker.fetch(new Request(origin+'/api/ext/collector-accounts',{method:'POST',headers:{Authorization:`Bearer ${bearer}`,'Content-Type':'text/plain'},body:'{"accounts":[]}'}),env)).status).toBe(415);
  expect(await (await device('collector-accounts',{accounts:[]})).json()).toEqual({configured:false,accounts:[],results:[]});
  const first={action:'add',provider:'antigravity',label:'Synthetic personal',home:'~/.agy-personal'};
  const second={...first,label:'Synthetic work',home:'/home/synthetic/.agy-work'};
  expect((await owner(settings,first,'https://elsewhere.invalid')).status).toBe(403);
  const added=await owner(settings,first);
  expect(added.status).toBe(201);
  const {id}=await added.json<{id:string}>();
  expect((await owner(settings,second)).status).toBe(201);
  expect((await owner(settings,first)).status).toBe(409);
  expect((await owner(settings,{...second,label:'different label'})).status).toBe(409);
  expect((await owner(settings,{...first,label:'third',email:'user@example.com'})).status).toBe(400);
  for(const home of ['../other','~/../escape','/etc/agy','.', '..','/','~/','~/./nested','~/bad\0path']){
   expect((await owner(settings,{...first,label:'bad path',home})).status).toBe(400);
  }
  const at=new Date(Date.now()-1000).toISOString(), address='second@example.com';
  const observation={provider:first.provider,account:first.label,accountEmail:address,observedAt:at,
   windows:[{id:'gemini_weekly',label:'Gemini',state:'ok',remainingPercent:8,resetsAt:null}]};
  expect((await device('collect',observation)).status).toBe(200);
  expect((await device('collect',{...observation,account:second.label,accountEmail:null})).status).toBe(200);
  const listed=await (await owner(settings)).json<{accounts:Record<string,unknown>[]}>();
  expect(listed.accounts.find(row=>row.id===id)).toMatchObject({provider:first.provider,label:first.label,home:first.home,accountEmail:address,lastObservedAt:at,loginState:'ok'});
  expect(listed.accounts.find(row=>row.label===second.label)).toMatchObject({accountEmail:null,loginState:'ok'});
  const cards=await (await owner(overview)).json<{providers:Record<string,unknown>[]}>();
  expect(cards.providers.find(row=>row.id===id)).toMatchObject({accountLabel:first.label,accountEmail:address});
  expect(cards.providers.find(row=>row.accountLabel===second.label)).not.toHaveProperty('accountEmail');
  for(const response of [await device('summary'),await device('collector-accounts'),await device('config'),await owner('/api/refresh',{})]){
   expect(await response.text()).not.toMatch(/accountEmail|second@example.com|token_hash/);
  }
  expect((await owner(settings,{action:'disable',id})).status).toBe(200);
  const roster=await (await device('collector-accounts')).json<{accounts:Record<string,unknown>[]}>();
  expect(roster.accounts.find(row=>row.id===id)).toEqual({id,provider:first.provider,label:first.label,home:first.home,enabled:false});
  expect((await device('collect',observation)).status).toBe(422);
  expect(await (await owner(overview)).text()).not.toContain(id);
  expect((await owner(settings,{action:'enable',id})).status).toBe(200);
  expect(await (await owner(overview)).text()).toContain(address);
  expect((await device('collect',{provider:first.provider,account:first.label,observedAt:new Date().toISOString(),error:'login_required',windows:[]})).status).toBe(200);
  expect((await (await owner(settings)).json<{accounts:Record<string,unknown>[]}>()).accounts.find(row=>row.id===id)).toMatchObject({loginState:'login_required'});
  expect((await owner(settings,{action:'remove',id})).status).toBe(200);
  expect(await (await device('collector-accounts')).text()).not.toContain(id);
  expect((await owner(settings,{action:'enable',id})).status).toBe(404);
  expect((await env.DB.prepare('SELECT observed_at FROM snapshots WHERE provider_id=?').bind(id).first())?.observed_at).toBe(at);
  expect((await env.DB.prepare('SELECT removed_at FROM collector_accounts WHERE id=?').bind(id).first())?.removed_at).toEqual(expect.any(Number));
  expect((await device('collect',observation)).status).toBe(422);
  // The collector's seed leaves the removed label removed; a Settings re-add restores it.
  const seeded=await device('collector-accounts',{accounts:[{provider:first.provider,label:first.label,home:first.home}]});
  const seededText=await seeded.text();
  expect(JSON.parse(seededText).results).toEqual([{provider:first.provider,label:first.label,result:'removed'}]);
  expect(seededText).not.toMatch(/accountEmail|second@example.com/);
  const restored=await owner(settings,{action:'add',provider:first.provider,label:first.label});
  expect(restored.status).toBe(200);
  expect(await restored.json()).toEqual({id,home:first.home,restored:true});
  expect((await (await owner(settings)).json<{accounts:Record<string,unknown>[]}>()).accounts.find(row=>row.id===id)).toMatchObject({enabled:true,home:first.home,accountEmail:address});
  const restoredRoster=await (await device('collector-accounts')).text();
  expect(JSON.parse(restoredRoster).accounts.find((row:{id:string})=>row.id===id)).toEqual({id,provider:first.provider,label:first.label,home:first.home,enabled:true});
  expect(restoredRoster).not.toMatch(/accountEmail|second@example.com/);
  expect(await (await device('summary')).text()).not.toMatch(/accountEmail|second@example.com/);
  await env.DB.prepare("UPDATE auth_rate SET hits=60 WHERE id='operator:collector-accounts'").run();
  expect((await owner(settings,{action:'enable',id})).status).toBe(429);
 });

 it('prevents the roster and automatic cards from reserving more than the same cap',async()=>{
  const {database}=await import('./fake-d1');
  const {changeCollectorAccounts}=await import('../../server/collector-accounts');
  const {ingestCollect}=await import('../../server/collector');
  const {MAX_COLLECTOR_CARDS}=await import('../../shared/collector');
  const db=database(), now=Date.now();
  const add=(n:number)=>changeCollectorAccounts(db,{action:'add',provider:'antigravity',label:`A${n}`,home:`~/agy-${n}`},now);
  const obs={provider:'codex',account:'Legacy',observedAt:new Date(now).toISOString(),windows:[],error:'login_required'};
  await ingestCollect(db,'synthetic',obs,now);
  await Promise.all(Array.from({length:MAX_COLLECTOR_CARDS-1},(_,n)=>add(n)));
  await expect(add(30)).rejects.toMatchObject({code:'collector_card_limit'});
  await expect(ingestCollect(db,'synthetic',{...obs,account:'Other'},now)).rejects.toMatchObject({code:'collector_card_limit'});
  await expect(ingestCollect(db,'synthetic',{...obs,provider:'antigravity',account:'A0'},now)).resolves.toEqual({accepted:true});
  expect((await add(0).catch(e=>e)).code).toBe('collector_account_conflict');
  expect((await changeCollectorAccounts(db,{action:'add',provider:'codex',label:'Legacy'},now)).status).toBe(201);
  await expect(changeCollectorAccounts(db,{action:'add',provider:'codex',label:'Second'},now)).rejects.toMatchObject({code:'collector_account_conflict'});
 });
});
