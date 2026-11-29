// Contract between the headless collector (collector/), the Worker and the UI.
// Percent values are always REMAINING percent (0–100); null means unknown, never 0 or 100.
import { InputError, object, only, type ErrorCode, type QuotaItem } from './contracts';

export const collectorProviders = ['codex', 'antigravity', 'claude'] as const;
export type CollectorProvider = typeof collectorProviders[number];
export const windowStates = ['ok', 'disabled', 'unknown'] as const;
export type WindowState = typeof windowStates[number];
export const collectorErrors = ['not_installed', 'timeout', 'login_required', 'invalid_response', 'upstream_error', 'rate_limited', 'internal_error'] as const;
export type CollectorError = typeof collectorErrors[number] | ErrorCode;
export const creditStatuses = ['available', 'redeeming', 'redeemed', 'unknown'] as const;
export type CreditStatus = typeof creditStatuses[number];

export interface ResetCredit {title: string | null; status: CreditStatus; grantedAt: string | null; expiresAt: string | null}
export interface ResetCredits {availableCount: number; nextExpiresAt: string | null; credits: ResetCredit[]; moreExpiries?: (string | null)[]}
export interface CollectorWindow {id: string; label: string; remainingPercent: number | null; resetsAt: string | null; state: WindowState}
export interface Observation {
 provider: CollectorProvider; account: string; observedAt: string; plan: string | null;
 windows: CollectorWindow[]; resetCredits: Omit<ResetCredits, 'nextExpiresAt'> | null; error: CollectorError | null;
}
export interface CollectorCard {provider: CollectorProvider; account: string; error: CollectorError | null; attemptAt: string}

/** Reset credits expiring within this window are flagged as "expiring soon" (inclusive). */
export const RESET_CREDIT_EXPIRY_WARNING_MS = 72 * 3600 * 1000;
export const MAX_RESET_CREDITS = 20;
/** Expiry dates of available credits beyond the detail cap, so the count can still age. */
export const MAX_MORE_EXPIRIES = 200;
/** An unread window keeps its last value this long: longer than the longest (weekly) window. */
export const STALE_RETENTION_MS = 8 * 24 * 3600 * 1000;
/** Upper bound on automatically created cards, so a leaked device token cannot flood the dashboard. */
export const MAX_COLLECTOR_CARDS = 16;

interface Target {type: string; cardLabel: string; staleAfter: number; windows: Record<string, {item: string; label: string}>}
const subscriptionWindows = {five_hour: {item: 'five_hour_percent', label: '5 小时窗口'}, weekly: {item: 'weekly_percent', label: '周额度'}};
// staleAfter is fixed per provider and at least twice the longest interval the collector accepts.
export const collectorTargets: Record<CollectorProvider, Target> = {
 codex: {type: 'chatgpt', cardLabel: 'Codex', staleAfter: 1800, windows: subscriptionWindows},
 antigravity: {type: 'antigravity', cardLabel: 'Antigravity', staleAfter: 1800, windows: {
  gemini_weekly: {item: 'gemini_weekly', label: 'Gemini · 周额度'},
  gemini_five_hour: {item: 'gemini_five_hour', label: 'Gemini · 5 小时'},
  claude_gpt_weekly: {item: 'claude_gpt_weekly', label: 'Claude+GPT · 周额度'},
  claude_gpt_five_hour: {item: 'claude_gpt_five_hour', label: 'Claude+GPT · 5 小时'},
 }},
 claude: {type: 'claude', cardLabel: 'Claude Code', staleAfter: 7200, windows: subscriptionWindows},
};

function isoDate(value: unknown): string {
 if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) throw new InputError('invalid_date');
 const time = Date.parse(value);
 // Date.parse rolls 02-30 over into March; reject dates that do not exist.
 const day = value.slice(0, 10);
 if (!Number.isFinite(time) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) throw new InputError('invalid_date');
 return new Date(time).toISOString();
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
  return {title: c.title === null || c.title === undefined ? null : text(c.title, 80), status: c.status as CreditStatus, grantedAt: optionalDate(c.grantedAt), expiresAt: optionalDate(c.expiresAt)};
 })};
}

/** Strict whitelist parser for POST /api/ext/collect. */
export function parseCollect(value: unknown, now = Date.now()): Observation {
 const b = object(value); only(b, ['provider', 'account', 'observedAt', 'plan', 'windows', 'resetCredits', 'error']);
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
 return {provider, account, observedAt, plan, windows, resetCredits: parseResetCredits(b.resetCredits), error: null};
}

/** Snapshot items in a stable order (the provider's window table), labelled by item id for translation. */
export function collectorItems(observation: Observation): QuotaItem[] {
 return Object.entries(collectorTargets[observation.provider].windows).flatMap(([id, target]) => {
  const w = observation.windows.find(w => w.id === id);
  return w ? [{id: target.item, label: target.item, amount: w.remainingPercent, unit: 'percent' as const, resetAt: w.resetsAt, ...(w.state === 'ok' ? {} : {state: w.state})}] : [];
 });
}

/**
 * Items for the new snapshot: a window that is unknown or missing in this read keeps the value of
 * the earlier collector snapshot as state 'stale' with the time it was really observed.
 * Explicitly disabled windows stay empty.
 */
export function mergeItems(provider: CollectorProvider, items: QuotaItem[], observedAt: string, previous: {items: QuotaItem[]; observedAt: string} | null): QuotaItem[] {
 const earlier = new Map<string, QuotaItem>();
 for (const i of previous?.items ?? []) {
  if (i.amount === null || i.state !== undefined && i.state !== 'stale') continue;
  const at = i.observedAt ?? previous!.observedAt;
  if (Date.parse(observedAt) - Date.parse(at) <= STALE_RETENTION_MS) earlier.set(i.id, {...i, state: 'stale', observedAt: at});
 }
 return Object.values(collectorTargets[provider].windows).flatMap(({item}) => {
  const now = items.find(i => i.id === item), kept = !now || now.state === 'unknown' ? earlier.get(item) : undefined;
  return kept ? [kept] : now ? [now] : [];
 });
}

/**
 * Live view of reset credits. Credits whose expiry has passed are removed from both the list and
 * the count. `availableCount` may exceed the details the provider gave; `incomplete` says that some
 * of the count has no known expiry, so it cannot be confirmed as still valid.
 */
export function resetCreditView(value: ResetCredits | Omit<ResetCredits, 'nextExpiresAt'>, now = Date.now()) {
 const expired = (expiresAt: string | null) => expiresAt !== null && Date.parse(expiresAt) <= now;
 const credits = value.credits.filter(c => !expired(c.expiresAt));
 const available = [...value.credits.filter(c => c.status === 'available').map(c => c.expiresAt), ...(value.moreExpiries ?? [])];
 const live = available.filter(e => !expired(e));
 const availableCount = Math.max(live.length, value.availableCount - (available.length - live.length));
 const expiries = live.flatMap(e => e === null ? [] : [Date.parse(e)]);
 const next = expiries.length ? Math.min(...expiries) : null;
 return {availableCount, nextExpiresAt: next === null ? null : new Date(next).toISOString(), expiringSoon: next !== null && next - now <= RESET_CREDIT_EXPIRY_WARNING_MS, incomplete: availableCount > live.length, credits};
}
