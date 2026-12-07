#!/bin/sh
# Opens the desktop app, starting the daemon first if it is not running.
set -eu
cd "$(dirname "$0")/.."
ROOT=$(pwd)/..
CLI="node $ROOT/dist/cli/main.js"
APP=src-tauri/target/debug/daemon-app
PATH="$ROOT/.tools/node/bin:$PATH"

[ -x "$APP" ] || { echo "build the app first: cd app && npm run tauri build -- --debug --no-bundle"; exit 2; }

if ! $CLI daemon status >/dev/null 2>&1; then
  echo "starting the daemon"
  setsid nohup $CLI daemon run >/dev/null 2>&1 &
  for _ in $(seq 1 50); do $CLI daemon status >/dev/null 2>&1 && break; sleep 0.2; done
fi

# The window runs on its own; closing this terminal does not close it.
setsid "$APP" >/dev/null 2>&1 &
echo "the app is open (the daemon keeps running; stop it with: daemon daemon stop)"
