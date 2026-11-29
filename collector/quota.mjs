#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { readCache, stateDir } from './lib/cache.mjs';
import { errorCodes, staleRetentionMs } from './lib/schema.mjs';
import { collectorISO as iso, collectorProviders, collectorTargets, resetCreditView } from '../shared/collector-view.ts';
import { isFresh, quotaAlerts } from '../shared/quota-alerts.ts';

const usage = `用法：quota [codex|claude|antigravity] [--json | --watch]
      quota check <provider> [--min-percent N] [--window id]
      quota refresh [provider] [--force]
检查退出码：0 达标，10 低于门槛，20 读数无法确认，2 参数错误。`;
const labels = { ok: '有效', stale: '已过期', disabled: '已停用', unknown: '未知' };
const validText = (value, max) => typeof value === 'string' && value.trim() && value.length <= max && !/[\x00-\x1f\x7f-\x9f]/.test(value);

function creditsOf(raw, now) {
  if (!Number.isInteger(raw?.availableCount) || raw.availableCount < 0 || raw.availableCount > 10000 || !Array.isArray(raw.credits)) return null;
  const expiry = value => value === null ? null : iso(value) ?? undefined;
  const { availableCount, nextExpiresAt, expiringSoon, incomplete } = resetCreditView({
    availableCount: raw.availableCount,
    credits: raw.credits.map(c => ({status: c?.status, expiresAt: expiry(c?.expiresAt)})),
    moreExpiries: Array.isArray(raw.moreExpiries) ? raw.moreExpiries.map(expiry) : [],
  }, now);
  return { availableCount, nextExpiresAt, expiringSoon, incomplete };
}

function projectWindow(window, id, label, observedAt, now) {
  const retainedAt = window.state === 'stale' ? iso(window.observedAt) : observedAt;
  const percent = window.remainingPercent, reset = iso(window.resetsAt);
  const hasValue = ['ok', 'stale'].includes(window.state) && Number.isFinite(percent) && percent >= 0 && percent <= 100 &&
    (window.resetsAt == null || reset !== null) && retainedAt !== null && (window.state !== 'stale' || now - Date.parse(retainedAt) <= staleRetentionMs) && Date.parse(retainedAt) <= now + 60000;
  const state = window.state === 'disabled' ? 'disabled' : !hasValue ? 'unknown' : window.state;
  const resetsAt = state === 'disabled' ? null : reset;
  return {
    id, label, remainingPercent: hasValue ? percent : null, resetsAt,
    resetsInSeconds: resetsAt === null ? null : Math.max(0, Math.ceil((Date.parse(resetsAt) - now) / 1000)),
    state, needsConfirmation: resetsAt !== null && Date.parse(resetsAt) <= now,
    ...(state === 'stale' ? { observedAt: retainedAt } : {}),
  };
}

function quotaView(cache, selected, now) {
  const entries = [], inputs = [];
  for (const raw of cache.accounts) {
    const { provider, account } = raw ?? {};
    if (!collectorProviders.includes(provider) || selected && selected !== provider || !validText(account, 80)) continue;
    const { staleAfter, windows: targetWindows } = collectorTargets[provider];
    const observation = raw.observation?.provider === provider && raw.observation.account === account && raw.observation.error == null ? raw.observation : null;
    const observedAt = iso(observation?.observedAt);
    const failedAt = iso(raw.lastError?.at);
    const lastError = failedAt && (!observedAt || failedAt >= observedAt) && errorCodes.includes(raw.lastError.code)
      ? { code: raw.lastError.code, at: failedAt } : null;
    const old = !isFresh(Date.parse(observedAt), staleAfter, now);
    const rawWindows = Array.isArray(observation?.windows) ? observation.windows : [];
    const observedWindows = Object.entries(targetWindows).flatMap(([id, { label }]) => {
      const matches = rawWindows.filter(w => w?.id === id);
      return matches.length === 1 ? [projectWindow(matches[0], id, label, observedAt, now)] : [];
    });
    const windows = observedWindows.map(w => w.state === 'ok' && (old || lastError) ? { ...w, state: 'stale', observedAt } : w);
    const resetCredits = observedAt && Date.parse(observedAt) <= now + 60000 ? creditsOf(observation.resetCredits, now) : null;
    entries.push({
      provider, account, plan: typeof observation?.plan === 'string' && /^[A-Za-z0-9 _.+-]{1,40}$/.test(observation.plan) ? observation.plan : null,
      observedAt, ageSeconds: observedAt ? Math.max(0, Math.floor((now - Date.parse(observedAt)) / 1000)) : null,
      stale: old || !!lastError || windows.some(w => w.state === 'stale' || w.needsConfirmation), windows, resetCredits, lastError,
    });
    const contacts = [raw.lastAttemptAt, raw.fetchedAt, failedAt].map(t => Date.parse(iso(t))).filter(t => isFresh(t, staleAfter, now));
    inputs.push({
      key: JSON.stringify([provider, account]), provider, account, observedAt, staleAfterSeconds: staleAfter, error: lastError?.code ?? null,
      windows: observedWindows,
      resetCredits, collector: { lastContact: contacts.length ? Math.max(...contacts) : null },
    });
  }
  entries.sort((a, b) => a.provider.localeCompare(b.provider) || a.account.localeCompare(b.account));
  return {version: 1, generatedAt: new Date(now).toISOString(), entries, alerts: quotaAlerts(inputs, now)};
}

