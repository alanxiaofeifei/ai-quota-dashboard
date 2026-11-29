import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const exec = promisify(execFile);
const wrapper = fileURLToPath(new URL('../../collector/bin/quota', import.meta.url));
const fixture = readFileSync(new URL('../../fixtures/collector/quota-cache.json', import.meta.url), 'utf8');
let dir, env, file, cache, at;
function save(accounts = cache.accounts, version = 2) {
  writeFileSync(file, JSON.stringify({ ...cache, version, accounts }), {mode: 0o600});
}
async function run(...args) {
  try { return { ...(await exec(wrapper, args, {env})), code: 0 }; }
  catch (e) { return { stdout: e.stdout, stderr: e.stderr, code: e.code }; }
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'quota-cli-'));
  const state = path.join(dir, '.local', 'state', 'quota-collector');
  env = { HOME: dir, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', TZ: 'Asia/Tokyo',
    QUOTA_COLLECTOR_CONFIG: path.join(dir, 'unreadable-config.json') };
  mkdirSync(state, {recursive: true, mode: 0o700});
  file = path.join(state, 'latest.json');
  const now = Date.now();
  at = Object.fromEntries(Object.entries({now: 0, recent: -60000, old: -3600000, reset: 7300000, credit: 3600000})
    .map(([name, offset]) => [name, new Date(now + offset).toISOString()]));
  cache = JSON.parse(fixture.replace(/@(\w+)/g, (_, name) => at[name]));
  save();
});
afterEach(() => rmSync(dir, {recursive:true, force:true}));

