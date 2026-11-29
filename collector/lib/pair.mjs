// Turns the dashboard's one-time pairing code (read from stdin) into a 0600 token file.
import { randomBytes } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ConfigError, configPath, dashboardOrigin, defaultAccountLabel, home, parseConfig } from './config.mjs';
import { writePrivate } from './files.mjs';

export function decodePairingCode(code) {
  const match = String(code).trim().match(/^aiq1\.([A-Za-z0-9_-]{1,2048})$/);
  let value;
  try { value = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')); } catch { throw new ConfigError('invalid_pairing_code'); }
  if (!/^[A-Za-z0-9_-]{43}$/.test(value?.token ?? '')) throw new ConfigError('invalid_pairing_code');
  return { origin: dashboardOrigin(value.url), token: value.token };
}

/**
 * Every pairing writes a NEW token file and then publishes its path together with the origin in one
 * atomic config replacement. A token file is never overwritten, so a running loop keeps sending the
 * old token to the old origin, and an interrupted pairing leaves the old pair untouched.
 */
export async function pair(code, providers, env = process.env, { write = writePrivate } = {}) {
  const { origin, token } = decodePairingCode(code);
  const file = path.resolve(configPath(env)), base = path.dirname(file);
  let config;
  try { config = JSON.parse(await readFile(file, 'utf8')); } catch (error) {
    if (error.code !== 'ENOENT') throw new ConfigError('config_not_json');
    config = { accounts: Object.fromEntries(Object.keys(providers).map(n => [n, [{ label: defaultAccountLabel }]])) };
  }
  const previous = typeof config?.tokenFile === 'string' && config.tokenFile ? config.tokenFile : 'device-token';
  const tokenFile = `${previous.replace(/\.[0-9a-f]{16}$/, '')}.${randomBytes(8).toString('hex')}`;
  const next = { ...config, dashboardUrl: origin, tokenFile };
  // Validated before anything is written.
  const parsed = parseConfig(next, providers, env, base), target = parsed.tokenFile;
  for (const dir of new Set([base, path.dirname(target)])) await mkdir(dir, { recursive: true, mode: 0o700 });
  write(target, `${token}\n`);
  try {
    write(file, `${JSON.stringify(next, null, 2)}\n`);
  } catch (error) {
    try { unlinkSync(target); } catch { /* nothing was left behind */ }
    throw error;
  }
  const replaced = previous !== config.tokenFile ? null : parseConfig({ ...next, tokenFile: config.tokenFile }, providers, env, base).tokenFile;
  return { origin, configFile: file, tokenFile: target, previousTokenFile: replaced };
}
