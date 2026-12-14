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
profile=
cleanup() {
  kill "$wm" 2>/dev/null || true
  wait "$wm" || true
  rm -f "$config"
  if [[ -n $profile ]]; then sudo -n apparmor_parser --skip-cache --remove <<< "$profile"; fi
}
trap cleanup EXIT
for attempt in {1..50}; do
  if xprop -root _NET_SUPPORTING_WM_CHECK | grep -q 'window id'; then break; fi
  sleep 0.1
done
kill -0 "$wm"
xprop -root _NET_SUPPORTING_WM_CHECK | grep 'window id'
if [[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
  runtime=${AVE_SMOKE_EXECUTABLE:-"$GITHUB_WORKSPACE/node_modules/electron/dist/electron"}
  if [[ $runtime != "$GITHUB_WORKSPACE/node_modules/electron/dist/electron" && $runtime != "$RUNNER_TEMP/ave/opt/ave/ave" ]] ||
     [[ ! $runtime =~ ^/[a-zA-Z0-9_./-]+$ || ! -x $runtime || $(realpath -e "$runtime") != "$runtime" ]]; then
    echo "Unexpected CI runtime path" >&2
    exit 1
  fi
  # Ubuntu 24.04 restricts unprivileged user namespaces. Allow Chromium to
  # create its sandbox for just this executable on the disposable hosted VM.
  restriction=/proc/sys/kernel/apparmor_restrict_unprivileged_userns
  if [[ -r $restriction && $(<"$restriction") == 1 ]]; then
    definition="abi <abi/4.0>,
profile ave-smoke-$$ \"$runtime\" flags=(unconfined) {
  userns,
}"
    sudo -n apparmor_parser --skip-cache --add <<< "$definition"
    profile=$definition
    echo "Allowed Chromium user namespaces for the test executable"
  fi
  # Surface early loader and sandbox failures before Playwright captures stderr.
  if [[ -z ${AVE_SMOKE_EXECUTABLE:-} ]]; then timeout 15 "$runtime" --version; fi
fi
AVE_SMOKE_REQUIRE_WM=1 npm run test:desktop
