// Pure parsers and CLI process handling, with synthetic fixtures and fake CLIs only.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as codex from '../../collector/providers/codex.mjs';
import * as antigravity from '../../collector/providers/antigravity.mjs';

const fixture = name => JSON.parse(readFileSync(new URL(`../../fixtures/collector/${name}`, import.meta.url), 'utf8'));
const limits = () => fixture('codex-rate-limits.json');
const usage = () => fixture('antigravity-usage.json').join('\n') + '\n';
const code = expected => expect.objectContaining({ code: expected });

describe('codex parser', () => {
  it('converts used to remaining, maps durations and keeps only credit display fields', () => {
    const result = codex.parseRateLimits(limits());
    expect(result.plan).toBe('pro');
    expect(result.windows).toEqual([
      { id: 'five_hour', label: '5 小时窗口', remainingPercent: 75, resetsAt: '2030-01-01T00:00:00.000Z', state: 'ok' },
      { id: 'weekly', label: '周额度', remainingPercent: 41, resetsAt: '2030-01-06T00:00:00.000Z', state: 'ok' },
    ]);
    expect(result.resetCredits.availableCount).toBe(2);
    expect(result.resetCredits.credits.map(c => c.title)).toEqual(['Synthetic soon credit', 'Synthetic late credit', 'Synthetic used credit']);
    expect(Object.keys(result.resetCredits.credits[0])).toEqual(['title', 'status', 'grantedAt', 'expiresAt']);
    expect(JSON.stringify(result)).not.toMatch(/SYNTHETIC-/);
  });
  it('a missing window is absent, a missing value is unknown, and nothing readable is a failure', () => {
    const value = limits();
    value.rateLimits.primary = { usedPercent: 10, windowDurationMins: 10080, resetsAt: null };
    value.rateLimits.secondary = null;
    expect(codex.parseRateLimits(value).windows).toEqual([{ id: 'weekly', label: '周额度', remainingPercent: 90, resetsAt: null, state: 'ok' }]);
    value.rateLimits.secondary = { usedPercent: null, windowDurationMins: 300, resetsAt: 1893456000 };
    expect(codex.parseRateLimits(value).windows[0]).toMatchObject({ id: 'five_hour', remainingPercent: null, state: 'unknown' });
    value.rateLimits.primary.usedPercent = undefined;
    expect(() => codex.parseRateLimits(value)).toThrow(code('invalid_response'));
    for (const bad of [null, {}, { rateLimits: { primary: { usedPercent: 1, windowDurationMins: 60 } } }]) expect(() => codex.parseRateLimits(bad)).toThrow(code('invalid_response'));
  });
  it('over-limit usage is 0 remaining; absent reset credits stay absent; unknown plans are dropped', () => {
    const value = limits();
    value.rateLimits.primary.usedPercent = 104;
    value.rateLimits.planType = 'unknown';
    value.rateLimitResetCredits = null;
    const result = codex.parseRateLimits(value);
    expect(result.windows[0].remainingPercent).toBe(0);
    expect(result.plan).toBeNull();
    expect(result.resetCredits).toBeNull();
    value.rateLimitResetCredits = { availableCount: 3, credits: null };
    expect(codex.parseRateLimits(value).resetCredits).toEqual({ availableCount: 3, credits: [] });
  });
  it('truncates to 20 credits without dropping the soonest available one', () => {
    const value = limits();
    value.rateLimitResetCredits = { availableCount: 30, credits: Array.from({ length: 30 }, (_, i) => ({ status: 'available', title: `c${i}`, grantedAt: 1, expiresAt: 1900000000 - i })) };
    const { credits } = codex.parseRateLimits(value).resetCredits;
    expect(credits).toHaveLength(20);
    expect(credits[0].title).toBe('c29');
  });
});

describe('antigravity parser', () => {
  it('reads the four tab lines as REMAINING percent; disabled stays disabled', () => {
    const { windows } = antigravity.parseUsage(`some banner\n${usage()}`);
    expect(windows.map(w => [w.id, w.remainingPercent, w.state, w.resetsAt])).toEqual([
      ['gemini_weekly', 61, 'ok', '2030-01-05T10:00:00.000Z'],
      ['gemini_five_hour', 100, 'ok', '2030-01-01T05:00:00.000Z'],
      ['claude_gpt_weekly', 0, 'ok', '2030-01-06T10:00:00.000Z'],
      ['claude_gpt_five_hour', null, 'disabled', null],
    ]);
  });
  it('never turns missing or garbled values into numbers', () => {
    const lines = fixture('antigravity-usage.json');
    const { windows } = antigravity.parseUsage([lines[0].replace('61%', 'n/a'), lines[1].replace('100%', '140%'), lines[2]].join('\r\n'));
    expect(windows.map(w => [w.remainingPercent, w.state])).toEqual([[null, 'unknown'], [null, 'unknown'], [0, 'ok'], [null, 'unknown']]);
    for (const bad of ['', 'Please sign in', lines[0].replace('61%', '?'), `${lines[0]}\n${lines[0]}`]) expect(() => antigravity.parseUsage(bad)).toThrow(code('invalid_response'));
  });
});

