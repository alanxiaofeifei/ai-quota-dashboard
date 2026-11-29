// Collect due accounts into the cache, then push whatever the dashboard has not seen yet.
import { setTimeout as delay } from 'node:timers/promises';
import { ensureStateDir, findEntry, readCache, recordFailure, recordSuccess, supersedes, updateEntry } from './cache.mjs';
import { readToken } from './config.mjs';
import { pushObservation } from './push.mjs';
import { CollectError, errorCodes } from './schema.mjs';

export function log(event, fields = {}, write = console.log) {
  const detail = Object.entries(fields).map(([k, v]) => ` ${k}=${typeof v === 'string' && /[\s="]/.test(v) ? JSON.stringify(v) : v}`).join('');
  write(`${new Date().toISOString()} ${event}${detail}`);
}

export const targets = (config, providers) => Object.keys(providers).flatMap(provider => (config.accounts[provider] ?? []).map(account => ({ provider, account })));

/** Milliseconds until this account may be read again after `minutes`; 0 means now. */
export function dueIn(entry, minutes, now = Date.now()) {
  const last = Date.parse(entry?.lastAttemptAt ?? '');
  // A timestamp from the future (clock moved back) must not stall the schedule.
  if (!minutes || !Number.isFinite(last) || last > now + 60000) return 0;
  return Math.max(0, last + minutes * 60000 - now);
}

export async function observe(target, { providers, signal, env, cwd, now = Date.now }) {
  const { provider, account } = target;
  try {
    const reading = await providers[provider].collect({ account, signal, env, cwd });
    return { provider, account: account.label, observedAt: new Date(now()).toISOString(), ...reading };
  } catch (error) {
    if (signal?.aborted) throw new CollectError('aborted');
    const code = errorCodes.includes(error?.code) ? error.code : 'internal_error';
    return { provider, account: account.label, observedAt: new Date(now()).toISOString(), windows: [], error: code };
  }
}

export async function collectInto(dir, due, options) {
  let failed = 0;
  for (const target of due) {
    const observation = await observe(target, options);
    const now = (options.now ?? Date.now)();
    if (observation.error) {
      failed++;
      recordFailure(dir, observation.provider, observation.account, observation.error, now, observation.observedAt);
      options.log('collect_failed', { provider: observation.provider, account: observation.account, code: observation.error });
    } else {
      recordSuccess(dir, observation, now);
      options.log('collected', { provider: observation.provider, account: observation.account, windows: observation.windows.length });
    }
  }
  return failed;
}

/**
 * Pushes unseen results with their real observation times: the last good reading first, then a
 * newer failure. Stops at the first transport problem; everything left is retried next cycle.
 */
export async function pushPending(dir, config, due, { fetch, sleep, signal, log: report, state = {}, now = Date.now }) {
  if (!config.dashboardUrl) return { status: 'disabled' };
  if ((state.pushNotBefore ?? 0) > now()) return { status: 'rate_limited' };
  let token;
  try { token = await readToken(config.tokenFile); } catch (error) {
    report('push_skipped', { code: error.code ?? 'token_file_unreadable' });
    return { status: 'unauthorized' };
  }
  let rejected = false;
  for (const { provider, account } of due) {
    const entry = findEntry(readCache(dir), provider, account.label);
    if (!entry) continue;
    const seen = entry.pushed?.origin === config.dashboardUrl ? entry.pushed : {};
    const queue = [];
    if (entry.observation && seen.observedAt !== entry.observedAt) queue.push(['observedAt', entry.observation]);
    if (entry.lastError && seen.errorAt !== entry.lastError.at) queue.push(['errorAt', { provider, account: account.label, observedAt: entry.lastError.at, error: entry.lastError.code }]);
    for (const [marker, observation] of queue) {
      if (signal?.aborted) return { status: 'offline' };
      const result = await pushObservation({ origin: config.dashboardUrl, token, observation, fetch, sleep, signal });
      report('push', { provider, account: account.label, result: result.status, ...(result.code ? { code: result.code } : {}) });
      if (result.status === 'rate_limited') state.pushNotBefore = now() + result.retryAfterMs;
      if (['offline', 'rate_limited', 'unauthorized'].includes(result.status)) return { status: result.status };
      rejected ||= result.status === 'rejected';
      // A rejected or outdated payload is not resent; the next reading replaces it.
      updateEntry(dir, provider, account.label, e => {
        const marks = e.pushed?.origin === config.dashboardUrl ? e.pushed : {};
        // Another process may already have pushed something newer.
        if (!supersedes(marks[marker], observation.observedAt, now())) e.pushed = { ...marks, origin: config.dashboardUrl, [marker]: observation.observedAt };
      }, now());
    }
  }
  return { status: rejected ? 'rejected' : 'ok' };
}

export async function runOnce(config, dir, options) {
  ensureStateDir(dir);
  const all = targets(config, options.providers), cache = readCache(dir), now = (options.now ?? Date.now)();
  const due = all.filter(t => {
    const wait = dueIn(findEntry(cache, t.provider, t.account.label), options.providers[t.provider].minimumSpacingMinutes, now);
    if (wait) options.log('collect_skipped', { provider: t.provider, account: t.account.label, reason: 'min_interval' });
    return !wait;
  });
  const failed = await collectInto(dir, due, { ...options, cwd: dir });
  const push = options.push ? await pushPending(dir, config, all, options) : { status: 'disabled' };
  if (options.push && !config.dashboardUrl) options.log('push_disabled', { reason: 'no_dashboard_url' });
  return { failed, push: push.status };
}

export async function runLoop(config, dir, options) {
  const { signal, providers, now = Date.now, wait = (ms, s) => delay(ms, undefined, { signal: s }) } = options;
  ensureStateDir(dir);
  const state = {}, all = targets(config, providers);
  const interval = t => Math.max(config.intervals[t.provider], providers[t.provider].minimumSpacingMinutes);
  const entry = t => findEntry(readCache(dir), t.provider, t.account.label);
  // Kept in memory as well, so a read-only cache cannot turn the loop into a busy loop.
  const attempted = new Map();
  const remaining = t => Math.max(dueIn(entry(t), interval(t), now()), dueIn(attempted.get(t), interval(t), now()));
  while (!signal.aborted) {
    try {
      const due = all.filter(t => !remaining(t));
      for (const t of due) attempted.set(t, { lastAttemptAt: new Date(now()).toISOString() });
      await collectInto(dir, due, { ...options, cwd: dir });
      if (options.push) await pushPending(dir, config, all, { ...options, state });
    } catch (error) {
      if (signal.aborted) break;
      options.log('cycle_failed', { code: error?.code ?? 'internal_error' });
    }
    if (signal.aborted) break;
    const next = all.length ? Math.min(...all.map(remaining)) : 900000;
    try { await wait(Math.min(Math.max(next, 1000), 900000), signal); } catch { break; }
  }
}
