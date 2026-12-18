#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root/apps/mobile"

export EXPO_NO_TELEMETRY=1
"$root/node_modules/.bin/expo" prebuild --platform android --no-install \
  --template "$root/node_modules/expo/template.tgz"

cd android
# Expo's release variant embeds the JS bundle and uses the template's test key.
./gradlew :app:assembleRelease "$@"

version="$(node -p 'require("../package.json").version')"
output="$root/dist/release/AVE-$version-android-preview.apk"
mkdir -p "$(dirname "$output")"
cp app/build/outputs/apk/release/app-release.apk "$output"
printf 'Android preview APK: %s\n' "$output"
