// The dashboard manages the roster after its first Settings entry. Cache only the projected
// roster and its origin, so a failed pull never restores accounts removed on the last good pull.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { collectorAccountLabel, isolatedHome, isCollectorProvider, MAX_COLLECTOR_CARDS } from '../../shared/collector-accounts.ts';
import { home, readToken } from './config.mjs';
import { writePrivate } from './files.mjs';
import { withLock } from './lock.mjs';
import { retryAfterMs } from './push.mjs';

const filename = 'collector-accounts.json', maxBytes = 32768;

function parseRoster(value) {
  if (typeof value?.configured !== 'boolean' || !Array.isArray(value.accounts) ||
      value.accounts.length > MAX_COLLECTOR_CARDS || !value.configured && value.accounts.length) throw new Error('invalid_roster');
  const labels = new Set(), singleLogins = new Set(), homes = new Set();
  const accounts = value.accounts.map(raw => {
    const { provider, enabled } = raw ?? {}, label = collectorAccountLabel(raw?.label);
    const accountHome = provider === 'antigravity' ? isolatedHome(raw?.home) : null;
    const key = `${provider}:${label}`;
    if (!isCollectorProvider(provider) || !label || typeof enabled !== 'boolean' || labels.has(key) ||
        (provider === 'antigravity' ? !accountHome || homes.has(accountHome) : raw.home !== null || singleLogins.has(provider))) {
      throw new Error('invalid_roster');
    }
    labels.add(key);
    if (accountHome) homes.add(accountHome);
    else singleLogins.add(provider);
    return { provider, label, home: accountHome, enabled };
  });
  return { configured: value.configured, accounts };
}

export function readRoster(dir, origin) {
  let fd;
  try {
    fd = openSync(path.join(dir, filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.mode & 0o077 || info.size > maxBytes || process.getuid && info.uid !== process.getuid()) return null;
    const value = JSON.parse(readFileSync(fd, 'utf8'));
    return value.version === 1 && value.origin === origin && Number.isSafeInteger(value.pulledAt) ? { ...parseRoster(value), pulledAt: value.pulledAt } : null;
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

async function boundedRoster(response) {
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
    return parseRoster(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } finally {
    reader.releaseLock();
  }
}

export async function collectorAccounts(config, dir, { env, signal, fetch = globalThis.fetch, log, now = Date.now, cachedOnly = false }, state = {}) {
  const origin = config.dashboardUrl;
  if (!origin) return config.accounts;
  let roster = readRoster(dir, origin);
  if (state.roster && (!roster || state.roster.pulledAt >= roster.pulledAt)) roster = state.roster;
  if (!cachedOnly && !signal?.aborted && now() >= (state.rosterNotBefore ?? 0)) {
    const attemptAt = now();
    state.rosterNotBefore = attemptAt + 60000;
    try {
      const token = await readToken(config.tokenFile);
      const response = await fetch(`${origin}/api/ext/collector-accounts`, {
        headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'quota-collector/1' },
        redirect: 'manual',
        signal: AbortSignal.any([AbortSignal.timeout(15000), ...(signal ? [signal] : [])]),
      });
      if (response.status === 429) state.rosterNotBefore = Math.max(state.rosterNotBefore, now() + retryAfterMs(response.headers.get('Retry-After')));
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new Error('roster_unavailable');
      }
      roster = state.roster = { ...await boundedRoster(response), pulledAt: attemptAt };
      try {
        withLock(dir, 'roster', () => {
          // A once invocation may overlap the loop while its HTTP request is in flight.
          const current = readRoster(dir, origin);
          if (current?.pulledAt > attemptAt) {
            roster = state.roster = current;
            return;
          }
          writePrivate(path.join(dir, filename), JSON.stringify({ version: 1, origin, ...roster }) + '\n');
        });
      } catch {
        log('collector_roster_cache_failed');
      }
    } catch {
      if (!signal?.aborted) log('collector_roster_unavailable', { fallback: roster?.configured ? 'cache' : 'local' });
    }
  }
  if (!roster?.configured) return config.accounts;

  const primary = path.resolve(home(env ?? process.env));
  const primaryReal = await realpath(primary).catch(() => primary);
  const accounts = {}, seen = new Set([primaryReal]);
  for (const { provider, label, home: accountHome, enabled } of roster.accounts) {
    if (!enabled) continue;
    let resolved;
    if (accountHome) {
      resolved = accountHome.startsWith('~/') ? path.join(primary, accountHome.slice(2)) : accountHome;
      const actual = await realpath(resolved).catch(() => resolved);
      // Do not use the collector's primary HOME or another account's resolved HOME.
      if (!isolatedHome(actual) || seen.has(actual)) {
        log('collector_roster_invalid_home', { provider });
        continue;
      }
      seen.add(actual);
      resolved = actual;
    }
    (accounts[provider] ??= []).push({ label, ...(resolved ? { home: resolved } : {}) });
  }
  return accounts;
}
