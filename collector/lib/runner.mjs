// Collect due accounts into the cache, then push whatever the dashboard has not seen yet.
import { setTimeout as delay } from 'node:timers/promises';
import { ensureStateDir, findEntry, readCache, recordFailure, recordSuccess, supersedes, updateEntry } from './cache.mjs';
import { readToken } from './config.mjs';
import { collectorAccounts } from './roster.mjs';
import { pushObservation } from './push.mjs';
import { CollectError, errorCodes } from './schema.mjs';

export function log(event, fields = {}, write = console.log) {
  const detail = Object.entries(fields).map(([k, v]) => ` ${k}=${typeof v === 'string' && /[\s="]/.test(v) ? JSON.stringify(v) : v}`).join('');
  write(`${new Date().toISOString()} ${event}${detail}`);
}

export const targets = (config, providers) => Object.keys(providers).flatMap(provider => (config.accounts[provider] ?? []).map(account => ({ provider, account })));

/** Milliseconds until this account may be read again after `minutes`; 0 means now. */
export function dueIn(entry, minutes, now = Date.now()) {
  // A timestamp from the future (clock moved back) must not stall the schedule.
  if (!minutes) return 0;
  const times = [entry?.lastAttemptAt, entry?.fetchedAt].map(Date.parse).filter(t => Number.isFinite(t) && t <= now + 60000);
  if (!times.length) return 0;
  const last = Math.max(...times);
  return Math.max(0, last + minutes * 60000 - now);
}

const interval = (config, { provider }, plugins) => Math.max(config.intervals?.[provider] ?? 0, plugins[provider].minimumSpacingMinutes);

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

/** Record the attempt before starting the CLI. Scheduled reads and refreshes share the lock. */
export async function collectAccount(config, dir, target, options) {
  const { provider, account } = target, now = options.now ?? Date.now;
  const plugin = options.providers[provider];
  const costly = plugin.minimumSpacingMinutes > 0;
  const spacing = options.refresh
    ? (costly ? plugin.minimumSpacingMinutes : plugin.minIntervalMinutes)
    : costly || options.scheduled ? interval(config, target, options.providers) : 0;
  const force = costly && options.force;
  if (!options.print || costly) {
    const started = now();
    let reserved = false;
    updateEntry(dir, provider, account.label, (entry, cache) => {
      // Claude uses one CLI login even if the configured label changes.
      const relevant = costly ? cache.accounts.filter(other => other.provider === provider) : [entry];
      if (!force && relevant.some(other => dueIn(other, spacing, started))) return false;
      entry.lastAttemptAt = new Date(started).toISOString();
      reserved = true;
    }, started);
    if (!reserved) return null;
  }
  const observation = await observe(target, { ...options, cwd: dir });
  if (options.print && !costly) return observation;
  if (observation.error) {
    recordFailure(dir, provider, account.label, observation.error, now(), observation.observedAt);
  } else {
    const entry = recordSuccess(dir, observation, now());
    if (options.print) return entry.observation;
  }
  return observation;
}

async function collectInto(config, dir, due, options) {
  let failed = 0, skipped = 0;
  for (const target of due) {
    const observation = await collectAccount(config, dir, target, options);
    if (!observation) {
      skipped++;
      options.log('collect_skipped', { provider: target.provider, account: target.account.label, reason: 'min_interval' });
    } else if (observation.error) {
      failed++;
      options.log('collect_failed', { provider: observation.provider, account: observation.account, code: observation.error });
    } else {
      options.log('collected', { provider: observation.provider, account: observation.account, windows: observation.windows.length });
    }
  }
  return { failed, skipped };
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
  const accounts = await collectorAccounts(config, dir, options);
  if (options.signal?.aborted) return { failed: 0, push: 'disabled' };
  const all = targets({ ...config, accounts }, options.providers).filter(t => !options.provider || t.provider === options.provider);
  const { failed, skipped } = await collectInto(config, dir, all, options);
  const push = options.push ? await pushPending(dir, config, all, options) : { status: 'disabled' };
  if (options.push && !config.dashboardUrl) options.log('push_disabled', { reason: 'no_dashboard_url' });
  return { failed: failed + (options.refresh ? skipped + Number(!all.length) : 0), push: push.status };
}

export async function runLoop(config, dir, options) {
  const { signal, providers, now = Date.now, wait = (ms, s) => delay(ms, undefined, { signal: s }) } = options;
  ensureStateDir(dir);
  const state = {};
  let all = [];
  const entry = t => findEntry(readCache(dir), t.provider, t.account.label);
  // Kept in memory as well, so a read-only cache cannot turn the loop into a busy loop.
  const attempted = new Map();
  const key = t => JSON.stringify([t.provider, t.account.label]);
  const remaining = t => {
    const minutes = interval(config, t, providers), time = now();
    return Math.max(dueIn(entry(t), minutes, time), dueIn(attempted.get(key(t)), minutes, time));
  };
  while (!signal.aborted) {
    try {
      const accounts = await collectorAccounts(config, dir, options, state);
      if (signal.aborted) break;
      all = targets({ ...config, accounts }, providers);
      const active = new Set(all.map(key));
      for (const previous of attempted.keys()) if (!active.has(previous)) attempted.delete(previous);
      const due = all.filter(t => !remaining(t));
      for (const t of due) attempted.set(key(t), { lastAttemptAt: new Date(now()).toISOString() });
      await collectInto(config, dir, due, { ...options, scheduled: true });
      if (options.push) await pushPending(dir, config, all, { ...options, state });
    } catch (error) {
      if (signal.aborted) break;
      options.log('cycle_failed', { code: error?.code ?? 'internal_error' });
    }
    if (signal.aborted) break;
    const next = all.length ? Math.min(...all.map(remaining)) : 900000;
    try { await wait(Math.min(Math.max(next, 1000), config.dashboardUrl ? 60000 : 900000), signal); } catch { break; }
  }
}
