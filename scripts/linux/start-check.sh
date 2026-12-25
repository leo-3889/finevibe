#!/usr/bin/env bash
# Starts a packaged FineVibe on a virtual display and waits for its window to load.
# Usage: scripts/linux/start-check.sh <command>   (release.yml and package-ubuntu.yml run it)
set -uo pipefail
port=9333
home=$(mktemp -d)
log=$home/start.log

# Without any CLI tool the app only shows "No CLI Provider Found" and quits.
mkdir "$home/bin"
printf '#!/bin/sh\n' > "$home/bin/claude"
chmod +x "$home/bin/claude"

HOME=$home PATH=$home/bin:$PATH setsid xvfb-run -a "$@" --disable-gpu --remote-debugging-port=$port > "$log" 2>&1 &
pid=$!
loaded=
window_open() { curl -fs -m 2 "http://127.0.0.1:$port/json" 2>/dev/null | grep -q '"url": "app://'; }
for _ in $(seq 60); do
  # Asked twice: a window that dies right after opening does not count.
  if window_open && sleep 3 && window_open; then loaded=1; break; fi
  kill -0 $pid 2>/dev/null || break
  sleep 1
done
flag=$(pgrep -af 'type=zygote' | grep -c -- --no-sandbox)
kill -- -$pid 2>/dev/null
for _ in $(seq 10); do pgrep -g $pid > /dev/null || break; sleep 1; done
kill -9 -- -$pid 2>/dev/null

if [ -z "$loaded" ]; then
  echo "::error::$1 did not open its window"
  tail -40 "$log"
  exit 1
fi
echo "$1 started ($([ "$flag" = 0 ] && echo 'sandbox on' || echo 'sandbox off'))"
