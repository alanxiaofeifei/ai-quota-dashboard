import { collectorProviders, type CollectorProvider } from './collector-view.ts';

export const MAX_COLLECTOR_CARDS = 16;

export interface CollectorAccount {
 id: string;
 provider: CollectorProvider;
 label: string;
 home: string | null;
 enabled: boolean;
}

export interface CollectorAccountStatus extends CollectorAccount {
 accountEmail: string | null;
 lastObservedAt: string | null;
 loginState: 'ok' | 'login_required' | 'never' | 'unknown';
}

export function accountEmail(value: unknown): string | null {
 if (typeof value !== 'string' || value.length > 254 || /[\p{Cc}\p{Cf}]/u.test(value)) return null;
 const email = value.trim();
 return /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)*$/.test(email) ? email : null;
}

export function collectorAccountLabel(value: unknown): string | null {
 return typeof value === 'string' && value.length <= 80 && !/[\p{Cc}\p{Cf}]/u.test(value) && value.trim() ? value.trim() : null;
}

export function isCollectorProvider(value: unknown): value is CollectorProvider {
 return collectorProviders.some(provider => provider === value);
}

export function isolatedHome(value: unknown): string | null {
 if (typeof value !== 'string' || value !== value.trim() || value.length > 512 || /[\\\p{Cc}\p{Cf}]/u.test(value)) return null;
 const segments = value.startsWith('~/') ? value.slice(2).split('/') : value.startsWith('/') ? value.slice(1).split('/') : [];
 if (!segments.length || segments.some(segment => !segment.trim() || segment === '.' || segment === '..' ||
  ['.ssh', '.gnupg', '.aws', '.codex', '.claude', '.gemini'].includes(segment))) return null;
 if (value.startsWith('/') && /^(?:boot|dev|etc|proc|run|sys|usr|bin|sbin|lib(?:32|64|x32)?)(?:\/|$)/.test(value.slice(1))) return null;
 return value;
}

/**
 * HOME of a roster entry. Omitted / null means the collector's primary HOME, which only one live
 * Antigravity account may use; other providers never take a HOME. Returns undefined when invalid.
 */
export function collectorAccountHome(provider: CollectorProvider, value: unknown): string | null | undefined {
 if (value === undefined || value === null) return null;
 return provider === 'antigravity' ? isolatedHome(value) ?? undefined : undefined;
}

/** Fixed per-item outcomes of POST /api/ext/collector-accounts. Only `collector_card_limit` leaves the account unregistered. */
export const seedResults = ['added', 'exists', 'removed', 'collector_account_conflict', 'collector_primary_home_conflict', 'collector_card_limit'] as const;
export type SeedResult = typeof seedResults[number];
