#!/bin/bash
# Claude GUI launcher (macOS). Double-click to start; close the window to stop.
# If the server process exits for any reason, the loop below relaunches it.
cd "$(dirname "$0")" || exit 1

# First run: install dependencies if missing (root + client). Without the client
# deps, the build below would pull a stray vite from the npx cache whose native
# binding can fail to load (code-signature / Team-ID mismatch on macOS).
if [ ! -d node_modules ]; then
  echo "[gui] installing dependencies (first run, may take a few minutes)…"
  npm install || { echo "[gui] npm install failed"; exit 1; }
fi
if [ ! -d client/node_modules ]; then
  echo "[gui] installing client dependencies…"
  npm --prefix client install || { echo "[gui] client install failed"; exit 1; }
fi

# Fail early with a clear hint if this node can't load native modules — an
# app-bundled node with macOS library validation breaks both the build and node-pty.
node scripts/check-node.cjs || exit 1

# Build the frontend once if it hasn't been built yet.
if [ ! -d client/dist ]; then
  echo "[gui] building frontend (first run)…"
  npm run build:local || { echo "[gui] build failed"; exit 1; }
fi

echo "[gui] starting (Ctrl-C twice to fully stop)…"
# Open the default browser once on first start; flipped off for relaunches.
export CGUI_OPEN_BROWSER=1
# A server that exits within 30s with any code other than 75 (including 0,
# e.g. port taken, startup crash, or repeated early SIGTERM/SIGINT) is retried
# with a doubling delay capped at 30s, so the loop doesn't respawn it every
# second. Only exit code 75 (the in-app "restart" button) or a server that had
# been running for 30s+ resets delay to 1s.
delay=1
while true; do
  started=$SECONDS
  CGUI_WATCHDOG=1 NODE_ENV=production node server/index.js
  code=$?
  ran=$((SECONDS - started))
  export CGUI_OPEN_BROWSER=0
  if [ "$code" -ne 75 ] && [ "$ran" -lt 30 ]; then
    quick=1
  else
    quick=0
    delay=1
  fi
  echo "[gui] server exited (code $code after ${ran}s) — relaunching in ${delay}s…"
  sleep "$delay"
  if [ "$quick" = 1 ]; then
    delay=$((delay * 2 > 30 ? 30 : delay * 2))
  fi
done
