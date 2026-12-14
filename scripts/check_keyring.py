#!/usr/bin/env python3
"""Exercise AVE's Linux vault on a private bus with a disposable account."""
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
BINDIR = Path("/usr/bin")


def main():
    node = shutil.which("node")
    if not node:
        raise RuntimeError("Node.js is required")
    with tempfile.TemporaryDirectory(prefix="ave-vault-") as directory:
        home = Path(directory)
        runtime = home / "run"
        runtime.mkdir(mode=0o700)
        # Neither D-Bus nor any of its children inherit the user's session
        # address, keyring control socket, profile directories or API keys.
        env = dict(HOME=directory, XDG_RUNTIME_DIR=str(runtime), LC_ALL="C.UTF-8",
                   XDG_DATA_HOME=str(home / "data"), XDG_CONFIG_HOME=str(home / "config"),
                   AVE_HOME=str(home / "studio"), PATH=str(Path(node).parent) + ":/usr/bin:/bin")
        command = """
set -eu
gnome-keyring-daemon --foreground --unlock --components=secrets -C "$XDG_RUNTIME_DIR/keyring" <&0 &
keyring=$!
trap 'kill "$keyring" 2>/dev/null || true; wait "$keyring" || true' EXIT
gdbus wait --session --timeout 12 org.freedesktop.secrets
kill -0 "$keyring"
node scripts/helpers/keyring-smoke.mjs
"""
        subprocess.run([BINDIR / "dbus-run-session", "--", "/bin/bash", "-c", command],
                       check=True, timeout=150, env=env, input=secrets.token_hex().encode(), cwd=ROOT)


if __name__ == "__main__":
    main()
