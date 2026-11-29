// Normalised observation helpers. Mirrors shared/collector.ts (a contract test keeps them aligned).
// Percent is always REMAINING percent; null means unknown.
import { accountEmail } from '../../shared/collector-accounts.ts';

export const errorCodes = ['not_installed', 'timeout', 'login_required', 'invalid_response', 'upstream_error', 'rate_limited', 'internal_error'];
export const maxResetCredits = 20;
/** Expiry dates kept for available credits beyond the detail cap, so the count can still age. */
export const maxMoreExpiries = 200;
/** An unread window keeps its last value this long: longer than the longest (weekly) window. */
export const staleRetentionMs = 8 * 24 * 3600 * 1000;

/** Carries a fixed code only; upstream text is never kept, logged or forwarded. */
export class CollectError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function classifyFailure(text) {
  if (/\b401\b|unauthori[sz]ed|not (?:logged|signed) ?in|log ?in|sign ?in|authenticat|credential/i.test(text)) return 'login_required';
  if (/\b429\b|too many requests/i.test(text)) return 'rate_limited';
  return 'upstream_error';
}

export function percent(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? Math.round(value * 100) / 100 : null;
}

export function epoch(seconds) {
  if (!Number.isInteger(seconds) || seconds <= 0 || seconds > 4e10) return null;
  return new Date(seconds * 1000).toISOString();
}

export function window(id, label, remainingPercent, resetsAt, state = remainingPercent === null ? 'unknown' : 'ok') {
  // A disabled window has neither a value nor a countdown.
  return { id, label, remainingPercent: state === 'ok' ? remainingPercent : null, resetsAt: state === 'disabled' ? null : resetsAt, state };
}

/**
 * Cache view of a new reading: a window that is unknown or missing now keeps the earlier value as
 * state 'stale' with the time it was really observed. Explicitly disabled windows stay empty.
 */
export function mergeWindows(previous, next) {
  const earlier = new Map();
  for (const w of previous?.windows ?? []) {
    if (w.state !== 'ok' && w.state !== 'stale') continue;
    const observedAt = w.observedAt ?? previous.observedAt;
    if (Date.parse(next.observedAt) - Date.parse(observedAt) <= staleRetentionMs) earlier.set(w.id, { ...w, state: 'stale', observedAt });
  }
  const merged = next.windows.map(w => w.state === 'unknown' && earlier.has(w.id) ? { ...earlier.get(w.id), label: w.label } : w);
  const present = new Set(next.windows.map(w => w.id));
  return [...merged, ...[...earlier.values()].filter(w => !present.has(w.id))];
}

/** The exact JSON body sent to POST /api/ext/collect. */
export function wireBody({ provider, account, accountEmail: rawEmail, observedAt, plan, windows, resetCredits, error }) {
  if (error) return { provider, account, observedAt, windows: [], error };
  // Stale values belong to an earlier read: they are sent as unknown, never as part of this one.
  const sent = windows.map(w => w.state === 'stale' ? { id: w.id, label: w.label, remainingPercent: null, resetsAt: null, state: 'unknown' } : w);
  // Pass credit details through so JSON preserves omitted expiry and explicit null.
  const email = accountEmail(rawEmail);
  return { provider, account, observedAt, ...(email ? { accountEmail: email } : {}), ...(plan ? { plan } : {}), windows: sent, ...(resetCredits ? { resetCredits } : {}) };
}
