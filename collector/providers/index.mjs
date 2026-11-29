// Provider plugins. Each module exports:
//   collect({account, signal, env, cwd}) -> {plan, windows, resetCredits}  (throws CollectError)
//   defaultIntervalMinutes, minIntervalMinutes, maxIntervalMinutes
//   minimumSpacingMinutes  (> 0: never read more often than this, even with --once / --print)
//   supportsHome           (true: one login per account `home`)
// `claude` is reserved for phase 2: add providers/claude.mjs and register it here.
import * as codex from './codex.mjs';
import * as antigravity from './antigravity.mjs';

export const providers = { codex, antigravity };
// Names a config may already mention before their plugin exists; ignored until then.
export const reservedProviders = ['claude'];
