// Provider plugins. Each module exports:
//   collect({account, signal, env, cwd}) -> {plan, windows, resetCredits}  (throws CollectError)
//   defaultIntervalMinutes, minIntervalMinutes, maxIntervalMinutes
//   minimumSpacingMinutes  (> 0: clamp the configured interval and apply it to --once / --print)
//   supportsHome           (true: one login per account `home`)
import * as codex from './codex.mjs';
import * as antigravity from './antigravity.mjs';
import * as claude from './claude.mjs';

export const providers = { codex, antigravity, claude };
