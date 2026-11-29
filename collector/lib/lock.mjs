// Linux lock files inside the 0700 state directory, so only the owner can take or fake them.
// Every contender creates its OWN uniquely named claim file (O_EXCL) and holds the lock only if no
// other live claim exists afterwards. A claim names its process (pid, kernel start time, boot id),
// so a dead holder is recognised; removing a dead claim can never remove a live one, which rules
// out the takeover race of a single shared pidfile.
import { randomBytes } from 'node:crypto';
import { closeSync, openSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ensureStateDir, writePrivate } from './files.mjs';

const claimPattern = /^(\d+)-(\d+)-([0-9a-f]+)-[0-9a-f]+$/;

/** Kernel start time of a live process; null when it is gone or a zombie. */
function startTime(pid) {
  let stat;
  try { stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
    throw error;
  }
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return fields[0] === 'Z' || fields[0] === 'X' ? null : fields[19];
}

let self;
function identity() {
  if (process.platform !== 'linux') throw new Error('linux_required');
  self ??= {
    boot: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').replace(/[^0-9a-f]/g, '').slice(0, 12),
    start: startTime(process.pid),
  };
  return self;
}

/** The one ownership test, used both to take a lock and to report it. Dead claims are removed. */
function liveClaims(dir, name) {
  const { boot } = identity(), prefix = `${name}.lock.`, live = [];
  for (const file of readdirSync(dir)) {
    const match = file.startsWith(prefix) && file.slice(prefix.length).match(claimPattern);
    if (!match) continue;
    if (match[3] === boot && startTime(Number(match[1])) === match[2]) live.push(file);
    else try { unlinkSync(path.join(dir, file)); } catch { /* another process removed it */ }
  }
  return live;
}

/** Returns a release function, or null when another live claim exists. */
function tryClaim(dir, name) {
  const { boot, start } = identity();
  const file = `${name}.lock.${process.pid}-${start}-${boot}-${randomBytes(6).toString('hex')}`;
  const full = path.join(dir, file);
  closeSync(openSync(full, 'wx', 0o600));
  const release = () => {
    try { unlinkSync(full); } catch { /* already removed */ }
  };
  try {
    if (liveClaims(dir, name).every(other => other === file)) return release;
  } catch (error) {
    release();
    throw error;
  }
  release();
  return null;
}

// Jitter, so two contenders that saw each other and both backed off do not collide again.
const jitter = attempt => 1 + Math.floor(Math.random() * Math.min(4 + attempt, 25));
const sleeper = new Int32Array(new SharedArrayBuffer(4));

/** Runs a short synchronous section while holding the named lock. Not re-entrant. */
export function withLock(dir, name, section, timeoutMs = 10000) {
  ensureStateDir(dir);
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    const release = tryClaim(dir, name);
    if (release) {
      try { return section(); } finally { release(); }
    }
    if (Date.now() > deadline) throw Object.assign(new Error('cache_locked'), { code: 'cache_locked' });
    Atomics.wait(sleeper, 0, 0, jitter(attempt));
  }
}

/** Read-only: probing never creates a claim, so it cannot get in the way of a starting loop. */
export async function isLocked(dir) {
  return liveClaims(ensureStateDir(dir), 'loop').length > 0;
}

/** Single instance for --loop. Resolves to a release function, or null when another loop holds it. */
export async function acquireLock(dir) {
  ensureStateDir(dir);
  let release = null;
  for (let attempt = 0; attempt < 5 && !release; attempt++) {
    if (attempt) await delay(jitter(attempt * 5));
    release = tryClaim(dir, 'loop');
  }
  if (!release) return null;
  // The pidfile is informational (for `kill`); the claim file is the lock.
  const pidFile = path.join(dir, 'collector.pid');
  writePrivate(pidFile, `${process.pid}\n`);
  return async () => {
    try { unlinkSync(pidFile); } catch { /* already removed */ }
    release();
  };
}
