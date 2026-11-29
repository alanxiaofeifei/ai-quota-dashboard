// latest.json: last good observation per provider+account. Failures never overwrite values.
import { chmodSync, closeSync, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { home } from './config.mjs';

export const cacheVersion = 1;
export const stateDir = (env = process.env) => env.QUOTA_COLLECTOR_STATE_DIR || path.join(home(env), '.local', 'state', 'quota-collector');

export function ensureStateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

/** Atomic replace with mode 0600: readers see the old file or the new one, never a partial one. */
export function writePrivate(file, content) {
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* never created or already renamed */ }
    throw error;
  }
}

export function readCache(dir) {
  try {
    const value = JSON.parse(readFileSync(path.join(dir, 'latest.json'), 'utf8'));
    if (value?.version === cacheVersion && Array.isArray(value.accounts)) return value;
  } catch { /* missing or damaged: start empty, the next read refills it */ }
  return { version: cacheVersion, updatedAt: null, accounts: [] };
}

export const findEntry = (cache, provider, account) => cache.accounts.find(e => e.provider === provider && e.account === account);

// Synchronous read-modify-write: nothing can interleave inside this process.
export function updateEntry(dir, provider, account, change, now = Date.now()) {
  const cache = readCache(ensureStateDir(dir));
  let entry = findEntry(cache, provider, account);
  if (!entry) {
    entry = { provider, account, observation: null, observedAt: null, fetchedAt: null, lastAttemptAt: null, lastError: null, pushed: null };
    cache.accounts.push(entry);
  }
  change(entry);
  cache.updatedAt = new Date(now).toISOString();
  writePrivate(path.join(dir, 'latest.json'), `${JSON.stringify(cache, null, 2)}\n`);
  return entry;
}

export function recordSuccess(dir, observation, now = Date.now()) {
  return updateEntry(dir, observation.provider, observation.account, entry => {
    entry.observation = observation;
    entry.observedAt = observation.observedAt;
    entry.fetchedAt = new Date(now).toISOString();
    entry.lastAttemptAt = entry.fetchedAt;
    entry.lastError = null;
  }, now);
}

export function recordFailure(dir, provider, account, code, now = Date.now()) {
  return updateEntry(dir, provider, account, entry => {
    entry.lastAttemptAt = new Date(now).toISOString();
    entry.lastError = { code, at: entry.lastAttemptAt };
  }, now);
}
