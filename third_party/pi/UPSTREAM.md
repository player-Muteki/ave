# Vendored Pi runtime

This directory contains the Pi 1.10.0 runtime closure used by AVE Daemon. The
baseline is tag `v1.10.0`, commit
`23b38e60d3506a7fefc2b31db65e680f4d7a8350` from
https://github.com/earendil-works/pi.git.

`source.json` is the authoritative package list, build order, and local version.
The eight packages retain their upstream names and are private AVE workspaces at
`1.10.0-ave.1`. Chord, Durable, Env, Evals, application code, and unrelated
release automation are intentionally outside this runtime closure.

The provider model data under `packages/ai/src/providers/data` came from the
locked `@earendil-works/pi-ai@1.10.0` npm tarball because upstream Git ignores
that generated directory. Normal builds use `build:offline` and do not access
the network. Regenerate and review this data only when intentionally updating
the model catalog.

AVE uses ChatGPT (`openai-codex`) for OAuth. The Daemon passes an OAuth provider
allowlist containing only that provider, so other stored OAuth credentials are
not used. Google AI Ultra is not configured or registered; its upstream OAuth
client is approved for pi only. Other cloud models remain available through API
keys, and local models remain supported. Do not reintroduce upstream OAuth
client credentials when updating the vendored source.

Run these commands from the AVE repository root:

```sh
npm run build:pi
npm run test:pi
npm run pack:pi
```

Development uses workspace links and compiled `dist` output. Desktop packages
use the tarballs and integrity manifest in `.artifacts/pi`, never workspace
links. `npm run pi:version -- 1.10.0-ave.2` updates package versions and the
npm lockfile after a reviewed customization.

The build also compiles the TUI helper for the current platform. Generated
`native/*/prebuilds` directories are ignored by Git and included by `npm pack`.
Linux ARM64 cross builds accept `CC` and `SYSROOT`; the linker uses 64 KiB
maximum page alignment. macOS and Windows helpers must be built on their
respective platforms. Test fixtures under `packages/coding-agent/test/fixtures`
and the DOOM example's checked-in WASM are source inputs, not build output.

Tests run with one worker, an isolated temporary HOME, and
`NODE_USE_ENV_PROXY=0` so loopback OAuth tests do not inherit workstation
configuration. Do not skip failing assertions to make a platform pass. The AVE
adaptation closes one-shot OAuth callback responses with `Connection: close`;
this prevents a later login on the same port from reusing the previous login's
keep-alive socket. Bun worker-lifetime expectations target Bun 1.4 and pass
there; Bun 1.3.14 only emits the result and not the final worker-exit record.

For an upstream update, compare the same runtime closure in a temporary clone
of the new tag. Commit upstream changes separately from AVE compatibility fixes,
then update the baseline commit and local package version. Preserve LICENSE and
THIRD_PARTY_NOTICES files and review generated model-data changes separately.
