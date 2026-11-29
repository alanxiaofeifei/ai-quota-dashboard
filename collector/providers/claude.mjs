// Claude Code: one Haiku request, with subscription windows in stream-json rate limit events.
import { accountEmail } from '../../shared/collector-accounts.ts';
import os from 'node:os';
import { cliEnv, runCli } from '../lib/exec.mjs';
import { CollectError, classifyFailure, epoch, window } from '../lib/schema.mjs';

export const defaultIntervalMinutes = 45, minIntervalMinutes = 0, maxIntervalMinutes = Number.MAX_SAFE_INTEGER, minimumSpacingMinutes = 30;
export const supportsHome = false;

const command = 'claude -p ok --model haiku --output-format stream-json --verbose --no-session-persistence';
const shellEnv = ['HOME', 'PATH', 'USER', 'LANG', 'TERM', 'TMPDIR'];
const windowsByKey = {
  five_hour: ['five_hour', '5 小时'],
  seven_day: ['weekly', '周额度'],
  seven_day_opus: ['weekly_opus', 'Opus · 周额度'],
  seven_day_sonnet: ['weekly_sonnet', 'Sonnet · 周额度'],
};
const plans = ['free', 'pro', 'max', 'max_5x', 'max_20x', 'team', 'enterprise', 'api'];

export function parseStream(stdout, { code = 0, stderr = '' } = {}) {
  let unifiedWindows, plan = null, failed = false;
  const errors = [stderr];
  for (const line of stdout.split(/\r?\n/)) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    const errorResult = message?.type === 'result' && typeof message.subtype === 'string' && message.subtype.startsWith('error_');
    if (message?.type === 'error' || message?.is_error === true || errorResult) {
      failed = true;
      errors.push(message.result, message.error?.message, message.error?.type, message.message, ...(Array.isArray(message.errors) ? message.errors : []));
    }
    const info = message?.type === 'rate_limit_event' ? message.rate_limit_info : null;
    const raw = info?.unifiedWindows;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) unifiedWindows = raw;
    const reportedPlan = info?.planType ?? info?.plan_type ?? message?.planType ?? message?.plan_type;
    if (plans.includes(reportedPlan)) plan = reportedPlan;
  }
  if (!unifiedWindows) {
    if (code === 127) throw new CollectError('not_installed');
    const reason = classifyFailure(errors.filter(value => typeof value === 'string').join('\n'));
    throw new CollectError(code !== 0 || failed || reason !== 'upstream_error' ? reason : 'invalid_response');
  }

  const windows = Object.entries(windowsByKey).flatMap(([key, [id, label]]) => {
    if (!Object.hasOwn(unifiedWindows, key)) return [];
    const raw = unifiedWindows[key];
    if (raw?.status === 'disabled') return [window(id, label, null, null, 'disabled')];
    const utilization = raw?.utilization;
    let remaining = null;
    if (raw?.status === 'rejected') remaining = 0;
    else if (raw?.status !== 'unknown' && Number.isFinite(utilization)) {
      remaining = Math.round(Math.max(0, Math.min(100, 100 - utilization * 100)) * 10) / 10;
    }
    return [window(id, label, remaining, epoch(raw?.resetsAt))];
  });
  if (!windows.some(w => w.state !== 'unknown')) throw new CollectError('invalid_response');
  return { plan, windows, resetCredits: null };
}

export function parseAuthStatus(stdout) {
  try {
    const result = JSON.parse(stdout);
    if (typeof result?.loggedIn !== 'boolean') return null;
    return { loggedIn: result.loggedIn, email: result.loggedIn ? accountEmail(result.email) : null };
  } catch {
    return null;
  }
}

export async function collect({ signal, env = process.env, timeoutMs = 90000 } = {}) {
  // Both commands load the login shell's environment. A confirmed sign-out skips the model request.
  const shell = { command: 'bash', env: cliEnv(env, [], shellEnv), cwd: os.tmpdir(), signal };
  const auth = await runCli({
    ...shell, args: ['-lc', 'claude auth status --json'], timeoutMs: Math.min(10000, timeoutMs),
    onExit: ({ stdout }) => parseAuthStatus(stdout),
  }).catch(error => {
    if (signal?.aborted) throw error;
    return null;
  });
  if (auth?.loggedIn === false) throw new CollectError('login_required');
  const reading = await runCli({
    ...shell, args: ['-lc', command], timeoutMs,
    onExit: ({ stdout, code, stderr }) => parseStream(stdout, { code, stderr }),
  });
  return { ...reading, ...(auth?.email ? { accountEmail: auth.email } : {}) };
}
