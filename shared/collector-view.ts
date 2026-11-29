// Read-only collector metadata and credit projection shared by Node, Worker and browser.
import type { ResetCredits } from './collector';

export const collectorProviders = ['codex', 'antigravity', 'claude'] as const;
export type CollectorProvider = typeof collectorProviders[number];

export function collectorISO(value: unknown): string | null {
 if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
 const time = Date.parse(value);
 // Date.parse rolls 02-30 over into March.
 const day = value.slice(0, 10);
 if (!Number.isFinite(time) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) return null;
 return new Date(time).toISOString();
}

/** Reset credits expiring within this window are flagged as "expiring soon" (inclusive). */
export const RESET_CREDIT_EXPIRY_WARNING_MS = 72 * 3600 * 1000;

interface Target {type: string; cardLabel: string; staleAfter: number; windows: Record<string, {item: string; label: string}>}
const subscriptionWindows = {five_hour: {item: 'five_hour_percent', label: '5 小时窗口'}, weekly: {item: 'weekly_percent', label: '周额度'}};
// staleAfter is fixed per provider. A longer custom Claude interval can let a reading become stale.
export const collectorTargets: Record<CollectorProvider, Target> = {
 codex: {type: 'chatgpt', cardLabel: 'Codex', staleAfter: 1800, windows: subscriptionWindows},
 antigravity: {type: 'antigravity', cardLabel: 'Antigravity', staleAfter: 1800, windows: {
  gemini_weekly: {item: 'gemini_weekly', label: 'Gemini · 周额度'},
  gemini_five_hour: {item: 'gemini_five_hour', label: 'Gemini · 5 小时'},
  claude_gpt_weekly: {item: 'claude_gpt_weekly', label: 'Claude+GPT · 周额度'},
  claude_gpt_five_hour: {item: 'claude_gpt_five_hour', label: 'Claude+GPT · 5 小时'},
 }},
 claude: {type: 'claude', cardLabel: 'Claude Code', staleAfter: 7200, windows: {
  ...subscriptionWindows,
  five_hour: {item: 'five_hour_percent', label: '5 小时'},
  weekly_opus: {item: 'weekly_opus', label: 'Opus · 周额度'},
  weekly_sonnet: {item: 'weekly_sonnet', label: 'Sonnet · 周额度'},
 }},
};

/**
 * Live view of reset credits. Credits whose expiry has passed are removed from both the list and
 * the count. `availableCount` may exceed the details the provider gave; `incomplete` says that some
 * of the count has no known expiry, so it cannot be confirmed as still valid.
 */
export function resetCreditView(value: ResetCredits | Omit<ResetCredits, 'nextExpiresAt'>, now = Date.now()) {
 const expired = (expiresAt: string | null | undefined) => typeof expiresAt === 'string' && Date.parse(expiresAt) <= now;
 const credits = value.credits.filter(c => !expired(c.expiresAt));
 const available = [...value.credits.filter(c => c.status === 'available').map(c => c.expiresAt), ...(value.moreExpiries ?? [])];
 const live = available.filter(e => !expired(e));
 const availableCount = Math.max(live.length, value.availableCount - (available.length - live.length));
 const known = live.filter(e => e !== undefined).length;
 const expiries = live.flatMap(e => typeof e === 'string' ? [Date.parse(e)] : []);
 const next = expiries.length ? Math.min(...expiries) : null;
 return {availableCount, nextExpiresAt: next === null ? null : new Date(next).toISOString(), expiringSoon: next !== null && next - now <= RESET_CREDIT_EXPIRY_WARNING_MS, incomplete: availableCount > known, credits};
}
