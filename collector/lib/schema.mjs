// Normalised observation helpers. Mirrors shared/collector.ts (a contract test keeps them aligned).
// Percent is always REMAINING percent; null means unknown.
export const errorCodes = ['not_installed', 'timeout', 'login_required', 'invalid_response', 'upstream_error', 'rate_limited', 'internal_error'];
export const maxResetCredits = 20;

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

export function window(id, label, remainingPercent, resetsAt, state = remainingPercent === null ? 'unknown' : 'ok') {
  return { id, label, remainingPercent: state === 'ok' ? remainingPercent : null, resetsAt, state };
}

/** The exact JSON body sent to POST /api/ext/collect. */
export function wireBody({ provider, account, observedAt, plan, windows, resetCredits, error }) {
  if (error) return { provider, account, observedAt, windows: [], error };
  return { provider, account, observedAt, ...(plan ? { plan } : {}), windows, ...(resetCredits ? { resetCredits } : {}) };
}
