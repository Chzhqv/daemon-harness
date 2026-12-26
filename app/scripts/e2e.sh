#!/bin/sh
# The desktop app's end-to-end test. It needs a running daemon with the network door on
# ([server] http in ~/.daemon/config.toml) and a built app (npm run tauri build -- --debug --no-bundle).
#
# The app opens its real window, runs its self-test (src/e2e.ts) against the daemon, and prints one
# line per check. This script plays the outside world: it posts "hello from the cli" to the board the
# app creates. Two checks wake a real member, so it makes two small model calls.
set -eu
cd "$(dirname "$0")/.."
ROOT=$(pwd)/..
CLI="node $ROOT/dist/cli/main.js"
APP=src-tauri/target/debug/daemon-app
WORK=$(mktemp -d)
OUT=$WORK/app.out

[ -x "$APP" ] || { echo "build the app first: npm run tauri build -- --debug --no-bundle"; exit 2; }
$CLI daemon status >/dev/null 2>&1 || { echo "start the daemon first: daemon daemon run"; exit 2; }

# Folders for the picker check: a git project, a plain folder, a hidden one.
mkdir -p "$WORK/proj/alpha/.git" "$WORK/proj/Beta" "$WORK/proj/.secret"
# A real repository, beside those, for the check of the branches and the merge.
git init -q -b main "$WORK/repo"
git -C "$WORK/repo" -c user.name=e2e -c user.email=e2e@e2e commit -q --allow-empty -m first
# X11 so the window can be screenshotted with xwd on a Wayland desktop.
GDK_BACKEND=x11 DAEMON_APP_E2E=1 DAEMON_APP_E2E_CWD="$WORK/proj" "$APP" > "$OUT" 2> "$WORK/app.err" &
PID=$!

# DAEMON_APP_E2E_AT="x,y" puts the window there once it is up, on another screen say, so that the
# test does not cover what you are working in. It needs xdotool; without it the window stays.
if [ -n "${DAEMON_APP_E2E_AT:-}" ] && command -v xdotool >/dev/null 2>&1; then
  (
    for _ in $(seq 1 40); do
      for w in $(xdotool search --pid "$PID" 2>/dev/null || true); do
        # The app's own window, not the 10x10 helper windows the toolkit makes.
        if xdotool getwindowgeometry "$w" 2>/dev/null | grep -Eq 'Geometry: [0-9]{3,}x[0-9]{3,}'; then
          xdotool windowmove "$w" "${DAEMON_APP_E2E_AT%,*}" "${DAEMON_APP_E2E_AT#*,}" && exit 0
        fi
      done
      sleep 0.25
    done
  ) &
fi

BOARD=""
for _ in $(seq 1 120); do
  BOARD=$($CLI board list --json | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const b = JSON.parse(s).filter((x) => x.cwd === process.argv[1]).pop();
      console.log(b ? `b${b.id}` : "");
    });' "$WORK/proj")
  [ -n "$BOARD" ] && break
  sleep 0.5
done
[ -n "$BOARD" ] || { kill $PID 2>/dev/null || true; wait $PID 2>/dev/null || true; cat "$OUT"; echo "the app made no board"; exit 1; }
sleep 1
$CLI post "$BOARD" --wake none -- "hello from the cli" >/dev/null

wait $PID && STATUS=0 || STATUS=$?
# Put the test board away, so test runs do not fill the board list.
$CLI board archive "$BOARD" >/dev/null 2>&1 || true
cat "$OUT"
rm -rf "$WORK"
exit $STATUS
