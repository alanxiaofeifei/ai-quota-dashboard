import type { CollectorAccountStatus } from '../shared/collector-accounts';
import { catalog } from '../shared/catalog';
import { type Provider, type Snapshot } from '../shared/contracts';
import { collectorItems, type CollectorProvider, type Observation } from '../shared/collector';
export function demoProviders(now=Date.now()): Provider[] {
 const types=['chatgpt','deepseek','openrouter','moonshot','claude','glm','gemini','grok','siliconflow','doubao','qwen'];
 const cards:Provider[]=types.map((type,i)=>{
  const spec=catalog.find(p=>p.type===type)!;const api=spec.mode==='api';
  const source=i===0?'extension':spec.mode;
  const observedAt=new Date(now-(i===4?3*86400000: i===3?7200000:180000)).toISOString();
  const unit=api||type==='siliconflow'?'CNY':'percent';const value=i===1?'118.50':i===2?'14.20':i===3?'49.59':i===5?18:i===9?12:i===0?64:80;
  const snapshot: Snapshot | null=i===7||i===10?null:{items:[{id:type==='siliconflow'?'totalBalance':api?(type==='openrouter'?'account_remaining':'available_balance'):'weekly_percent',label:type==='siliconflow'?'totalBalance':api?(type==='openrouter'?'account_remaining':'available_balance'):'weekly_percent',amount:value,unit:i===2?'USD':unit,resetAt:api||type==='siliconflow'?null:new Date(now+(i===5?-3600000:3*86400000+4*3600000)).toISOString()},
   ...(i===0?[{id:'credits',label:'credits',amount:'12.75',unit:'credits' as const,resetAt:null}]:[])],facts:{},source,observedAt,fetchedAt:observedAt,staleAfter:source==='extension'?900:api?3600:86400};
  return {id:`demo-${type}`,type,label:spec.name,source,region:'cn',nextAllowedFetch:now+60000,
   credentialSlots:type==='openrouter'?['management']:api?['key']:[],credential:{configured:api,lastCheckAt:api?now:null,lastCheckStatus:i===3?'rate_limited':api?'ok':'unverified',lastErrorCode:i===3?'rate_limited':null},snapshot};
 });
 return [...cards,demoCollector('codex',now),demoCollector('antigravity',now)];
}
// Synthetic collector-fed cards (fake numbers) so the layout can be previewed in demo mode.
function demoCollector(provider:'codex'|'antigravity',now:number):Provider {
 const at=(hours:number)=>new Date(now+hours*3600000).toISOString(),observedAt=at(-0.05);
 const window=(id:string,remainingPercent:number|null,hours:number|null,state:'ok'|'disabled'='ok')=>({id,label:id,remainingPercent,resetsAt:hours===null?null:at(hours),state});
 const label=provider==='codex'?'演示账户':'个人演示';
 const observation:Observation={provider:provider as CollectorProvider,account:label,observedAt,plan:provider==='codex'?'pro':null,error:null,
  windows:provider==='codex'?[window('five_hour',10,3),window('weekly',41,90)]:[window('gemini_weekly',58,101),window('gemini_five_hour',87,4),window('claude_gpt_weekly',0,122),window('claude_gpt_five_hour',null,null,'disabled')],
  resetCredits:provider==='codex'?{availableCount:2,credits:[{title:'演示重置券',status:'available',grantedAt:at(-480),expiresAt:at(40)},{title:'演示重置券',status:'available',grantedAt:at(-240),expiresAt:at(400)}]}:null};
 const type=provider==='codex'?'chatgpt':'antigravity';
 return {id:`demo-collector-${provider}`,...(provider==='codex'?{accountEmail:'user@example.com'}:{}),type,label:provider==='codex'?'Codex':'Antigravity',accountLabel:label,source:'collector',region:'cn',nextAllowedFetch:0,credentialSlots:[],
  credential:{configured:false,lastCheckAt:null,lastCheckStatus:'unverified',lastErrorCode:null},collector:{provider,account:label,error:null,attemptAt:observedAt},
  snapshot:{accountLabel:label,items:collectorItems(observation),source:'collector',observedAt,fetchedAt:observedAt,staleAfter:1800,facts:{source:'collector',accountLabel:label,plan:observation.plan,resetCredits:observation.resetCredits?{...observation.resetCredits,nextExpiresAt:at(40)}:null}}};
}

export function demoCollectorAccounts(now = Date.now()): {accounts: CollectorAccountStatus[]} {
 const at = new Date(now - 180000).toISOString();
 return {accounts: [
  {id:'demo-collector-codex',provider:'codex',label:'演示账户',home:null,enabled:true,accountEmail:'user@example.com',lastObservedAt:at,loginState:'ok'},
  {id:'demo-collector-claude',provider:'claude',label:'演示账户',home:null,enabled:false,accountEmail:null,lastObservedAt:null,loginState:'never'},
  {id:'demo-collector-antigravity',provider:'antigravity',label:'个人演示',home:'~/.agy-personal',enabled:true,accountEmail:null,lastObservedAt:at,loginState:'ok'},
  {id:'demo-collector-antigravity-second',provider:'antigravity',label:'工作演示',home:'~/.agy-work',enabled:true,accountEmail:null,lastObservedAt:at,loginState:'login_required'},
 ]};
}