describe('CLI processes (fake CLIs)', () => {
  const script = source => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'quota-cli-'));
    const file = path.join(dir, 'fake.mjs');
    writeFileSync(file, source);
    return { dir, command: process.execPath, args: [file] };
  };
  const run = async (provider, source, options = {}) => {
    const fake = script(source);
    try { return await provider.collect({ command: fake.command, args: fake.args, ...options }); } finally { rmSync(fake.dir, { recursive: true, force: true }); }
  };
  // Account lookup and rate limits both follow the initialized notification.
  const appServer = (reply, account = fixture('codex-account.json')) => `
    import { createInterface } from 'node:readline';
    let stage = 0;
    createInterface({ input: process.stdin }).on('line', line => {
      const m = JSON.parse(line);
      if (stage === 0 && m.method === 'initialize' && m.params.clientInfo.name === 'quota-collector') { stage = 1; console.log(JSON.stringify({ method: 'synthetic/notification', params: {} })); console.log(JSON.stringify({ id: m.id, result: {} })); }
      else if (stage === 1 && m.method === 'initialized') stage = 2;
      else if (stage === 2 && m.method === 'account/read' && m.params.refreshToken === false) {
        stage = 3;
        console.log(JSON.stringify({ id: m.id, result: ${JSON.stringify(account)} }));
      } else if (stage === 3 && m.method === 'account/rateLimits/read' && m.params === null) console.log(JSON.stringify({ id: m.id, ...${JSON.stringify(reply)} }));
    });
    setInterval(() => {}, 1000);`;

  it('performs the app-server handshake and stops the child', async () => {
    const result = await run(codex, appServer({ result: limits() }), { timeoutMs: 5000 });
    expect(result.windows).toHaveLength(2);
    expect(result.accountEmail).toBe('user@example.com');
    for (const account of [{type:'chatgpt',email:null},{type:'apiKey',email:'user@example.com'},null]) {
      const parsed = await run(codex, appServer({ result: limits() }, {account}), { timeoutMs: 5000 });
      expect(parsed).not.toHaveProperty('accountEmail');
    }
  });
  it('maps failures to fixed codes without upstream text', async () => {
    const failure = await run(codex, appServer({ error: { message: 'SYNTHETIC-PRIVATE 401 Unauthorized' } }), { timeoutMs: 5000 }).catch(e => e);
    expect(failure.code).toBe('login_required');
    expect(failure.message).toBe('login_required');
    await expect(run(codex, 'setInterval(()=>{},1000)', { timeoutMs: 200 })).rejects.toEqual(code('timeout'));
    await expect(run(codex, 'process.exit(1)', { timeoutMs: 5000 })).rejects.toEqual(code('upstream_error'));
    await expect(codex.collect({ command: 'quota-no-such-binary' })).rejects.toEqual(code('not_installed'));
    await expect(run(antigravity, 'console.error("You are not logged in");process.exit(1)')).rejects.toEqual(code('login_required'));
    await expect(run(antigravity, 'console.log("Please sign in to continue")')).rejects.toEqual(code('login_required'));
    await expect(run(antigravity, 'console.log("something new")')).rejects.toEqual(code('invalid_response'));
  });
  it('aborts a running child on shutdown', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    await expect(run(codex, 'setInterval(()=>{},1000)', { signal: controller.signal })).rejects.toEqual(code('aborted'));
  });
  it('runs a second antigravity account under its own HOME without XDG overrides', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'quota-home-'));
    try {
      const probe = `
        const ok = process.env.HOME === ${JSON.stringify(home)} && !process.env.XDG_CONFIG_HOME;
        console.log(['Gemini Models', 'Weekly Limit Remaining', ok ? '7%' : '99%', ''].join('\\t'));`;
      const result = await run(antigravity, probe, { account: { home }, env: { ...process.env, XDG_CONFIG_HOME: '/synthetic' } });
      expect(result.windows[0].remainingPercent).toBe(7);
      await expect(run(antigravity, probe, { account: { home: path.join(home, 'missing') } })).rejects.toEqual(code('login_required'));
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});
