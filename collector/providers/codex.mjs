// Codex: `codex app-server` JSON-RPC over stdio, method account/rateLimits/read. No model call.
import { accountEmail } from '../../shared/collector-accounts.ts';
import { cliEnv, runCli } from '../lib/exec.mjs';
import { CollectError, classifyFailure, epoch, maxMoreExpiries, maxResetCredits, percent, window } from '../lib/schema.mjs';

export const defaultIntervalMinutes = 10, minIntervalMinutes = 5, maxIntervalMinutes = 15, minimumSpacingMinutes = 0;
export const supportsHome = false;

const durations = { 300: ['five_hour', '5 小时窗口'], 10080: ['weekly', '周额度'] };
const statuses = ['available', 'redeeming', 'redeemed', 'unknown'];

// Count and expiries are derived from ALL detail rows, before the list is capped.
function resetCredits(value, now) {
  if (!value || !Number.isInteger(value.availableCount) || value.availableCount < 0 || value.availableCount > 10000) return null;
  const credits = [];
  let lapsed = 0;
  for (const c of Array.isArray(value.credits) ? value.credits : []) {
    if (!c || typeof c !== 'object') continue;
    const expiresAt = epoch(c.expiresAt), status = statuses.includes(c.status) ? c.status : 'unknown';
    // Explicit null means no expiry. An omitted field stays omitted, and a malformed
    // expiry leaves only the upstream count.
    if (expiresAt === null && c.expiresAt !== null && c.expiresAt !== undefined) continue;
    if (expiresAt !== null && Date.parse(expiresAt) <= now) {
      if (status === 'available') lapsed++;
      continue;
    }
    credits.push({
      // Project display fields only.
      title: typeof c.title === 'string' ? c.title.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 80).trim() || null : null,
      status, grantedAt: epoch(c.grantedAt), ...(c.expiresAt === undefined ? {} : { expiresAt }),
    });
  }
  // Available and soonest-expiring first, so truncation never hides the urgent ones.
  const rank = c => `${c.status === 'available' ? 0 : 1}:${c.expiresAt ?? '9999'}`;
  credits.sort((a, b) => rank(a).localeCompare(rank(b)));
  const live = credits.filter(c => c.status === 'available').length;
  const moreExpiries = credits.slice(maxResetCredits).filter(c => c.status === 'available' && c.expiresAt !== undefined).slice(0, maxMoreExpiries).map(c => c.expiresAt);
  return {
    availableCount: Math.min(10000, Math.max(live, value.availableCount - lapsed)),
    credits: credits.slice(0, maxResetCredits),
    ...(moreExpiries.length ? { moreExpiries } : {}),
  };
}

/** Pure parser for GetAccountRateLimitsResponse. usedPercent is USED; output is REMAINING. */
export function parseRateLimits(result, now = Date.now()) {
  const limits = result?.rateLimits;
  if (!limits || typeof limits !== 'object') throw new CollectError('invalid_response');
  const windows = [];
  for (const raw of [limits.primary, limits.secondary]) {
    const known = raw && durations[raw.windowDurationMins];
    if (!known || windows.some(w => w.id === known[0])) continue;
    const used = raw.usedPercent;
    const remaining = typeof used === 'number' && Number.isFinite(used) && used >= 0 ? percent(Math.max(0, 100 - used)) : null;
    windows.push(window(known[0], known[1], remaining, epoch(raw.resetsAt)));
  }
  windows.sort((a, b) => a.id.localeCompare(b.id));
  if (!windows.some(w => w.state === 'ok')) throw new CollectError('invalid_response');
  const plan = typeof limits.planType === 'string' && /^[a-z0-9_]{1,40}$/.test(limits.planType) && limits.planType !== 'unknown' ? limits.planType : null;
  return { plan, windows, resetCredits: resetCredits(result.rateLimitResetCredits, now) };
}

export function parseAccount(result) {
  return result?.account?.type === 'chatgpt' ? accountEmail(result.account.email) : null;
}

export async function collect({ signal, env = process.env, cwd, command = 'codex', args = ['app-server'], timeoutMs = 20000 } = {}) {
  let read = 0, initialized = false, rateLimits, email;
  const send = (child, message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  return runCli({
    command, args, env: cliEnv(env, ['CODEX_HOME']), cwd, signal, timeoutMs, interactive: true,
    onStart: child => send(child, { id: 1, method: 'initialize', params: { clientInfo: { name: 'quota-collector', version: '1' } } }),
    onStdout: (text, child) => {
      for (let end = text.indexOf('\n', read); end >= 0; end = text.indexOf('\n', read)) {
        const line = text.slice(read, end);
        read = end + 1;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        // Notifications have no id and server requests carry a method: skip both.
        if (!message || message.method) continue;
        if (!initialized && message.id === 1) {
          if (message.error) throw new CollectError(classifyFailure(String(message.error.message ?? '')));
          initialized = true;
          send(child, { method: 'initialized' });
          send(child, { id: 3, method: 'account/read', params: { refreshToken: false } });
          send(child, { id: 2, method: 'account/rateLimits/read', params: null });
        } else if (initialized && message.id === 2) {
          if (message.error) throw new CollectError(classifyFailure(String(message.error.message ?? '')));
          rateLimits = parseRateLimits(message.result);
        } else if (initialized && message.id === 3) {
          email = message.error ? null : parseAccount(message.result);
        }
        if (rateLimits && email !== undefined) return { ...rateLimits, ...(email ? { accountEmail: email } : {}) };
      }
      return undefined;
    },
    onExit: ({ stderr }) => {
      if (rateLimits) return { ...rateLimits, ...(email ? { accountEmail: email } : {}) };
      throw new CollectError(classifyFailure(stderr));
    },
  }).catch(error => {
    if (error.code === 'timeout' && rateLimits) return rateLimits;
    throw error;
  });
}
