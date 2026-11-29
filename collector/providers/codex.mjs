// Codex: `codex app-server` JSON-RPC over stdio, method account/rateLimits/read. No model call.
import { runCli } from '../lib/exec.mjs';
import { CollectError, classifyFailure, maxResetCredits, percent, window } from '../lib/schema.mjs';

export const defaultIntervalMinutes = 10, minIntervalMinutes = 5, maxIntervalMinutes = 15, minimumSpacingMinutes = 0;
export const supportsHome = false;

const durations = { 300: ['five_hour', '5 小时窗口'], 10080: ['weekly', '周额度'] };
const statuses = ['available', 'redeeming', 'redeemed', 'unknown'];

function epoch(seconds) {
  if (!Number.isInteger(seconds) || seconds <= 0 || seconds > 4e10) return null;
  return new Date(seconds * 1000).toISOString();
}

function resetCredits(value) {
  if (!value || !Number.isInteger(value.availableCount) || value.availableCount < 0 || value.availableCount > 10000) return null;
  const credits = (Array.isArray(value.credits) ? value.credits : []).filter(c => c && typeof c === 'object').map(c => ({
    // Only these four fields leave the parser: ids, descriptions and reset types are dropped.
    title: typeof c.title === 'string' ? c.title.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 80).trim() || null : null,
    status: statuses.includes(c.status) ? c.status : 'unknown',
    grantedAt: epoch(c.grantedAt),
    expiresAt: epoch(c.expiresAt),
  }));
  // Available and soonest-expiring first, so truncation never hides the urgent ones.
  const rank = c => `${c.status === 'available' ? 0 : 1}:${c.expiresAt ?? '9999'}`;
  credits.sort((a, b) => rank(a).localeCompare(rank(b)));
  return { availableCount: value.availableCount, credits: credits.slice(0, maxResetCredits) };
}

/** Pure parser for GetAccountRateLimitsResponse. usedPercent is USED; output is REMAINING. */
export function parseRateLimits(result) {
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
  return { plan, windows, resetCredits: resetCredits(result.rateLimitResetCredits) };
}

export async function collect({ signal, env = process.env, cwd, command = 'codex', args = ['app-server'], timeoutMs = 20000 } = {}) {
  let read = 0, step = 1;
  const send = (child, message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const result = await runCli({
    command, args, env, cwd, signal, timeoutMs, interactive: true,
    onStart: child => send(child, { id: 1, method: 'initialize', params: { clientInfo: { name: 'quota-collector', version: '1' } } }),
    onStdout: (text, child) => {
      for (let end = text.indexOf('\n', read); end >= 0; end = text.indexOf('\n', read)) {
        const line = text.slice(read, end);
        read = end + 1;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        // Notifications have no id and server requests carry a method: skip both.
        if (!message || message.method || message.id !== step) continue;
        if (message.error) throw new CollectError(classifyFailure(String(message.error.message ?? '')));
        if (step === 2) return message.result ?? null;
        step = 2;
        send(child, { method: 'initialized' });
        send(child, { id: 2, method: 'account/rateLimits/read', params: null });
      }
      return undefined;
    },
    onExit: ({ stderr }) => { throw new CollectError(classifyFailure(stderr)); },
  });
  return parseRateLimits(result);
}
