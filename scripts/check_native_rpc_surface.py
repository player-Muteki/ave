#!/usr/bin/env python3
"""Check the native-only v4 contract, dispatcher and reviewed role matrix."""
from __future__ import annotations

import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]


def check(root: Path = ROOT) -> list[str]:
    baseline = json.loads((root / "conformance/v4/access.json").read_text())
    doc = json.loads((root / "packages/contracts/src/v4.schema.json").read_text())
    dispatch = (root / "services/daemon/src/native-rpc.ts").read_text()
    network = (root / "services/daemon/src/network.ts").read_text()
    errors: list[str] = []
    if baseline.get("protocol") != 4 or doc.get("$id") != "urn:ave:v4:bundle":
        errors.append("Unsupported RPC version; native-only requires v4")
    roles = ["viewer", "operator", "owner"]
    expected: dict[str, list[str]] = {}
    for level in [*roles, "pairedOnly"]:
        for method in baseline[level]:
            if method in expected:
                errors.append(f"Role groups overlap at {method}")
            expected[method] = roles[:2] if level == "pairedOnly" else roles[roles.index(level):]
    handlers = re.findall(r'^\s*"([\w.]+)":', dispatch, re.M)
    schema = doc["x-ave-methods"]
    for label, keys in (("handlers", handlers), ("bundle", list(schema))):
        if set(keys) != expected.keys() or len(keys) != len(expected):
            errors.append(f"{label} mismatch or duplicates: {sorted(set(keys) ^ expected.keys())}")
    ids = {schema["$id"] for schema in doc["$defs"].values()}
    for name, allowed in expected.items():
        spec = schema.get(name)
        if not spec:
            continue
        if spec["roles"] != allowed:
            errors.append(f"Authorization drift at {name}")
        if spec["input"] not in ids or spec["output"] not in ids:
            errors.append(f"Missing input/output definition at {name}")
    for legacy in ("project.list", "project.run", "cut.save", "job.export",
                   "native.migration.report", "native.migration.execute", "native.migration.history"):
        if legacy in schema or legacy in handlers:
            errors.append(f"Legacy method remains reachable: {legacy}")
    guards = ("!isNativeMethod(name)", "!nativePermitted(actor.role as Role, name)",
              'name !== "native.media.chunk"', "spec.input.safeParse(params)",
              "handlers[name]", "spec.output.parse")
    positions = [dispatch.find(fragment) for fragment in guards]
    if min(positions) < 0 or positions != sorted(positions):
        errors.append("Validate role, parameters, binary framing and results in the native dispatcher")
    if 'protocol !== 4' not in network or 'SCHEMA_UNSUPPORTED' not in network:
        errors.append("The network must explicitly reject non-v4 handshakes")
    if 'from "./rpc.js"' in network:
        errors.append("The native network still has a legacy dispatcher fallback")
    return errors


if __name__ == "__main__":
    issues = check()
    if issues:
        sys.exit("\n".join(issues))
    print("AVE native-only v4 registry, dispatcher and role matrix agree")
