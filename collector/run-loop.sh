#!/usr/bin/env bash
# Start the collector loop detached from the terminal (no systemd). Logs go to the state dir.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
# cron has a minimal PATH; codex / agy are usually installed under ~/.local/bin.
export PATH="$PATH:$HOME/.local/bin:/usr/local/bin"
state="${QUOTA_COLLECTOR_STATE_DIR:-$HOME/.local/state/quota-collector}"
umask 077
mkdir -p "$state"
chmod 700 "$state"
log="$state/collector.log"
# Never append through a symlink or into someone else's file; tighten a log left with a wider mode.
if [ -L "$log" ] || { [ -e "$log" ] && { [ ! -f "$log" ] || [ ! -O "$log" ]; }; }; then
  echo "run-loop: refusing unsafe log file $log" >&2
  exit 1
fi
if [ -f "$log" ]; then chmod 600 "$log"; fi
if [ -f "$log" ] && [ "$(wc -c <"$log")" -gt 5242880 ]; then mv -f "$log" "$log.1"; fi
setsid nohup node "$here/collect.mjs" --loop "$@" >>"$log" 2>&1 </dev/null &
