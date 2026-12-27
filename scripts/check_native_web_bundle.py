#!/usr/bin/env python3
"""Fail if the built native web workbench contains legacy protocol payloads."""
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
BUNDLE = ROOT / "apps/web/dist/app.js"
FORBIDDEN = (
    '"project.create"', '"project.list"', '"project.get"', '"project.run"',
    '"chat.ask"', '"chat.page"', '"job.export"', '"job.document"',
    '"cut.', '"upload.', '"download.chunk"', "filmcraft", ".fcproj",
    "application/x-filmcraft",
)
REQUIRED = (
    '"native.project.list"', '"native.preview.render"',
    '"native.export.approve"', '"native.chat.ask"',
)


def main() -> int:
    if not BUNDLE.is_file():
        print(f"missing native web bundle: {BUNDLE}; run npm run build -w @ave/web", file=sys.stderr)
        return 1
    text = BUNDLE.read_text(encoding="utf8")
    errors = [f"legacy payload in native web bundle: {term}" for term in FORBIDDEN if term in text]
    errors += [f"missing native capability in web bundle: {term}" for term in REQUIRED if term not in text]
    if len(text.encode("utf8")) > 2 * 1024 * 1024:
        errors.append("native web bundle exceeds the 2 MiB review limit")
    if errors:
        for error in errors:
            print(error, file=sys.stderr)
        return 1
    print(f"native web bundle passed: {len(text.encode('utf8'))} bytes, no legacy registry or document payloads")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
