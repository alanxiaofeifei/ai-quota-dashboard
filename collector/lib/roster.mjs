// The dashboard manages the roster once it has an entry. Before relying on it, the collector
// registers (seeds) its local config accounts, so a first Settings entry cannot drop them. Cache
// only the projected roster, its origin and which local labels the dashboard has acknowledged, so a
// failed pull never restores accounts removed on the last good pull.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { collectorAccountLabel, isolatedHome, isCollectorProvider, MAX_COLLECTOR_CARDS, seedResults } from '../../shared/collector-accounts.ts';
import { home, readToken } from './config.mjs';
import { writePrivate } from './files.mjs';
import { withLock } from './lock.mjs';
import { retryAfterMs } from './push.mjs';

const filename = 'collector-accounts.json', maxBytes = 32768;

function parseRoster(value) {
  if (typeof value?.configured !== 'boolean' || !Array.isArray(value.accounts) ||
      value.accounts.length > MAX_COLLECTOR_CARDS || !value.configured && value.accounts.length) throw new Error('invalid_roster');
  // One HOME-less entry per provider: the single Codex / Claude login, or the primary-HOME Antigravity.
  const labels = new Set(), primary = new Set(), homes = new Set();
  const accounts = value.accounts.map(raw => {
    const { provider, enabled } = raw ?? {}, label = collectorAccountLabel(raw?.label);
    const accountHome = provider === 'antigravity' && raw?.home !== null ? isolatedHome(raw?.home) : null;
    const key = `${provider}:${label}`;
    if (!isCollectorProvider(provider) || !label || typeof enabled !== 'boolean' || labels.has(key) ||
        (accountHome ? homes.has(accountHome) : raw.home !== null || primary.has(provider))) {
      throw new Error('invalid_roster');
    }
    labels.add(key);
    if (accountHome) homes.add(accountHome);
    else primary.add(provider);
    return { provider, label, home: accountHome, enabled };
  });
  return { configured: value.configured, accounts };
}

function parseRegistered(value) {
  if (!Array.isArray(value) || value.length > 64) throw new Error('invalid_roster');
  return value.map(({ provider, label } = {}) => {
    if (!isCollectorProvider(provider) || collectorAccountLabel(label) !== label) throw new Error('invalid_roster');
    return { provider, label };
  });
}

export function readRoster(dir, origin) {
  let fd;
  try {
    fd = openSync(path.join(dir, filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.mode & 0o077 || info.size > maxBytes || process.getuid && info.uid !== process.getuid()) return null;
    const value = JSON.parse(readFileSync(fd, 'utf8'));
    // Version 1 predates seeding: none of the local labels count as acknowledged yet.
    if (![1, 2].includes(value.version) || value.origin !== origin || !Number.isSafeInteger(value.pulledAt)) return null;
    return { ...parseRoster(value), pulledAt: value.pulledAt, registered: value.version === 2 ? parseRegistered(value.registered) : [] };
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

async function boundedJson(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('invalid_roster');
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error('invalid_roster');
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    reader.releaseLock();
  }
}

const keyOf = ({ provider, label }) => `${provider}\0${label}`;

/** Local config accounts as seed items: HOME under the primary HOME as `~/…`, the primary HOME itself as none. */
async function seedItems(config, primary, primaryReal, log) {
  const items = [];
  for (const [provider, list] of Object.entries(config.accounts ?? {})) {
    if (!isCollectorProvider(provider)) continue;
    for (const { label, home: accountHome } of list) {
      let value = null;
      if (provider === 'antigravity' && accountHome && await realpath(accountHome).catch(() => accountHome) !== primaryReal) {
        const relative = path.relative(primary, accountHome);
        value = relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? `~/${relative}` : accountHome;
      }
      const code = value !== null ? !isolatedHome(value) && 'invalid_home'
        : items.some(item => item.provider === provider && !item.home) && 'duplicate_account_home';
      if (code) {
        // Stays a local target (see resolveTargets); only its registration is skipped.
        log('collector_seed_skipped', { provider, account: label, code });
        continue;
      }
      items.push({ provider, label, ...(value === null ? {} : { home: value }) });
    }
  }
  return items;
}

function parseSeed(value, items) {
  const roster = parseRoster(value);
  if (!Array.isArray(value.results) || value.results.length !== items.length) throw new Error('invalid_roster');
  const results = value.results.map(({ provider, label, result } = {}, i) => {
    if (provider !== items[i].provider || label !== items[i].label || !seedResults.includes(result)) throw new Error('invalid_roster');
    return { provider, label, result };
  });
  return { roster, results };
}

async function request(fetch, url, token, signal, init = {}) {
  return fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'quota-collector/1', ...init.headers },
    redirect: 'manual',
    signal: AbortSignal.any([AbortSignal.timeout(15000), ...(signal ? [signal] : [])]),
  });
}

/**
 * Collection targets from a configured roster: its enabled accounts, plus local accounts the
 * dashboard has not acknowledged yet (never dropped). An acknowledged label that is absent was
 * removed in Settings. A local entry is also covered when the roster already holds its login: the
 * single Codex / Claude login, the primary-HOME Antigravity, or the same resolved isolated HOME.
 */
