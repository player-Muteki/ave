"""Emit and verify the offline Pixelweave 0.1.9 direct-edit schema registry.

Never modifies the frozen v1, 0.2-draft.1, or 0.2-draft.2 registries.
"""
import argparse
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / "schema"
PLAN_FIXTURES = ROOT / "docs/plans/v0.1.9/fixtures"

HEADER = {"$schema": "https://json-schema.org/draft/2020-12/schema"}
WIRE = "pixelweave/direct-edit/0.1-draft.1"
REPORT = "pixelweave.direct-edit.report/0.1-draft.1"
ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$"
SHA_PATTERN = "^[0-9a-f]{64}$"


def uri(kind):
    return f"urn:pixelweave:direct-edit-{kind}:0.1-draft.1"


def const(v):
    return {"const": v}


def enum(*vals):
    return {"enum": list(vals)}


def integer(lo=0, hi=9007199254740991):
    return {"type": "integer", "minimum": lo, "maximum": hi}


def obj(required=None, **props):
    return {
        "type": "object",
        "additionalProperties": False,
        "properties": props,
        "required": required.split() if required is not None else list(props),
    }


def request_schema():
    id_def = {"type": "string", "pattern": ID_PATTERN}
    base_obj = obj(
        "project revision epoch",
        project={"$ref": "#/$defs/id"},
        revision={"$ref": "#/$defs/id"},
        epoch=integer(0, 9007199254740991),
    )
    prepare_obj = obj(
        "schema requestId base phase intent selection changes candidates output",
        schema=const(WIRE),
        requestId={"$ref": "#/$defs/id"},
        base=base_obj,
        phase=const("prepare"),
        intent={"type": "string", "minLength": 1, "maxLength": 512},
        selection=obj(
            "bounds mask protect",
            bounds={
                "type": "array",
                "minItems": 4,
                "maxItems": 4,
                "prefixItems": [
                    integer(0, 32767),
                    integer(0, 32767),
                    integer(1, 32767),
                    integer(1, 32767),
                ],
            },
            mask={"$ref": "#/$defs/id"},
            protect={"$ref": "#/$defs/id"},
        ),
        changes={
            "type": "array",
            "minItems": 1,
            "maxItems": 16,
            "items": obj(
                "kind guide",
                kind=enum("erase", "repair", "shape", "recolor", "warp", "synthesize", "integrate"),
                guide={"$ref": "#/$defs/id"},
                material={"$ref": "#/$defs/id"},
            ),
        },
        candidates=integer(1, 4),
        output=obj(
            "format precision privacy",
            format=enum("svg", "svgz", "png"),
            precision=enum("srgb8-exact", "srgb8-derived", "native", "vector"),
            privacy=enum("clean", "redacted"),
        ),
    )
    commit_obj = obj(
        "schema requestId base phase preparedRequestId candidate decisionRef",
        schema=const(WIRE),
        requestId={"$ref": "#/$defs/id"},
        base=base_obj,
        phase=const("commit"),
        preparedRequestId={"$ref": "#/$defs/id"},
        candidate={"$ref": "#/$defs/id"},
        decisionRef={"$ref": "#/$defs/id"},
    )
    return {
        **HEADER,
        "$id": uri("request"),
        "title": "Pixelweave 0.1.9 direct-edit request contract",
        "$defs": {"id": id_def, "prepare": prepare_obj, "commit": commit_obj},
        "oneOf": [{"$ref": "#/$defs/prepare"}, {"$ref": "#/$defs/commit"}],
    }


def report_schema():
    sha = {"type": "string", "pattern": SHA_PATTERN}
    id_def = {"type": "string", "pattern": ID_PATTERN}
    err_codes = enum(
        "INVALID_INPUT",
        "UNSUPPORTED_VECTOR",
        "DANGEROUS_INPUT",
        "AMBIGUOUS_TARGET",
        "STALE_PARENT",
        "RESOURCE_CHANGED",
        "ID_CONFLICT",
        "OUTSIDE_WRITE",
        "FORBIDDEN_SAMPLE",
        "ALPHA_LOCKED",
        "UNPROVEN_REMOVAL",
        "HISTORY_PRESENT",
        "OVERDRAW",
        "NEEDS_GUIDANCE",
        "DIAGNOSTIC_INCOMPLETE",
        "REVIEW_REQUIRED",
        "LOSSY_TARGET",
        "OUTPUT_LIMIT",
        "BUDGET_EXCEEDED",
        "APPROVAL_MISMATCH",
        "COMMIT_CONFLICT",
        "DELIVERY_FAILED",
        "PRIVACY_UNPROVEN",
        "NONCANONICAL_SVG",
        "NONCANONICAL_PNG",
        "PIXEL_MISMATCH",
        "VECTOR_MISMATCH",
        "RENDER_MISMATCH",
        "CORRUPT_STORE",
        "INVALID_ARCHIVE",
        "CANCELLED",
        "RUNTIME_ERROR",
    )
    diag_check = {
        "type": "object",
        "properties": {
            "name": enum("copy", "structure", "light", "detail", "contact", "occlusion", "material", "intent"),
            "status": enum("passed", "warning", "failed", "not_applicable", "incomplete"),
            "reason": {"type": "string"},
            "confidence": enum("low", "medium", "high"),
            "elapsedMs": {"type": "number"},
        },
        "required": ["name", "status", "reason"],
    }
    prepared = {
        "type": "object",
        "properties": {
            "schema": const(REPORT),
            "phase": const("prepare"),
            "status": const("prepared"),
            "publicReady": const(False),
            "requestId": id_def,
            "docClass": enum("A", "B"),
            "candidates": {"type": "array", "minItems": 1, "maxItems": 4},
        },
        "required": ["schema", "phase", "status", "publicReady", "requestId", "docClass", "candidates"],
    }
    committed = {
        "type": "object",
        "properties": {
            "schema": const(REPORT),
            "phase": const("commit"),
            "status": enum("published", "committed", "unchanged"),
            "publicReady": {"type": "boolean"},
            "delivery": {"type": "object", "properties": {"delivered": {"type": "boolean"}},
                         "required": ["delivered"]},
            "requestId": id_def,
            "project": id_def,
            "revision": id_def,
            "revisionHash": sha,
            "epoch": integer(0),
            "unchanged": {"type": "boolean"},
        },
        "required": ["schema", "phase", "status", "publicReady", "requestId", "project", "revision", "epoch", "delivery"],
        "oneOf": [
            {"properties": {"status": enum("published", "unchanged"), "publicReady": const(True),
                            "delivery": {"properties": {"delivered": const(True)}}}},
            {"properties": {"status": enum("committed", "unchanged"), "publicReady": const(False),
                            "delivery": {"properties": {"delivered": const(False)}}}},
        ],
    }
    error = {
        "type": "object",
        "properties": {
            "schema": const(REPORT),
            "status": enum("failed", "review", "cancelled", "committed_pending_delivery"),
            "publicReady": const(False),
            "exitCode": integer(1, 6),
            "reason": err_codes,
            "message": {"type": "string"},
        },
        "required": ["status", "publicReady", "exitCode", "reason", "message"],
    }
    return {
        **HEADER,
        "$id": uri("report"),
        "title": "Pixelweave 0.1.9 direct-edit report contract",
        "$defs": {
            "diagCheck": diag_check,
            "prepared": prepared,
            "committed": committed,
            "error": error,
        },
        "oneOf": [{"$ref": "#/$defs/prepared"}, {"$ref": "#/$defs/committed"}, {"$ref": "#/$defs/error"}],
    }


