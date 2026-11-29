// Turns the dashboard's one-time pairing code (read from stdin) into a 0600 token file.
import { chmod, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { writePrivate } from './cache.mjs';
import { ConfigError, configPath, dashboardOrigin, defaultAccountLabel, home } from './config.mjs';

export function decodePairingCode(code) {
  const match = String(code).trim().match(/^aiq1\.([A-Za-z0-9_-]{1,2048})$/);
  let value;
  try { value = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')); } catch { throw new ConfigError('invalid_pairing_code'); }
  if (!/^[A-Za-z0-9_-]{43}$/.test(value?.token ?? '')) throw new ConfigError('invalid_pairing_code');
  return { origin: dashboardOrigin(value.url), token: value.token };
}

export async function pair(code, providers, env = process.env) {
  const { origin, token } = decodePairingCode(code);
  const file = path.resolve(configPath(env));
  let config;
  try { config = JSON.parse(await readFile(file, 'utf8')); } catch (error) {
    if (error.code !== 'ENOENT') throw new ConfigError('config_not_json');
    config = { accounts: Object.fromEntries(Object.keys(providers).map(n => [n, [{ label: defaultAccountLabel }]])) };
  }
  const tokenFile = config.tokenFile ?? path.join(path.dirname(file), 'device-token');
  const target = path.resolve(path.dirname(file), tokenFile.startsWith('~/') ? path.join(home(env), tokenFile.slice(2)) : tokenFile);
  for (const dir of new Set([path.dirname(file), path.dirname(target)])) await mkdir(dir, { recursive: true, mode: 0o700 });
  writePrivate(target, `${token}\n`);
  await chmod(target, 0o600);
  writePrivate(file, `${JSON.stringify({ ...config, dashboardUrl: origin, tokenFile }, null, 2)}\n`);
  return { origin, configFile: file, tokenFile: target };
}
