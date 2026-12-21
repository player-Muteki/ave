# Vendored Pixelweave runtime

This directory contains the Pixelweave 0.4.1 runtime source used by AVE Daemon,
in the same version-controlled form as `third_party/pi`; it is not a link to the
sibling checkout. The baseline is commit
`9f74f0cea0bfd64042aac03c3362f8c8632ca6f4` from
https://github.com/player-Muteki/pixelweave.git. The full upstream archive
SHA-256 is `e6a0d3c3f2d58b5c100fcb213d7b480e12ba485aadd5a3b3c67599ce156c006f`.

`source.json` is the authoritative upstream identity, local package version,
build settings, dependency identity, and runtime closure. The local package
version is `0.4.1-ave.1`; the wire contract remains
`pixelweave/direct-edit/0.4`. `PW_VERSION_SUFFIX` is a CMake cache option so the
same source can be built as the unmodified upstream baseline
(`-DPW_VERSION_SUFFIX=`) or as the AVE private package (default `-ave.1`).

## Source closure and integrity

The initial 210-file runtime closure was compared blob-for-blob with the pinned
commit before AVE's build metadata changes. Eighteen JSON fixtures under
`docs/plans/*/fixtures` were then restored from that same commit because the
real `registry20`, `registry40`, and `direct_edit` tests read them. Thus the
closure has 228 upstream-derived files, 47 nlohmann/json dependency files, and
two local metadata files (`source.json` and this file): 277 files in total.
AVE changes to the upstream-derived build files are limited to `CMakeLists.txt`
and `packaging.cmake`.

Upstream release automation (`.github`), large example images (`examples`),
historical plan Markdown, metric CSV files, and all build/output trees are
outside this closure. The fixture exception is intentional: historical plan
Markdown is excluded, but the 18 JSON test inputs below `docs/plans` are source
inputs and must not be removed. Generated binaries, CMake trees, installed
trees, `__pycache__`, and test outputs are never source inputs.

`scripts/prepare_engines.py` hashes every source file except `source.json`
itself (276 files), using the algorithm recorded in `source.json`, and rejects
symlinks, generated Python files, count changes, and content changes. It also
independently verifies the nlohmann/json dependency tree. The recorded upstream
archive hash documents the original vendor comparison; an offline build uses
the verified checked-out tree and does not download that archive.

The `nlohmann_json 3.12.0` headers are a separate build dependency because the
upstream Git archive does not contain them; upstream CI installs the Python
package `nlohmann_json==3.12.0`. The 46 headers under
`vendor/nlohmann_json/include` preserve that package's include tree without
`__pycache__` or other build output. Their deterministic tree SHA-256 is
`d5f47c679a8287d176d2c319c1b609d4aec8324c4e0f4f3a6942e1ef954d6069`.
`vendor/nlohmann_json/LICENSE.MIT` is the license from the `v3.12.0` upstream
tag. CMake searches this project-local include tree before the original
build-tree fallback.

## Build and verification

Run the official prepare path from the AVE repository root with a fresh,
ignored engine directory. Builds and tests are deliberately limited to two
jobs:

```sh
AVE_ENGINE_DIR=$PWD/.artifacts/pixelweave-tools \
  python3 scripts/prepare_engines.py --only pixelweave --jobs 2
```

That command verifies the source hashes, configures and builds all targets,
runs CTest, installs into a temporary prefix, copies applicable notices, checks
the binary and dynamic libraries, runs the installed offline selfcheck, and only
then publishes `pixelweave-0.4.1-ave.1` in the engine directory. The full
private package version in the directory name allows a later `-ave.2` runtime
to coexist without overwriting this one. To recheck an
existing installation without building:

```sh
AVE_ENGINE_DIR=$PWD/.artifacts/pixelweave-tools \
  python3 scripts/prepare_engines.py --only pixelweave --verify
```

The equivalent manual build is:

```sh
cmake -S third_party/pixelweave -B .artifacts/pixelweave-build \
  -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build .artifacts/pixelweave-build --parallel 2
PYTHONDONTWRITEBYTECODE=1 ctest --test-dir .artifacts/pixelweave-build \
  --output-on-failure -j2
```

For an unmodified upstream-version comparison, configure a separate build tree
with `-DPW_VERSION_SUFFIX=`. For an upstream update, compare the same runtime
closure in a temporary clone of the new commit, verify the new archive and blob
identity, and record upstream changes separately from AVE compatibility fixes.
Do not skip failing assertions or advertise an unmeasured primitive, precision,
platform, or generation capability as available.

The installed `selfcheck.py` checks the direct-edit and MCP tool surface and
specific synthetic convert/observe/draft/commit/audit/recovery workflows. A
tool appearing in that surface is not by itself proof that AVE exposes a working
operation: each AVE adapter, authorization path, and MCP `render`/`verify` call
needs its own positive and negative integration evidence. The current AVE
service, Pi, v4 RPC and real Electron evidence is recorded in
`research/acceptance/p5.md`. It covers the controlled observe/prepare/commit,
verify, spans convert, render and independent audit workflows, candidate-only
writes, sanitized reports, hard-diagnostic refusal and explicit layer order.
Unmeasured tracking, generation, mesh, high-bit-depth and multi-frame capabilities
remain unavailable; the selfcheck and this integration evidence do not prove them.

## Licenses and dynamic dependencies

Pixelweave is MIT licensed; preserve `LICENSE` and all third-party notices when
building or distributing it. Runtime dependencies retain their own licenses,
including librsvg and Cairo (LGPL), libpng, libjpeg/libjpeg-turbo, zlib, libxml2,
nlohmann/json, and optional libdeflate and OpenSSL. Vendoring Pixelweave does not
relicense those dependencies.

On Debian Linux the prepare script copies copyright texts for the dependencies
recorded in `build-info.json`, including the dlopened libturbojpeg backend when
used. Other platforms and non-Debian distributions need a platform-specific
notice review before distribution. An AVE package must declare the actual
runtime library dependencies and must not claim that dynamically linked system
libraries are statically embedded when they are not. Notices copied from a build
machine do not prove that a different clean target has compatible library
versions; that target still needs its own installation audit.
