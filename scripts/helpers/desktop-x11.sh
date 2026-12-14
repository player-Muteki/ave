#!/usr/bin/env bash
# Exercise actual minimization without starting a second WM on the user's desktop.
set -eu
if [[ ${1:-} != --inside-xvfb ]]; then
  exec xvfb-run -a -s "-screen 0 1740x1080x24 -nolisten tcp" bash "$0" --inside-xvfb
fi

config=$(mktemp)
printf '%s\n' '<JWM><Desktops width="1" height="1"/><FocusModel>click</FocusModel></JWM>' > "$config"
jwm -f "$config" &
wm=$!
cleanup() {
  kill "$wm" 2>/dev/null || true
  wait "$wm" || true
  rm -f "$config"
}
trap cleanup EXIT
for attempt in {1..50}; do
  if xprop -root _NET_SUPPORTING_WM_CHECK | grep -q 'window id'; then break; fi
  sleep 0.1
done
kill -0 "$wm"
xprop -root _NET_SUPPORTING_WM_CHECK | grep 'window id'
AVE_SMOKE_REQUIRE_WM=1 npm run test:desktop
