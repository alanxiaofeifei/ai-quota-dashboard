// Contract between the headless collector (collector/), the Worker and the UI.
// Percent values are always REMAINING percent (0–100); null means unknown, never 0 or 100.
import { accountEmail } from './collector-accounts';
export { MAX_COLLECTOR_CARDS } from './collector-accounts';
import { InputError, object, only, type ErrorCode, type QuotaItem } from './contracts';
import { collectorISO, collectorProviders, collectorTargets, type CollectorProvider } from './collector-view';
export { collectorProviders, collectorTargets, resetCreditView, RESET_CREDIT_EXPIRY_WARNING_MS, type CollectorProvider } from './collector-view';
export const windowStates = ['ok', 'disabled', 'unknown'] as const;
export type WindowState = typeof windowStates[number];
export const collectorErrors = ['not_installed', 'timeout', 'login_required', 'invalid_response', 'upstream_error', 'rate_limited', 'internal_error'] as const;
export type CollectorError = typeof collectorErrors[number] | ErrorCode;
export const creditStatuses = ['available', 'redeeming', 'redeemed', 'unknown'] as const;
export type CreditStatus = typeof creditStatuses[number];

// An omitted expiry is unknown. An explicit null means the credit has no expiry.
export interface ResetCredit {title: string | null; status: CreditStatus; grantedAt: string | null; expiresAt?: string | null}
export interface ResetCredits {availableCount: number; nextExpiresAt: string | null; credits: ResetCredit[]; moreExpiries?: (string | null)[]}
export interface CollectorWindow {id: string; label: string; remainingPercent: number | null; resetsAt: string | null; state: WindowState}
export interface Observation {
 provider: CollectorProvider; account: string; accountEmail?: string; observedAt: string; plan: string | null;
 windows: CollectorWindow[]; resetCredits: Omit<ResetCredits, 'nextExpiresAt'> | null; error: CollectorError | null;
}
export interface CollectorCard {provider: CollectorProvider; account: string; error: CollectorError | null; attemptAt: string}

export const MAX_RESET_CREDITS = 20;
/** Expiry dates of available credits beyond the detail cap, so the count can still age. */
export const MAX_MORE_EXPIRIES = 200;
/** An unread window keeps its last value this long: longer than the longest (weekly) window. */
export const STALE_RETENTION_MS = 8 * 24 * 3600 * 1000;

function isoDate(value: unknown): string {
 const parsed = collectorISO(value);
 if (parsed === null) throw new InputError('invalid_date');
 return parsed;
}
const optionalDate = (value: unknown): string | null => value === null || value === undefined ? null : isoDate(value);
function text(value: unknown, max: number): string {
 if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new InputError();
 return value.trim();
}

function parseResetCredits(value: unknown): Observation['resetCredits'] {
 if (value === null || value === undefined) return null;
 const o = object(value); only(o, ['availableCount', 'credits', 'moreExpiries']);
 if (!Number.isInteger(o.availableCount) || Number(o.availableCount) < 0 || Number(o.availableCount) > 10000) throw new InputError();
 if (!Array.isArray(o.credits) || o.credits.length > MAX_RESET_CREDITS) throw new InputError();
 const more = o.moreExpiries ?? [];
 if (!Array.isArray(more) || more.length > MAX_MORE_EXPIRIES) throw new InputError();
 return {availableCount: Number(o.availableCount), ...(more.length ? {moreExpiries: more.map(optionalDate)} : {}), credits: o.credits.map(raw => {
  const c = object(raw); only(c, ['title', 'status', 'grantedAt', 'expiresAt']);
  if (!creditStatuses.includes(c.status as CreditStatus)) throw new InputError();
  return {title: c.title === null || c.title === undefined ? null : text(c.title, 80), status: c.status as CreditStatus, grantedAt: optionalDate(c.grantedAt), ...(c.expiresAt === undefined ? {} : {expiresAt: optionalDate(c.expiresAt)})};
 })};
}

/** Strict whitelist parser for POST /api/ext/collect. */
export function parseCollect(value: unknown, now = Date.now()): Observation {
 const b = object(value); only(b, ['provider', 'account', 'accountEmail', 'observedAt', 'plan', 'windows', 'resetCredits', 'error']);
 if (!collectorProviders.includes(b.provider as CollectorProvider)) throw new InputError('invalid_provider');
 const provider = b.provider as CollectorProvider, account = text(b.account, 80), observedAt = isoDate(b.observedAt);
 if (Date.parse(observedAt) > now + 30000) throw new InputError('invalid_date');
 if (!Array.isArray(b.windows) || b.windows.length > 8) throw new InputError();
 if (b.error !== undefined && b.error !== null) {
  if (!collectorErrors.includes(b.error as typeof collectorErrors[number])) throw new InputError();
  // A failed read carries no values at all.
  if (b.windows.length || b.plan != null || b.resetCredits != null) throw new InputError();
  return {provider, account, observedAt, plan: null, windows: [], resetCredits: null, error: b.error as CollectorError};
 }
 let plan: string | null = null;
 if (b.plan !== undefined && b.plan !== null) {
  plan = text(b.plan, 40);
  if (!/^[A-Za-z0-9 _.+-]+$/.test(plan)) throw new InputError();
 }
 const known = collectorTargets[provider].windows, seen = new Set<string>();
 const windows = b.windows.map(raw => {
  const w = object(raw); only(w, ['id', 'label', 'remainingPercent', 'resetsAt', 'state']);
  if (typeof w.id !== 'string' || !Object.hasOwn(known, w.id) || seen.has(w.id)) throw new InputError();
  seen.add(w.id);
  text(w.label, 80);
  if (!windowStates.includes(w.state as WindowState)) throw new InputError();
  const percent = w.remainingPercent;
  if (percent !== null && (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100)) throw new InputError();
  // 'ok' requires a number; 'disabled' and 'unknown' must not carry one.
  if ((w.state === 'ok') !== (percent !== null)) throw new InputError();
  const resetsAt = optionalDate(w.resetsAt);
  return {id: w.id, label: known[w.id].label, remainingPercent: percent as number | null, resetsAt: w.state === 'disabled' ? null : resetsAt, state: w.state as WindowState};
 });
 // An observation with nothing readable must be sent as an error, keeping the last good values.
 if (!windows.some(w => w.state !== 'unknown')) throw new InputError();
 const email = accountEmail(b.accountEmail);
 return {provider, account, ...(email ? {accountEmail: email} : {}), observedAt, plan, windows, resetCredits: parseResetCredits(b.resetCredits), error: null};
}

/** Snapshot items in a stable order (the provider's window table), labelled by item id for translation. */
export function collectorItems(observation: Observation): QuotaItem[] {
 return Object.entries(collectorTargets[observation.provider].windows).flatMap(([id, target]) => {
  const w = observation.windows.find(w => w.id === id);
  return w ? [{id: target.item, label: target.item, amount: w.remainingPercent, unit: 'percent' as const, resetAt: w.resetsAt, ...(w.state === 'ok' ? {} : {state: w.state})}] : [];
 });
}
