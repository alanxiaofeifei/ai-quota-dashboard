// Antigravity: `agy --print "/usage"` prints tab-separated REMAINING percentages. No model call.
import { stat } from 'node:fs/promises';
import { cliEnv, runCli } from '../lib/exec.mjs';
import { CollectError, classifyFailure, percent, window } from '../lib/schema.mjs';

export const defaultIntervalMinutes = 10, minIntervalMinutes = 5, maxIntervalMinutes = 15, minimumSpacingMinutes = 0;
export const supportsHome = true;

const pools = { 'gemini models': ['gemini', 'Gemini'], 'claude and gpt models': ['claude_gpt', 'Claude+GPT'] };
const spans = { 'weekly limit remaining': ['weekly', '周额度'], 'five hour limit remaining': ['five_hour', '5 小时'] };

function date(value) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const time = Date.parse(value), day = Date.parse(`${value.slice(0, 10)}T00:00:00Z`);
  // Date.parse rolls 02-30 over into March; a date that does not exist is not a reset time.
  if (!Number.isFinite(time) || !Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== value.slice(0, 10)) return null;
  return new Date(time).toISOString();
}

/** Pure parser. Missing or unrecognised values are 'unknown'; 'disabled' stays disabled. */
export function parseUsage(text) {
  const found = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const [poolName = '', spanName = '', value = '', reset = ''] = line.split('\t').map(part => part.trim());
    const pool = pools[poolName.toLowerCase()], span = spans[spanName.toLowerCase()];
    if (!pool || !span) continue;
    const id = `${pool[0]}_${span[0]}`;
    if (found.has(id)) throw new CollectError('invalid_response');
    const match = value.match(/^(\d{1,3}(?:\.\d+)?)%$/);
    const remaining = match ? percent(Number(match[1])) : null;
    const state = value.toLowerCase() === 'disabled' ? 'disabled' : remaining === null ? 'unknown' : 'ok';
    found.set(id, window(id, `${pool[1]} · ${span[1]}`, remaining, date(reset), state));
  }
  const windows = Object.values(pools).flatMap(([poolId, poolLabel]) => Object.values(spans).map(([spanId, spanLabel]) => {
    const id = `${poolId}_${spanId}`;
    return found.get(id) ?? window(id, `${poolLabel} · ${spanLabel}`, null, null, 'unknown');
  }));
  // Nothing readable is a failure: the last good values are kept instead.
  if (!windows.some(w => w.state !== 'unknown')) throw new CollectError('invalid_response');
  return { plan: null, windows, resetCredits: null };
}

export async function collect({ account = {}, signal, env = process.env, cwd, command = 'agy', args = ['--print', '/usage'], timeoutMs = 15000 } = {}) {
  const childEnv = cliEnv(env);
  if (account.home) {
    // A separate HOME is a separate `agy` login; XDG overrides would defeat that.
    const info = await stat(account.home).catch(() => null);
    if (!info?.isDirectory()) throw new CollectError('login_required');
    childEnv.HOME = account.home;
    for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) delete childEnv[key];
  }
  const checkLogin = text => {
    if (/\bauthentication required\b/i.test(text)) throw new CollectError('login_required');
  };
  return runCli({
    command, args, env: childEnv, cwd, signal, timeoutMs,
    onStdout: checkLogin, onStderr: checkLogin,
    onExit: ({ code, stdout, stderr }) => {
      if (code !== 0) throw new CollectError(classifyFailure(`${stderr}\n${stdout.slice(0, 4096)}`));
      try { return parseUsage(stdout); } catch (error) {
        const reason = classifyFailure(`${stderr}\n${stdout.slice(0, 4096)}`);
        throw reason === 'login_required' ? new CollectError(reason) : error;
      }
    },
  });
}