describe('quota cache CLI', () => {
  it('projects a stable v1 JSON schema from v2 and labels stale, failed and disabled data', async () => {
    const result = await run('--json');
    expect(result.code).toBe(0);
    expect(result.stdout).not.toMatch(/lastAttemptAt|SYNTHETIC_UNPROJECTED_TITLE|Synthetic ignored label|moreExpiries/);
    const view = JSON.parse(result.stdout);
    expect(Object.keys(view)).toEqual(['version','generatedAt','entries','alerts']);
    expect(view.version).toBe(1);
    expect(Date.parse(view.generatedAt)).toBeGreaterThanOrEqual(Date.parse(at.now));
    expect(view.entries.map(e => e.provider)).toEqual(['antigravity','claude','codex','codex']);
    const [agy, claude, failed, fresh] = view.entries;
    expect(Object.keys(fresh)).toEqual(['provider','account','plan','observedAt','ageSeconds','stale','windows','resetCredits','lastError']);
    expect(fresh).toMatchObject({plan: 'pro', observedAt: at.recent, ageSeconds: expect.any(Number), stale:false, lastError:null,
      resetCredits:{availableCount:2,nextExpiresAt:at.credit,expiringSoon:true,incomplete:true}});
    expect(fresh.windows[0]).toEqual({id:'five_hour',label:'5 小时窗口',remainingPercent:10,resetsAt:at.reset,
      resetsInSeconds:expect.any(Number),state:'ok',needsConfirmation:false});
    expect(claude).toMatchObject({stale:true, windows:[
      {id:'five_hour',state:'ok',remainingPercent:0},
      {id:'weekly',state:'stale',remainingPercent:100,observedAt:at.old},
      {id:'weekly_opus',state:'unknown',remainingPercent:null},
    ]});
    expect(agy).toMatchObject({stale:true, windows:[
      {id:'gemini_weekly',state:'stale',remainingPercent:19,observedAt:at.old},
      {id:'gemini_five_hour',state:'disabled',remainingPercent:null,resetsAt:null},
    ]});
    expect(failed).toMatchObject({stale:true, observedAt:null, ageSeconds:null, windows:[], lastError:{code:'login_required', at:at.recent}});
    expect(view.alerts.map(a => a.severity)).toEqual([...Array(5).fill('critical'), ...Array(3).fill('warning')]);
    expect(view.alerts.map(a => a.id.split(':')[0]).sort()).toEqual([
      'collector_offline', 'collector_stale', 'collector_stale', 'credits_expiring', 'limit_reached', 'login_required', 'near_limit', 'near_limit',
    ]);
    expect(view.alerts.find(a => a.message === '额度已用尽')).toMatchObject({provider:'claude', window:'five_hour', severity:'critical', resetsAt:at.reset});
  });

  it('renders table times in local time and ISO, filters and follows the install symlink', async () => {
    const link = path.join(dir, 'quota');
    symlinkSync(wrapper, link);
    const {stdout} = await exec(link, ['codex'], {env});
    expect(stdout).toMatch(/codex · Synthetic fresh · 5 小时窗口 · 10% · 重置还有 2h \d+m/);
    expect(stdout).toContain('GMT+9');
    expect(stdout).toContain(at.reset);
    expect(stdout).toContain('重置券 2 张 · 最近过期');
    expect(stdout).not.toContain('Synthetic partial');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it('gates at the threshold, requires every selected window and re-confirms a passed reset', async () => {
    save([cache.accounts[0], cache.accounts[1], cache.accounts[2]]);
    expect((await run('check','codex')).code).toBe(0);
    expect((await run('check','codex','--min-percent','10.01')).code).toBe(10);
    expect((await run('check','claude','--window','five_hour','--min-percent','1')).code).toBe(10);
    expect((await run('check','claude','--window','five_hour','--min-percent','0')).code).toBe(0);
    expect((await run('check','claude')).code).toBe(20);
    expect((await run('check','antigravity','--window','gemini_five_hour')).code).toBe(20);
    expect((await run('check','antigravity','--window','gemini_weekly')).code).toBe(20);
    expect((await run('check','codex','--window','gemini_weekly')).code).toBe(2);
    expect((await run('check','codex','--min-percent','Infinity')).code).toBe(2);
    cache.accounts[0].observation.windows[0].resetsAt = at.recent;
    save([cache.accounts[0], cache.accounts[3]]);
    expect((await run('check','codex','--window','weekly')).code).toBe(20); // second account has no successful reading
    save([cache.accounts[0]]);
    expect((await run('check','codex','--window','five_hour')).code).toBe(20);
    const window = JSON.parse((await run('--json','codex')).stdout).entries[0].windows[0];
    expect(window).toMatchObject({remainingPercent:10, resetsInSeconds:0, needsConfirmation:true});
  });

  it('enforces the direct-query interval even with --force and reports disabled providers', async () => {
    save([]);
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    env.PATH = bin + ':' + env.PATH;
    writeFileSync(path.join(bin, 'agy'), '#!/bin/sh\n[ "$*" = "--print /usage" ] || exit 1\nprintf "Gemini Models\\tWeekly Limit Remaining\\t25%%\\t%s\\n" "' + at.reset + '"\n', {mode:0o700});
    writeFileSync(env.QUOTA_COLLECTOR_CONFIG, JSON.stringify({accounts:{antigravity:[{label:'Synthetic agy'}]}}));
    expect((await run('refresh','antigravity')).code).toBe(0);
    expect((await run('check','antigravity','--window','gemini_weekly')).code).toBe(0);
    expect(await run('refresh','antigravity','--force')).toMatchObject({code:20,stdout:expect.stringContaining('min_interval')});
    expect((await run('refresh','codex')).code).toBe(20);
  });

  it('reads v1 without a write, preserves historical values after failure and rejects unreadable caches', async () => {
    const account = cache.accounts[0];
    account.lastError = {code:'timeout',at:at.now};
    save([account], 1);
    const unchanged = readFileSync(file, 'utf8');
    const { stdout } = await run('--json');
    expect(JSON.parse(stdout).entries[0]).toMatchObject({stale:true, windows:[{state:'stale',remainingPercent:10},{state:'stale',remainingPercent:20}]});
    expect((await run('check','codex')).code).toBe(20);
    expect(readFileSync(file, 'utf8')).toBe(unchanged);
    writeFileSync(file, '{damaged');
    expect((await run('--json')).code).toBe(20);
    rmSync(file);
    expect(JSON.parse((await run('--json')).stdout).entries).toEqual([]);
    const other = path.join(dir, 'other');
    writeFileSync(other, unchanged);
    symlinkSync(other, file);
    expect((await run('check','codex')).code).toBe(20);
  });
});
