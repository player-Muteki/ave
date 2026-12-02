#!/bin/sh
set -eu

repo=$(CDPATH='' cd -- "$(dirname -- "$0")/../../.." && pwd)
reference="$repo/filmcraft"
source="$repo/.tools/manual-editor-src"
patch="$repo/release/desktop/native/manual-editor-branding.patch"
revision=1d72183dba1a424c16404741982472f98e294253

if [ ! -d "$source/.git" ]; then
  mkdir -p "$(dirname "$source")"
  if [ -d "$reference/.git" ] && git -C "$reference" cat-file -e "$revision^{commit}" 2>/dev/null; then
    git clone --shared --no-hardlinks "$reference" "$source"
    git -C "$source" checkout --detach "$revision"
  else
    git clone --depth 1 --branch v0.21.0 https://github.com/storytold/filmcraft.git "$source"
  fi
fi
if [ "$(git -C "$source" rev-parse HEAD)" != "$revision" ]; then
  echo "手动剪辑构建副本版本与预期不一致。" >&2
  exit 1
fi
if git -C "$source" apply --check "$patch" 2>/dev/null; then
  git -C "$source" apply "$patch"
elif ! git -C "$source" apply --reverse --check "$patch"; then
  echo "手动剪辑构建副本与品牌修改补丁不一致。" >&2
  exit 1
fi

export CARGO_TARGET_DIR="$repo/.tools/manual-editor"
export CARGO_PROFILE_RELEASE_LTO=false
export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16
export CARGO_PROFILE_RELEASE_OPT_LEVEL=2
cd "$source"
cargo xtask web
dist="$CARGO_TARGET_DIR/web/dist"
cp "$source/LICENSE-APACHE" "$source/LICENSE-MIT" "$source/NOTICE" "$dist/"
cp "$source"/assets/fonts/OFL-*.txt "$dist/"
rm -f "$dist/favicon.png"
node "$repo/release/desktop/native/stage-manual-editor.mjs"
