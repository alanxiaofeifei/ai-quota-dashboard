import { describe, expect, it } from 'vitest';
import { collectorHeartbeat } from '../../shared/overview-alerts';
import { quotaAlerts, type QuotaAlertEntry } from '../../shared/quota-alerts';

const now = Date.parse('2026-11-29T00:00:00Z');
const hour = 3600000;
const at = (offset = 0) => new Date(now + offset).toISOString();
const base: QuotaAlertEntry = { key: 'card', provider: 'codex', account: 'Synthetic A', observedAt: at(),
 staleAfterSeconds: 1800, error: null, windows: [], collector: {lastContact: now} };

describe('shared quota alerts', () => {
 it('triggers per window at 20%, 10% and measured 0%, with critical alerts first', () => {
  const windows = [20.01, 20, 10.01, 10, 0].map(value => ({
   id: String(value), remainingPercent: value, resetsAt: at(hour), state: 'ok' as const,
  }));
  const alerts = quotaAlerts([{...base, windows}], now);
  expect(alerts.map(a => [a.window, a.severity])).toEqual([['10', 'critical'], ['0', 'critical'], ['20', 'warning'], ['10.01', 'warning']]);
  expect(alerts[1]).toMatchObject({id: 'limit_reached:card:0', message: '额度已用尽', resetsAt: at(hour)});
 });

 it.each([[72 * hour + 1, undefined], [72 * hour, 'warning'], [24 * hour + 1, 'warning'], [24 * hour, 'critical'], [0, undefined]])(
  'classifies expiry at %i ms', (offset, severity) => {
   const alerts = quotaAlerts([{...base, resetCredits: {nextExpiresAt: at(offset as number)}}], now);
   expect(alerts[0]?.severity).toBe(severity);
  },
 );

 it('excludes unread, retained and reset-due windows and failed or aged observations', () => {
  const usable = {id: 'five_hour', remainingPercent: 1, resetsAt: at(1), state: 'ok' as const};
  const windows = [usable, {...usable, id: 'weekly', state: 'stale' as const},
   {...usable, id: 'due', resetsAt: at()}, {...usable, id: 'disabled', state: 'disabled' as const},
   {...usable, id: 'unknown', remainingPercent: null}];
  expect(quotaAlerts([{...base, windows}], now).map(a => a.id)).toEqual(['near_limit:card:five_hour', 'collector_stale:card']);
  expect(quotaAlerts([{...base, windows: [usable], error: 'timeout'}], now)).toEqual([]);
  expect(quotaAlerts([{...base, windows: [usable], observedAt: at(-1800000)}], now)[0].id).toBe('near_limit:card:five_hour');
  expect(quotaAlerts([{...base, windows: [usable], observedAt: at(-1800001)}], now).map(a => a.id)).toEqual(['collector_stale:card']);
 });

 it('distinguishes missing contact from a failed read and does not use revoked or browser devices', () => {
  expect(quotaAlerts([{...base, observedAt: null, collector: {lastContact: null}}], now).map(a => a.id)).toEqual(['collector_offline:card']);
  expect(quotaAlerts([{...base, collector: {lastContact: null}}], now)).toEqual([]);
  expect(quotaAlerts([{...base, observedAt: null, error: 'login_required'}], now).map(a => a.id)).toEqual(['login_required:card']);
  const device = {id: 'd', name: 'Synthetic', createdAt: now, lastSeen: now, revokedAt: null};
  expect(collectorHeartbeat([device, {...device, collector: true, revokedAt: now}], now)).toBeNull();
  expect(collectorHeartbeat([{...device, collector: true, lastSeen: now - 1}], now)).toBe(now - 1);
 });
});
