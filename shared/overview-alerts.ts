import { collectorTargets, resetCreditView } from './collector-view';
import type { Provider } from './contracts';
import type { Device, SyncStatus } from './extension';
import type { QuotaAlertEntry } from './quota-alerts';

export function collectorHeartbeat(devices: Device[], now: number): number | null {
 return devices.reduce<number | null>((latest, d) => {
  if (!d.collector || d.revokedAt !== null || d.lastSeen === null || d.lastSeen > now + 60000) return latest;
  return Math.max(latest ?? 0, d.lastSeen);
 }, null);
}

export function overviewAlertEntry(p: Provider, heartbeat: number | null, statuses: (SyncStatus | undefined)[], now: number): QuotaAlertEntry {
 const {collector} = p;
 const snapshot = collector && p.snapshot?.source !== 'collector' ? null : p.snapshot;
 const target = collector ? collectorTargets[collector.provider] : undefined;
 const credits = snapshot?.facts.resetCredits;
 const attempt = collector ? Date.parse(collector.attemptAt) : NaN;
 // The attempt time measures the account. A device heartbeat measures the connection.
 const lastContact = Number.isFinite(attempt) && attempt <= now + 60000 ? Math.max(attempt, heartbeat ?? 0) : heartbeat;
 const syncError = statuses.some(s => s?.status === 'login_required') ? 'login_required' :
  p.credential.lastErrorCode ?? statuses.find(s => s && s.status !== 'ok')?.status ?? null;
 return {
  key: p.id, provider: collector?.provider ?? p.type, account: p.accountLabel ?? '默认账户',
  observedAt: snapshot?.observedAt ?? null, staleAfterSeconds: target?.staleAfter ?? snapshot?.staleAfter ?? 0,
  error: collector ? collector.error : syncError,
  windows: (snapshot?.items ?? []).filter(i => i.unit === 'percent').map(i => ({
   id: Object.entries(target?.windows ?? {}).find(([, w]) => w.item === i.id)?.[0] ?? i.id,
   remainingPercent: i.amount === null ? null : Number(i.amount), resetsAt: i.resetAt, state: i.state ?? 'ok',
  })),
  resetCredits: credits ? resetCreditView(credits, now) : null,
  ...(collector ? {collector: {lastContact}} : {}),
 };
}
