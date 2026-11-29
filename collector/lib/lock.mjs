// Single instance, flock-like: an abstract-namespace socket (Linux) that the kernel releases when
// the process dies, so there is no stale lock to clean up and no check-then-create race.
import { createHash } from 'node:crypto';
import { realpathSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { ensureStateDir, writePrivate } from './cache.mjs';

function lockName(dir) {
  const key = createHash('sha256').update(`${process.getuid?.() ?? ''}:${realpathSync(dir)}`).digest('hex').slice(0, 40);
  return `\0quota-collector-${key}`;
}

function listen(dir) {
  if (process.platform !== 'linux') return Promise.reject(new Error('linux_required'));
  return new Promise((resolve, reject) => {
    const server = net.createServer(socket => socket.destroy());
    server.once('error', error => error.code === 'EADDRINUSE' ? resolve(null) : reject(error));
    server.listen(lockName(dir), () => { server.unref(); resolve(server); });
  });
}

export async function isLocked(dir) {
  const server = await listen(ensureStateDir(dir));
  if (!server) return true;
  await new Promise(resolve => server.close(resolve));
  return false;
}

/** Resolves to a release function, or null when another loop holds the lock. */
export async function acquireLock(dir) {
  const server = await listen(ensureStateDir(dir));
  if (!server) return null;
  // The pidfile is informational (for `kill`); the socket is the lock.
  const pidFile = path.join(dir, 'collector.pid');
  writePrivate(pidFile, `${process.pid}\n`);
  return async () => {
    try { unlinkSync(pidFile); } catch { /* already removed */ }
    await new Promise(resolve => server.close(resolve));
  };
}
