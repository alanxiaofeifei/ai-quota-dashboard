import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { runLoop, runOnce } from '../../collector/lib/runner.mjs';
import { providers } from '../../collector/providers/index.mjs';

const roster = JSON.parse(readFileSync(new URL('../../fixtures/collector/antigravity-accounts.json', import.meta.url), 'utf8'));
const usage = JSON.parse(readFileSync(new URL('../../fixtures/collector/antigravity-usage.json', import.meta.url), 'utf8'));
const origin = 'https://quota.example.invalid';

it('pulls Settings accounts before spawning fake agy under two distinct HOMEs, then uses the private fallback', async () => {
 const dir = mkdtempSync(path.join(os.tmpdir(), 'quota-roster-'));
 try {
  const state = path.join(dir, 'state'), called = path.join(dir, 'calls'), cached = path.join(state, 'collector-accounts.json');
  const bearer = 'S'.repeat(43), tokenFile = path.join(dir, 'token');
  const homes = roster.map(account => path.join(dir, account.home.slice(2)));
  for (const home of homes) mkdirSync(home);
  writeFileSync(tokenFile, bearer, {mode: 0o600});
  writeFileSync(path.join(dir, 'agy'), `#!${process.execPath}
const assert = require('node:assert/strict');
const {appendFileSync} = require('node:fs');
assert.deepEqual(process.argv.slice(2), ['--print','/usage']);
assert.deepEqual(Object.keys(process.env).sort(), ['HOME','PATH']);
appendFileSync(${JSON.stringify(called)}, process.env.HOME + '\\n');
console.log(${JSON.stringify(usage.join('\n'))});
`, {mode: 0o700});
  const log = vi.fn();
  const config = {dashboardUrl: origin, tokenFile, accounts: {antigravity: [{label:'bootstrap only'}]}, intervals: {antigravity: 10}};
  const env = {HOME: dir, PATH: dir, XDG_CONFIG_HOME: '/synthetic'};
  const accounts = roster.map(({accountEmail: _fixtureEmail, ...account}) => ({...account, enabled: true}));
  const reply = accounts => Response.json({configured: true, accounts});
  const fetch = vi.fn()
   .mockResolvedValueOnce(reply(accounts))
   .mockResolvedValueOnce(new Response(null, {status:302, headers:{Location:'https://example.invalid'}}))
   .mockResolvedValueOnce(reply([{...accounts[0], enabled:false}]))
   .mockRejectedValueOnce(new Error('synthetic unavailable'))
   .mockResolvedValueOnce(reply([]))
   .mockResolvedValueOnce(new Response(null, {status:503}));
  const options = {push: false, env, providers, fetch, log};
  expect(await runOnce(config,state,options)).toEqual({failed:0,push:'disabled'});
  expect(readFileSync(called,'utf8')).toBe(homes.join('\n')+'\n');
  expect(statSync(cached).mode & 0o777).toBe(0o600);
  expect(readFileSync(cached,'utf8')).not.toMatch(/second@example|bootstrap|S{43}/);
  expect(fetch).toHaveBeenCalledWith(`${origin}/api/ext/collector-accounts`, expect.objectContaining({redirect:'manual', headers: expect.objectContaining({Authorization: `Bearer ${bearer}`})}));
  for (let i=0;i<5;i++) await runOnce(config,state,options);
  expect(readFileSync(called,'utf8')).toBe((homes.join('\n')+'\n').repeat(2));
  expect(JSON.parse(readFileSync(cached,'utf8'))).toMatchObject({configured:true,accounts:[]});
  expect(log.mock.calls.flat(Infinity).join(' ')).not.toContain('second@example.com');

  const alias = path.join(dir, 'alias');
  symlinkSync(dir,alias);
  await runOnce(config,state,{...options, fetch: async () => reply([{...accounts[0], home:alias}])});
  expect(readFileSync(called,'utf8')).toBe((homes.join('\n')+'\n').repeat(2));
  expect(log).toHaveBeenCalledWith('collector_roster_invalid_home',{provider:'antigravity'});
 } finally {rmSync(dir,{recursive:true,force:true});}
});

it('refreshes a running loop every minute and skips a disabled account even when its quota read is due', async () => {
 const dir = mkdtempSync(path.join(os.tmpdir(), 'quota-roster-loop-'));
 try {
  const tokenFile=path.join(dir,'token'), signal=new AbortController();
  writeFileSync(tokenFile,'S'.repeat(43),{mode:0o600});
  const config = {dashboardUrl:origin,tokenFile,accounts:{},intervals:{antigravity:1}};
  const collect = vi.fn(async () => ({windows:[{id:'gemini_weekly',label:'Gemini',remainingPercent:42,resetsAt:null,state:'ok'}]}));
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({configured:true,accounts:[{...roster[1],enabled:true}]}))
   .mockResolvedValueOnce(Response.json({configured:true,accounts:[{...roster[1],enabled:false}]}));
  let time=Date.now();
  const wait = vi.fn(async ms => {time+=ms;if(wait.mock.calls.length===2)signal.abort();});
  await runLoop(config,path.join(dir,'state'),{push:false,providers:{antigravity:{...providers.antigravity,collect}},
   signal:signal.signal, env:{HOME:dir}, fetch, log:vi.fn(), wait, now:()=>time});
  expect(wait.mock.calls.map(call=>call[0])).toEqual([60000,60000]);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(collect).toHaveBeenCalledTimes(1);
 } finally {rmSync(dir,{recursive:true,force:true});}
});
