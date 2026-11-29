// Config lives outside the repository. The device token is only ever read from tokenFile.
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { reservedProviders } from '../providers/index.mjs';

export class ConfigError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
const fail = code => { throw new ConfigError(code); };

export const defaultAccountLabel = '默认账户';
export const home = env => env.HOME || os.homedir();
export const configPath = env => env.QUOTA_COLLECTOR_CONFIG || path.join(home(env), '.config', 'quota-collector', 'config.json');

function expand(value, env, base) {
  if (typeof value !== 'string' || !value || value.length > 1024 || value.includes('\0')) fail('invalid_path');
  const expanded = value === '~' || value.startsWith('~/') ? path.join(home(env), value.slice(1)) : value;
  return path.resolve(base, expanded);
}

export function dashboardOrigin(value) {
  let url;
  try { url = new URL(value); } catch { fail('invalid_dashboard_url'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || !(url.protocol === 'https:' || url.protocol === 'http:' && local)) fail('invalid_dashboard_url');
  return url.origin;
}

function object(value, keys, code) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) fail(code);
  return value;
}

export function parseConfig(value, providers, env, base) {
  // Unknown keys are rejected, so a token pasted into the config is noticed rather than ignored.
  object(value, ['dashboardUrl', 'tokenFile', 'accounts', 'intervals'], 'invalid_config');
  if ((value.dashboardUrl === undefined) !== (value.tokenFile === undefined)) fail('dashboard_url_and_token_file_go_together');
  const accounts = {}, intervals = {};
  const names = [...Object.keys(providers), ...reservedProviders];
  object(value.accounts, names, 'unknown_provider');
  object(value.intervals ?? {}, names, 'unknown_provider');
  for (const [name, plugin] of Object.entries(providers)) {
    const list = value.accounts[name] ?? [];
    if (!Array.isArray(list) || list.length > 8 || !plugin.supportsHome && list.length > 1) fail('invalid_accounts');
    accounts[name] = list.map(raw => {
      object(raw, plugin.supportsHome ? ['label', 'home'] : ['label'], 'invalid_accounts');
      const label = raw.label;
      if (typeof label !== 'string' || !label.trim() || label.length > 80 || /[\x00-\x1f\x7f]/.test(label)) fail('invalid_account_label');
      return { label: label.trim(), ...(raw.home === undefined ? {} : { home: expand(raw.home, env, base) }) };
    });
    // Two entries sharing a label or a HOME would report one login as two accounts.
    if (new Set(accounts[name].map(a => a.label)).size !== accounts[name].length) fail('duplicate_account_label');
    if (new Set(accounts[name].map(a => a.home ?? path.resolve(home(env)))).size !== accounts[name].length) fail('duplicate_account_home');
    const minutes = value.intervals?.[name] ?? plugin.defaultIntervalMinutes;
    if (!Number.isInteger(minutes) || minutes < plugin.minIntervalMinutes || minutes > plugin.maxIntervalMinutes) fail('invalid_interval');
    intervals[name] = minutes;
  }
  return {
    dashboardUrl: value.dashboardUrl === undefined ? null : dashboardOrigin(value.dashboardUrl),
    tokenFile: value.tokenFile === undefined ? null : expand(value.tokenFile, env, base),
    accounts, intervals,
  };
}

export async function loadConfig(providers, env = process.env) {
  const file = configPath(env);
  let text;
  try { text = await readFile(file, 'utf8'); } catch (error) {
    if (error.code !== 'ENOENT' || env.QUOTA_COLLECTOR_CONFIG) fail('config_unreadable');
    // No config at all: read the default logins locally, push nothing.
    return parseConfig({ accounts: Object.fromEntries(Object.keys(providers).map(n => [n, [{ label: defaultAccountLabel }]])) }, providers, env, home(env));
  }
  let value;
  try { value = JSON.parse(text); } catch { fail('config_not_json'); }
  return parseConfig(value, providers, env, path.dirname(path.resolve(file)));
}

export async function readToken(file) {
  let handle;
  // Non-blocking, so a FIFO cannot hang the cycle; no-follow, so a symlink is refused.
  try { handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); } catch (error) {
    fail(error.code === 'ELOOP' ? 'token_file_invalid' : 'token_file_unreadable');
  }
  try {
    // Checked on the open descriptor, so the file cannot be swapped between check and read.
    const info = await handle.stat();
    if (!info.isFile() || info.size > 256) fail('token_file_invalid');
    if (process.getuid && info.uid !== process.getuid()) fail('token_file_permissions');
    if (process.platform !== 'win32' && info.mode & 0o077) fail('token_file_permissions');
    const token = (await handle.readFile('utf8')).trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) fail('token_file_invalid');
    return token;
  } finally {
    await handle.close();
  }
}
