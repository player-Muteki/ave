#!/usr/bin/env python3
"""Check AVE v2 contract, dispatcher and generated role matrix against the reviewed baseline."""
from __future__ import annotations

import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]


def check(root: Path = ROOT) -> list[str]:
    baseline = json.loads((root / "conformance/v2/access.json").read_text())
    doc = json.loads((root / "packages/contracts/src/v2.schema.json").read_text())
    registry = (root / "packages/contracts/src/rpc.ts").read_text()
    dispatch = (root / "services/daemon/src/rpc.ts").read_text()
    errors: list[str] = []
    if baseline.get("protocol") != 2 or doc.get("$id") != "urn:ave:v2:bundle":
        errors.append("Unsupported RPC version")
    roles = ["viewer", "operator", "owner"]
    expected: dict[str, list[str]] = {}
    for level in [*roles, "pairedOnly"]:
        for method in baseline[level]:
            if method in expected:
                errors.append(f"Role groups overlap at {method}")
            expected[method] = roles[:2] if level == "pairedOnly" else roles[roles.index(level):]
    declarations = re.findall(r'^\s*"([\w.]+)":\s*op\("(\w+)"', registry, re.M)
    handlers = re.findall(r'^\s*"([\w.]+)":', dispatch, re.M)
    schema = doc["x-ave-methods"]
    for label, keys in (("handlers", handlers), ("contract", [m for m, _ in declarations]), ("bundle", list(schema))):
        if set(keys) != expected.keys() or len(keys) != len(expected):
            errors.append(f"{label} mismatch or duplicates: {sorted(set(keys) ^ expected.keys())}")
    ids = {s["$id"] for s in doc["$defs"].values()}
    for name, minimum in declarations:
        if name not in expected or name not in schema:
            continue
        spec = schema[name]
        if spec["roles"] != expected[name] or minimum != expected[name][0]:
            errors.append(f"Authorization drift at {name}")
        if spec["input"] not in ids or spec["output"] not in ids:
            errors.append(f"Missing input/output definition at {name}")
    # The matrix is also exercised dynamically against the running dispatcher.
    guards = ("!isMethod(name)", "!permitted(actor.role, name)", "spec.input.safeParse(params)",
              'name !== "upload.chunk" && body.length', "handlers[name]", "spec.output.parse(result.value)",
              "spec.output.parse(result)")
    positions = [dispatch.find(fragment) for fragment in guards]
    if min(positions) < 0 or positions != sorted(positions):
        errors.append("Validate the role, parameters, binary framing and result at the dispatcher")
    return errors


if __name__ == "__main__":
    issues = check()
    if issues:
        sys.exit("\n".join(issues))
    print("AVE v2 RPC registry, dispatcher and role matrix agree")