async function resolveTargets(roster, local, registered, primary, primaryReal, log) {
  const accounts = {}, seen = new Set([primaryReal]), covered = new Set(), logins = new Set(), homes = new Set();
  const acknowledged = new Set(registered.map(keyOf));
  const resolve = async accountHome => {
    const resolved = accountHome.startsWith('~/') ? path.join(primary, accountHome.slice(2)) : accountHome;
    return realpath(resolved).catch(() => resolved);
  };
  for (const { provider, label, home: accountHome, enabled } of roster.accounts) {
    covered.add(keyOf({ provider, label }));
    if (!accountHome) logins.add(provider);
    const actual = accountHome ? await resolve(accountHome) : undefined;
    if (actual) homes.add(actual);
    if (!enabled) continue;
    if (actual) {
      // Do not use the collector's primary HOME or another account's resolved HOME.
      if (!isolatedHome(actual) || seen.has(actual)) {
        log('collector_roster_invalid_home', { provider });
        continue;
      }
      seen.add(actual);
    }
    (accounts[provider] ??= []).push({ label, ...(actual ? { home: actual } : {}) });
  }
  for (const [provider, list] of Object.entries(local)) {
    for (const account of list) {
      if (covered.has(keyOf({ provider, label: account.label })) || acknowledged.has(keyOf({ provider, label: account.label }))) continue;
      const actual = account.home ? await realpath(account.home).catch(() => account.home) : primaryReal;
      if (actual === primaryReal ? logins.has(provider) : homes.has(actual)) continue;
      if (actual === primaryReal) logins.add(provider);
      else homes.add(actual);
      (accounts[provider] ??= []).push(account);
    }
  }
  return accounts;
}

export async function collectorAccounts(config, dir, { env, signal, fetch = globalThis.fetch, log, now = Date.now, cachedOnly = false, push = true }, state = {}) {
  const origin = config.dashboardUrl;
  if (!origin) return config.accounts;
  const primary = path.resolve(home(env ?? process.env));
  const primaryReal = await realpath(primary).catch(() => primary);
  let roster = readRoster(dir, origin);
  if (state.roster && (!roster || state.roster.pulledAt >= roster.pulledAt)) roster = state.roster;
  if (!cachedOnly && !signal?.aborted && now() >= (state.rosterNotBefore ?? 0)) {
    const attemptAt = now(), url = `${origin}/api/ext/collector-accounts`;
    state.rosterNotBefore = attemptAt + 60000;
    const limited = response => {
      if (response.status === 429) state.rosterNotBefore = Math.max(state.rosterNotBefore, now() + retryAfterMs(response.headers.get('Retry-After')));
    };
    try {
      const token = await readToken(config.tokenFile);
      let pulled, registered = roster?.registered ?? [];
      // Seed once per start (retried each minute until it succeeds); --no-push writes nothing upstream.
      if (push && !state.seeded) {
        const items = await seedItems(config, primary, primaryReal, log);
        let limitedSeed = false;
        try {
          if (!items.length) state.seeded = true;
          else {
            const response = await request(fetch, url, token, signal, {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accounts: items }),
            });
            limited(response);
            limitedSeed = response.status === 429;
            if (response.status !== 200) {
              await response.body?.cancel();
              throw new Error('seed_unavailable');
            }
            const seeded = parseSeed(await boundedJson(response), items);
            pulled = seeded.roster;
            registered = seeded.results.filter(r => r.result !== 'collector_card_limit').map(({ provider, label }) => ({ provider, label }));
            state.seeded = true;
            for (const { provider, label, result } of seeded.results) {
              if (result !== 'exists') log('collector_seed', { provider, account: label, result });
            }
          }
        } catch {
          if (signal?.aborted) throw new Error('aborted');
          log('collector_seed_failed');
          if (limitedSeed) throw new Error('rate_limited');
        }
      }
      if (!pulled) {
        const response = await request(fetch, url, token, signal);
        limited(response);
        if (response.status !== 200) {
          await response.body?.cancel();
          throw new Error('roster_unavailable');
        }
        pulled = parseRoster(await boundedJson(response));
      }
      roster = state.roster = { ...pulled, pulledAt: attemptAt, registered };
      try {
        withLock(dir, 'roster', () => {
          // A once invocation may overlap the loop while its HTTP request is in flight.
          const current = readRoster(dir, origin);
          if (current?.pulledAt > attemptAt) {
            roster = state.roster = current;
            return;
          }
          writePrivate(path.join(dir, filename), JSON.stringify({ version: 2, origin, ...roster }) + '\n');
        });
      } catch {
        log('collector_roster_cache_failed');
      }
    } catch {
      if (!signal?.aborted) log('collector_roster_unavailable', { fallback: roster?.configured ? 'cache' : 'local' });
    }
  }
  if (!roster?.configured) return config.accounts;
  return resolveTargets(roster, config.accounts ?? {}, roster.registered ?? [], primary, primaryReal, log);
}
