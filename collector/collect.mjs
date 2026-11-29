#!/usr/bin/env node
// Headless quota collector. Zero dependencies, Node 24+. See docs/collector.md.
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ensureStateDir, findEntry, readCache, stateDir } from './lib/cache.mjs';
import { loadConfig } from './lib/config.mjs';
import { acquireLock, isLocked } from './lib/lock.mjs';
import { collectorAccounts } from './lib/roster.mjs';
import { pair } from './lib/pair.mjs';
import { collectAccount, log, runLoop, runOnce, targets } from './lib/runner.mjs';
import { providers } from './providers/index.mjs';

const usage = `Usage: node collector/collect.mjs <mode> [--no-push] [--force] [--provider name]
  --once        collect enabled accounts once, update the cache and push
  --loop        keep running with per-provider intervals (single instance)
  --print       collect and print normalised JSON; never pushes
  --pair        read a dashboard pairing code from stdin and store the token (0600)
  --is-running  exit 0 if a loop is running, 1 otherwise
  --no-push     with --once / --loop: update the cache only
  --force       with --once / --print: bypass the Claude interval
  --provider    with --once: collect only codex, claude or antigravity
  --refresh     with --once --no-push: use each provider's minimum interval`;

async function readStdin() {
  let text = '';
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > 4096) break;
  }
  return text;
}

export async function main(args, env = process.env, overrides = {}) {
  const plugins = overrides.providers ?? providers, report = overrides.log ?? log;
  const modes = ['once', 'loop', 'print', 'pair', 'is-running', 'help'];
  let mode, flags;
  try {
    ({ values: flags } = parseArgs({ args, options: {
      ...Object.fromEntries(modes.map(name => [name, { type: 'boolean' }])),
      'no-push': { type: 'boolean' }, force: { type: 'boolean' }, refresh: { type: 'boolean' }, provider: { type: 'string' },
    } }));
    const selected = modes.filter(name => flags[name]);
    [mode] = selected;
    if (selected.length !== 1 || flags.force && !['once', 'print'].includes(mode) ||
        flags.provider !== undefined && (mode !== 'once' || !Object.hasOwn(plugins, flags.provider)) ||
        flags.refresh && (mode !== 'once' || !flags['no-push'])) throw new Error('invalid_arguments');
  } catch {
    console.error(usage);
    return 2;
  }
  const { force, refresh, provider } = flags;
  const push = !flags['no-push'];
  if (mode === 'help') { console.log(usage); return 0; }
  const dir = stateDir(env);
  if (mode === 'is-running') return await isLocked(dir) ? 0 : 1;
  if (mode === 'pair') {
    const saved = await pair(await readStdin(), plugins, env);
    console.log(`Paired with ${saved.origin}\nconfig: ${saved.configFile}\ntoken file (0600): ${saved.tokenFile}`);
    if (saved.previousTokenFile) console.log(`Restart the loop, then delete the old token file: ${saved.previousTokenFile}`);
    return 0;
  }
  const config = await loadConfig(plugins, env);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const options = { providers: plugins, signal: controller.signal, env, log: report, push, force, refresh, provider, fetch: overrides.fetch };
  try {
    if (mode === 'print') {
      ensureStateDir(dir);
      const output = [];
      const accounts = await collectorAccounts(config, dir, { ...options, cachedOnly: true });
      for (const target of targets({ ...config, accounts }, plugins)) {
        const observation = await collectAccount(config, dir, target, { ...options, print: true });
        if (observation) {
          output.push(observation);
          continue;
        }
        const cached = findEntry(readCache(dir), target.provider, target.account.label);
        const previous = cached?.observation;
        if (previous && cached.lastError) {
          const windows = previous.windows.map(w => w.state === 'ok' ? { ...w, state: 'stale', observedAt: previous.observedAt } : w);
          output.push({ ...previous, windows });
        } else {
          output.push(previous ?? {
            provider: target.provider, account: target.account.label, observedAt: cached?.lastError?.at ?? null,
            windows: [], error: cached?.lastError?.code ?? 'internal_error',
          });
        }
      }
      console.log(JSON.stringify(output.map(({ accountEmail: _private, ...reading }) => reading), null, 2));
      return output.some(o => o.error) ? 1 : 0;
    }
    if (mode === 'once') {
      const result = await runOnce(config, dir, options);
      return result.failed || !['ok', 'disabled'].includes(result.push) ? 1 : 0;
    }
    const release = await acquireLock(dir);
    if (!release) { report('already_running'); return 0; }
    try {
      report('loop_started', { pid: process.pid, accounts: targets(config, plugins).length, push: push && !!config.dashboardUrl });
      await runLoop(config, dir, options);
      report('loop_stopped');
    } finally {
      await release();
    }
    return 0;
  } catch (error) {
    if (controller.signal.aborted) return 0;
    throw error;
  } finally {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    // Fixed codes only: paths, upstream text and stacks stay out of the log.
    console.error(`collector_failed code=${/^[a-z_]{1,60}$/.test(error?.code ?? error?.message ?? '') ? error.code ?? error.message : 'internal_error'}`);
    process.exitCode = 2;
  });
}
