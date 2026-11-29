// POST <dashboard>/api/ext/collect with the device token. The token appears only in the header.
import { setTimeout as delay } from 'node:timers/promises';
import { wireBody } from './schema.mjs';

export const maxBodyBytes = 32768;
const backoff = [1000, 5000];
const longestInlineWait = 60000;
// The Worker's own error codes. Any other reply text stays out of the log.
const workerCodes = new Set(['older_observation', 'unauthorized', 'forbidden', 'origin_rejected', 'rate_limited', 'json_required', 'body_too_large', 'invalid_json', 'invalid_input', 'invalid_date', 'invalid_provider', 'collector_card_limit', 'collector_account_inactive', 'not_found', 'internal_error', 'auth_not_configured']);

export function retryAfterMs(header, now = Date.now()) {
  if (!header) return 60000;
  const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - now;
  // The server's deadline is kept however long it is; it is never shortened.
  return Number.isFinite(ms) ? Math.max(ms, 1000) : 60000;
}

/**
 * Returns {status}: accepted | older | rejected | unauthorized | rate_limited | offline.
 * 'offline' and 'rate_limited' (with retryAfterMs) are retried on a later cycle.
 */
export async function pushObservation({ origin, token, observation, fetch = globalThis.fetch, sleep = delay, signal, timeoutMs = 15000 }) {
  const body = JSON.stringify(wireBody(observation));
  if (Buffer.byteLength(body) > maxBodyBytes) return { status: 'rejected', code: 'body_too_large' };
  for (let attempt = 0; ; attempt++) {
    let response, wait;
    try {
      response = await fetch(`${origin}/api/ext/collect`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'quota-collector/1' },
        body,
        // Never follow a redirect with the token (an Access login page means the bypass is missing).
        redirect: 'manual',
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
      });
    } catch {
      if (signal?.aborted) return { status: 'offline', code: 'aborted' };
    }
    if (response) {
      const reply = await response.json().catch(() => null);
      const code = workerCodes.has(reply?.error) ? reply.error : `http_${response.status}`;
      if (response.status === 200 && reply?.accepted === true) return { status: 'accepted' };
      if (response.status === 409) return { status: 'older', code };
      if (response.status === 401 || response.status === 403) return { status: 'unauthorized', code };
      if (response.status === 429) {
        wait = retryAfterMs(response.headers.get('Retry-After'));
        if (wait > longestInlineWait || attempt >= backoff.length) return { status: 'rate_limited', code, retryAfterMs: wait };
      } else if (response.status < 500) {
        return { status: 'rejected', code: response.status >= 300 && response.status < 400 ? 'redirected' : code };
      }
    }
    if (attempt >= backoff.length) return { status: 'offline', code: response ? `http_${response.status}` : 'network' };
    try { await sleep(wait ?? backoff[attempt], undefined, { signal }); } catch { return { status: 'offline', code: 'aborted' }; }
  }
}
