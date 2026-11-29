// latest.json: last good observation per provider+account. Failures never overwrite values.
// Every read-modify-write holds a cross-process lock, and entries only move forward in time.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { home } from './config.mjs';
import { ensureStateDir, writePrivate } from './files.mjs';
import { withLock } from './lock.mjs';
import { mergeWindows } from './schema.mjs';

export { ensureStateDir, writePrivate };
export const cacheVersion = 3;
export const stateDir = (env = process.env) => env.QUOTA_COLLECTOR_STATE_DIR || path.join(home(env), '.local', 'state', 'quota-collector');

export function readCache(dir) {
  let fd;
  try {
    fd = openSync(path.join(dir, 'latest.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) throw new Error('invalid_cache');
    const value = JSON.parse(readFileSync(fd, 'utf8'));
    if (Array.isArray(value?.accounts)) {
      if (value.version === cacheVersion) return value;
      // v3 accepts the old observations and window shapes. The next locked update persists the upgrade.
      if (value.version === 1 || value.version === 2) return { ...value, version: cacheVersion };
    }
  } catch { /* missing or damaged: start empty, the next read refills it */ }
  finally { if (fd !== undefined) closeSync(fd); }
  return { version: cacheVersion, updatedAt: null, accounts: [] };
}

export const findEntry = (cache, provider, account) => cache.accounts.find(e => e.provider === provider && e.account === account);

/**
 * True when the stored ISO time is later than the incoming one, so the incoming write is outdated.
 * A stored time from the future (clock moved back) does not count: it must not freeze the entry.
 */
export function supersedes(stored, incoming, now = Date.now()) {
  return !!stored && stored > incoming && Date.parse(stored) <= now + 60000;
}

/** A change may return false to leave the cache file untouched. */
export function updateEntry(dir, provider, account, change, now = Date.now()) {
  ensureStateDir(dir);
  return withLock(dir, 'cache', () => {
    const cache = readCache(dir);
    let entry = findEntry(cache, provider, account);
    if (!entry) {
      entry = { provider, account, observation: null, observedAt: null, fetchedAt: null, lastAttemptAt: null, lastError: null, pushed: null };
      cache.accounts.push(entry);
    }
    if (change(entry, cache) === false) return entry;
    cache.updatedAt = new Date(now).toISOString();
    writePrivate(path.join(dir, 'latest.json'), `${JSON.stringify(cache, null, 2)}\n`);
    return entry;
  });
}

export function recordSuccess(dir, observation, now = Date.now()) {
  return updateEntry(dir, observation.provider, observation.account, entry => {
    const at = observation.observedAt, written = new Date(now).toISOString();
    if (!supersedes(entry.lastAttemptAt, written, now)) entry.lastAttemptAt = written;
    if (supersedes(entry.observedAt, at, now)) return;
    // Windows this read could not see keep their earlier value, marked stale with its own time.
    const previous = entry.observation;
    const switched = previous?.accountEmail && observation.accountEmail && previous.accountEmail !== observation.accountEmail;
    entry.observation = { ...observation, windows: mergeWindows(switched ? null : previous, observation) };
    entry.observedAt = at;
    entry.fetchedAt = written;
    if (!supersedes(entry.lastError?.at, at, now)) entry.lastError = null;
  }, now);
}

/** `observedAt` is when the read failed; `now` is when it is written down. */
export function recordFailure(dir, provider, account, code, now = Date.now(), observedAt = new Date(now).toISOString()) {
  return updateEntry(dir, provider, account, entry => {
    const written = new Date(now).toISOString();
    if (!supersedes(entry.lastAttemptAt, written, now)) entry.lastAttemptAt = written;
    if (supersedes(entry.observedAt, observedAt, now) || supersedes(entry.lastError?.at, observedAt, now)) return;
    entry.lastError = { code, at: observedAt };
  }, now);
}