const time = value => `${new Date(value).toLocaleString('zh-CN', {timeZoneName: 'short', hour12: false})} (${value})`;
function duration(seconds) {
  const minutes = Math.ceil(seconds / 60);
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function printTable(view) {
  console.log(`额度缓存 · ${time(view.generatedAt)}`);
  if (!view.entries.length) console.log('没有可读的缓存记录。');
  else console.log('服务商 · 账户 · 窗口 · 剩余 · 重置 · 读数时间');
  for (const entry of view.entries) {
    const prefix = `${entry.provider} · ${entry.account}`;
    if (!entry.windows.length) console.log(`${prefix} · — · 未知 · — · ${entry.lastError?.code ?? '未采集'}`);
    for (const w of entry.windows) {
      const value = w.remainingPercent === null ? labels[w.state] : `${w.state === 'stale' ? '上次 ' : ''}${w.remainingPercent}%`;
      const reset = w.resetsAt ? `${w.needsConfirmation ? '重置待确认' : `重置还有 ${duration(w.resetsInSeconds)}`} · ${time(w.resetsAt)}` : '—';
      const observedAt = w.observedAt ?? entry.observedAt;
      const age = observedAt ? duration(Math.max(0, (Date.parse(view.generatedAt) - Date.parse(observedAt)) / 1000)) + ' 前' : '—';
      console.log(`${prefix} · ${w.label} · ${value} · ${reset} · ${age}${w.state === 'stale' ? '（已过期）' : ''}`);
    }
    if (entry.resetCredits) {
      const { availableCount, nextExpiresAt, incomplete } = entry.resetCredits;
      console.log(`${prefix} · 重置券 ${availableCount} 张 · 最近过期 ${nextExpiresAt ? time(nextExpiresAt) : '—'}${incomplete ? ' · 部分过期明细待确认' : ''}`);
    }
    if (entry.lastError && entry.windows.length) console.log(`${prefix} · 最近采集失败（${entry.lastError.code}）· ${time(entry.lastError.at)}`);
  }
}

function check(entries, provider, window, min) {
  const ids = window ? [window] : provider === 'antigravity'
    ? Object.keys(collectorTargets[provider].windows) : ['five_hour', 'weekly'];
  const selected = entries.flatMap(e => ids.map(id => e.windows.find(w => w.id === id)));
  if (!selected.length || selected.some(w => w?.state !== 'ok' || w.remainingPercent === null || w.needsConfirmation)) return 20;
  return selected.some(w => w.remainingPercent < min) ? 10 : 0;
}

async function main(args) {
  let values, command, provider, min;
  try {
    const parsed = parseArgs({ args, allowPositionals: true, options: {
      json: {type: 'boolean'}, watch: {type: 'boolean'}, force: {type: 'boolean'}, help: {type: 'boolean', short: 'h'},
      'min-percent': {type: 'string'}, window: {type: 'string'},
    } });
    ({ values } = parsed);
    if (values.help) { console.log(usage); return 0; }
    const [first, second] = parsed.positionals;
    command = ['check', 'refresh'].includes(first) ? first : 'read';
    provider = command === 'read' ? first : second;
    const allowed = { read: ['json', 'watch'], check: ['min-percent', 'window'], refresh: ['force'] };
    const rawMin = values['min-percent'] ?? '10';
    min = Number(rawMin);
    if (parsed.positionals.length > (command === 'read' ? 1 : 2) ||
        provider !== undefined && !collectorProviders.includes(provider) ||
        Object.keys(values).some(k => !allowed[command].includes(k)) || values.json && values.watch ||
        command === 'check' && (!provider || !/^\d+(?:\.\d+)?$/.test(rawMin) || min > 100 ||
          values.window !== undefined && !Object.hasOwn(collectorTargets[provider].windows, values.window))) throw new Error('invalid_arguments');
  } catch {
    console.error(usage);
    return 2;
  }
  if (command === 'refresh') {
    const { main: collect } = await import('./collect.mjs');
    const result = await collect(['--once', '--no-push', '--refresh',
      ...(provider ? ['--provider', provider] : []), ...(values.force ? ['--force'] : [])]);
    if (result !== 0) console.error('刷新未完成：账户未启用、仍在最小间隔内或采集失败。');
    return result === 0 ? 0 : 20;
  }

  const read = () => quotaView(readCache(stateDir()), provider, Date.now());
  const view = read();
  if (command === 'check') return check(view.entries, provider, values.window, min);
  if (values.json) console.log(JSON.stringify(view, null, 2));
  else printTable(view);
  if (values.watch) {
    for (;;) {
      await delay(30000);
      if (process.stdout.isTTY) console.clear();
      printTable(read());
    }
  }
  return view.entries.length ? 0 : 20;
}

main(process.argv.slice(2)).then(code => { process.exitCode = code; }, () => {
  console.error('额度读取失败。');
  process.exitCode = 20;
});
