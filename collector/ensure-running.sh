#!/usr/bin/env bash
# Idempotent: start the loop only if none is running. Safe for @reboot and every-5-minute cron.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
export PATH="$PATH:$HOME/.local/bin:/usr/local/bin"
status=0
node "$here/collect.mjs" --is-running || status=$?
case "$status" in
  0) exit 0 ;;
  1) exec "$here/run-loop.sh" "$@" ;;
  *) echo "ensure-running: could not check the collector (exit $status)" >&2; exit "$status" ;;
esac
