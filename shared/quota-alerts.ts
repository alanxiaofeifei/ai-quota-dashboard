// Pure quota alerts. Node 24 can run this directly and Vite/Wrangler bundle the same function.
import { RESET_CREDIT_EXPIRY_WARNING_MS } from './collector-view.ts';

export const NEAR_LIMIT_WARNING_PERCENT = 20;
export const NEAR_LIMIT_CRITICAL_PERCENT = 10;
export const RESET_CREDIT_EXPIRY_CRITICAL_MS = 24 * 3600 * 1000;

export type AlertSeverity = 'critical' | 'warning';
export interface QuotaAlert {
 id: string;
 severity: AlertSeverity;
 provider: string;
 account: string;
 window?: string;
 message: string;
 resetsAt?: string;
}
export interface AlertWindow {
 id: string;
 remainingPercent: number | null;
 resetsAt: string | null;
 state: 'ok' | 'stale' | 'disabled' | 'unknown';
}
export interface QuotaAlertEntry {
 key: string;
 provider: string;
 account: string;
 observedAt: string | null;
 staleAfterSeconds: number;
 error: string | null;
 windows: AlertWindow[];
 resetCredits?: {nextExpiresAt: string | null} | null;
 collector?: {lastContact: number | null};
}

export function isFresh(at: number, thresholdSeconds: number, now: number): boolean {
 return Number.isFinite(at) && at <= now + 60000 && now - at <= thresholdSeconds * 1000;
}

export function sortQuotaAlerts(alerts: QuotaAlert[]): QuotaAlert[] {
 return alerts.slice().sort((a, b) => (a.severity === 'critical' ? 0 : 1) - (b.severity === 'critical' ? 0 : 1));
}

export function quotaAlerts(entries: QuotaAlertEntry[], now: number, locale = 'zh-CN'): QuotaAlert[] {
 const alerts: QuotaAlert[] = [];
 const tr = (zh: string, en: string) => locale === 'en' ? en : zh;
 for (const entry of entries) {
  const {key, provider, account, windows, observedAt, staleAfterSeconds, error, resetCredits, collector} = entry;
  const add = (kind: string, severity: AlertSeverity, message: string, window?: string, resetsAt?: string | null) => {
   alerts.push({id: `${kind}:${key}${window ? `:${window}` : ''}`, severity, provider, account,
    ...(window ? {window} : {}), message, ...(resetsAt ? {resetsAt} : {})});
  };
  const fresh = observedAt !== null && isFresh(Date.parse(observedAt), staleAfterSeconds, now);
  if (collector) {
   if (observedAt !== null && (!fresh || windows.some(w => w.state === 'stale'))) {
    add('collector_stale', 'warning', tr('采集数据已过期', 'Stale collector data'));
   }
   if (!fresh && (collector.lastContact === null || !isFresh(collector.lastContact, staleAfterSeconds, now))) {
    add('collector_offline', 'critical', tr('采集器离线', 'Collector offline'));
   }
  }
  if (error === 'login_required') add('login_required', 'critical', tr('需要登录', 'Sign-in required'));
  // A future expiry is still worth surfacing on retained data. Expired credits have no alert.
  if (resetCredits?.nextExpiresAt) {
   const remaining = Date.parse(resetCredits.nextExpiresAt) - now;
   if (remaining > 0 && remaining <= RESET_CREDIT_EXPIRY_WARNING_MS) {
    add('credits_expiring', remaining <= RESET_CREDIT_EXPIRY_CRITICAL_MS ? 'critical' : 'warning',
     tr('重置券即将过期', 'Reset credit expiring soon'), undefined, resetCredits.nextExpiresAt);
   }
  }
  if (!fresh || error) continue;
  for (const w of windows) {
   const value = w.remainingPercent;
   if (w.state !== 'ok' || value === null || !Number.isFinite(value) || value < 0 || value > NEAR_LIMIT_WARNING_PERCENT ||
       w.resetsAt && Date.parse(w.resetsAt) <= now) continue;
   if (value === 0) {
    add('limit_reached', 'critical', tr('额度已用尽', 'Allowance exhausted'), w.id, w.resetsAt);
   } else {
    add('near_limit', value <= NEAR_LIMIT_CRITICAL_PERCENT ? 'critical' : 'warning',
     tr(`额度偏低 · 剩余 ${value}%`, `Low allowance · ${value}% remaining`), w.id, w.resetsAt);
   }
  }
 }
 return sortQuotaAlerts(alerts);
}