def rpc_schema():
    ident = {"oneOf": [const(None), integer(-9007199254740991), {"type": "string", "maxLength": 256}]}
    methods = enum("capabilities", "edit", "observe", "verify", "audit", "classify", "job.status", "job.cancel")
    write_methods = {"type": "array", "minItems": 1, "maxItems": 1, "items": const("edit")}
    caps = {
        "type": "object",
        "properties": {
            "name": const("pixelweave"),
            "version": {"type": "string"},
            "protocol": const(WIRE),
            "reportSchema": const(REPORT),
            "contractSha256": {"type": "string", "pattern": SHA_PATTERN},
            "writeMethods": write_methods,
            "methods": {"type": "array", "items": methods},
        },
        "required": ["name", "version", "protocol", "reportSchema", "contractSha256", "writeMethods", "methods"],
    }
    req = {
        "type": "object",
        "properties": {
            "jsonrpc": const("2.0"),
            "id": ident,
            "method": methods,
            "params": {"type": "object"},
        },
        "required": ["jsonrpc", "method"],
    }
    resp = {
        "oneOf": [
            obj("jsonrpc id result", jsonrpc=const("2.0"), id=ident, result={"type": "object"}),
            obj(
                "jsonrpc id error",
                jsonrpc=const("2.0"),
                id=ident,
                error=obj("code message", code=integer(-32768, -32000), message={"type": "string"}, data={"type": "object"}),
            ),
        ]
    }
    return {
        **HEADER,
        "$id": uri("rpc"),
        "title": "Pixelweave 0.1.9 direct-edit JSON-RPC 2.0 contract",
        "$defs": {"capabilities": caps, "request": req, "response": resp},
        "oneOf": [{"$ref": "#/$defs/request"}, {"$ref": "#/$defs/response"}],
    }


def validate_against_plan_fixtures(req_doc):
    try:
        from jsonschema import Draft202012Validator
    except ImportError:
        return
    Draft202012Validator.check_schema(req_doc)
    v = Draft202012Validator(req_doc)
    good = {}
    for phase in ("prepare", "commit"):
        for path in sorted(PLAN_FIXTURES.glob(f"*.{phase}.json")):
            sample = json.loads(path.read_text(encoding="utf-8"))
            v.validate(sample)
            good[path.stem] = sample
    assert len(good) == 5, f"expected 5 positive fixtures, got {len(good)}"
    bad = json.loads((PLAN_FIXTURES / "negative.json").read_text(encoding="utf-8"))
    assert len(bad) >= 10
    for mut in bad:
        sample = deepcopy(good[mut["file"]])
        parts = mut["path"].strip("/").split("/")
        node = sample
        for key in parts[:-1]:
            node = node[int(key)] if isinstance(node, list) else node[key]
        node[parts[-1]] = mut["value"]
        assert not v.is_valid(sample), f"negative mutation unexpectedly accepted: {mut}"


def emit(check):
    manifest = {
        "protocol": WIRE,
        "report": REPORT,
        "jsonrpc": "2.0",
        "mcpProtocol": "2025-11-25",
        "writeTools": ["edit"],
        "schemas": {},
    }

    def save_doc(name, doc):
        data = (json.dumps(doc, indent=2) + "\n").encode("utf-8")
        path = BASE / name
        if check:
            if not path.is_file() or path.read_bytes() != data:
                raise ValueError("regenerate " + name)
        else:
            path.write_bytes(data)
        return sha256(data).hexdigest()

    req_doc = request_schema()
    validate_against_plan_fixtures(req_doc)
    for kind, doc in {
        "request": req_doc,
        "report": report_schema(),
        "rpc": rpc_schema(),
    }.items():
        name = f"direct-edit-{kind}-0.1-draft.1.json"
        manifest["schemas"][name] = {"uri": doc["$id"], "sha256": save_doc(name, doc)}
    save_doc("manifest-direct-edit-0.1-draft.1.json", manifest)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    emit(parser.parse_args().check)
