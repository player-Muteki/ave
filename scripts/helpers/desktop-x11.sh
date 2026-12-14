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
backup=
cleanup() {
  kill "$wm" 2>/dev/null || true
  wait "$wm" || true
  rm -f "$config"
  if [[ -n $backup ]]; then
    if [[ -f $backup/chrome-sandbox ]]; then mv -fT "$backup/chrome-sandbox" "$helper"; fi
    rmdir "$backup"
  fi
}
trap cleanup EXIT
for attempt in {1..50}; do
  if xprop -root _NET_SUPPORTING_WM_CHECK | grep -q 'window id'; then break; fi
  sleep 0.1
done
kill -0 "$wm"
xprop -root _NET_SUPPORTING_WM_CHECK | grep 'window id'
if [[ -n ${AVE_SMOKE_SANDBOX:-} ]]; then
  # Chromium prefers the adjacent helper over CHROME_DEVEL_SANDBOX. An npm
  # install or an unprivileged deb extraction cannot give that file root ownership.
  runtime=${AVE_SMOKE_EXECUTABLE:-$(node -p 'require("electron")')}
  helper=$(dirname "$runtime")/chrome-sandbox
  if [[ ! -O $helper || -L $helper || ! -x $helper || $AVE_SMOKE_SANDBOX != /* ||
        $(stat -Lc '%u:%a' "$AVE_SMOKE_SANDBOX") != 0:4755 ]]; then
    echo "Expected a disposable runtime and a root-owned mode 4755 system sandbox" >&2
    exit 1
  fi
  api=$("$helper" --get-api)
  if [[ ! $api =~ ^[0-9]+$ || $api != "$("$AVE_SMOKE_SANDBOX" --get-api)" ]]; then
    echo "Incompatible Chromium sandbox API" >&2
    exit 1
  fi
  backup=$(mktemp -d "$helper.XXXXXXXX")
  mv "$helper" "$backup/"
  ln -s "$AVE_SMOKE_SANDBOX" "$helper"
  echo "Using the system Chromium sandbox (API $api)"
  # Surface early loader and sandbox failures before Playwright captures stderr.
  if [[ -z ${AVE_SMOKE_EXECUTABLE:-} ]]; then timeout 15 "$runtime" --version; fi
fi
AVE_SMOKE_REQUIRE_WM=1 npm run test:desktop
