"""Emit and verify the offline Pixelweave 0.2.0 direct-edit schema registry.

Never modifies the frozen v1, 0.2-draft.1, 0.2-draft.2, or 0.1-draft.1 registries,
and never rewrites the 0.1.9 files produced by tools/schema19.py.
"""
import argparse
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / "schema"
PLAN_FIXTURES = ROOT / "docs/plans/v0.2.0/fixtures"

HEADER = {"$schema": "https://json-schema.org/draft/2020-12/schema"}
WIRE = "pixelweave/direct-edit/0.2"
REPORT = "pixelweave.direct-edit.report/0.2"
ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$"
SHA_PATTERN = "^[0-9a-f]{64}$"
UTF8_CAP = 9007199254740991

INLINE_KINDS = ("vector", "mesh_warp", "repair", "adjust")
LEGACY_KINDS = ("erase", "shape", "recolor", "warp", "synthesize", "integrate")

# negative-v0.2.json entries that only a running engine can decide; the schema
# registry cannot reject them statically (SVG body, geometry, host state).
RUNTIME_NEGATIVES = {
    "vector_with_script_tag": "unsafe tags live inside the svg string; parsed at runtime",
    "vector_with_embedded_image": "unsafe tags live inside the svg string; parsed at runtime",
    "vector_exceeding_node_limit": "node count needs an XML parse; schema only caps length",
    "mesh_warp_inverted_triangle": "signed triangle area needs the warp solver",
    "mesh_warp_sampling_redacted_sensitive_pixel": "sample kernel vs. sensitiveMask needs rasterizing",
    "authorize_a_draft_request": "DRAFT_CANNOT_AUTHORIZE is an authorize/commit state-machine check",
    "unregistered_change_submask": "the mask registry lives in the host, not in the request JSON",
}


def uri(kind):
    return f"urn:pixelweave:direct-edit-{kind}:0.2"


def ref(name):
    return {"$ref": "#/$defs/" + name}


def const(v):
    return {"const": v}


def enum(*vals):
    return {"enum": list(vals)}


def integer(lo=0, hi=UTF8_CAP):
    return {"type": "integer", "minimum": lo, "maximum": hi}


def number(lo, hi):
    return {"type": "number", "minimum": lo, "maximum": hi}


def array(items=None, lo=None, hi=None):
    doc = {"type": "array"}
    if items is not None:
        doc["items"] = items
    if lo is not None:
        doc["minItems"] = lo
    if hi is not None:
        doc["maxItems"] = hi
    return doc


def obj(required=None, **props):
    return {
        "type": "object",
        "additionalProperties": False,
        "properties": props,
        "required": required.split() if required is not None else list(props),
    }


def guide_vector():
    doc = obj(
        "",
        svg={"type": "string", "maxLength": 524288},
        elements=array({"type": "object"}, hi=2048),
        blendMode=enum("normal", "multiply", "soft-light", "preserve-luma"),
        opacity=number(0, 1),
        featherPx=number(0, 32),
        matchCamera={"type": "boolean"},
        lockAlpha={"type": "boolean"},
        seed=integer(0, 4294967295),
        mode=enum("replace", "append"),
        rect=ref("bounds"),
    )
    doc["anyOf"] = [{"required": ["svg"]}, {"required": ["elements"]}]
    return doc


def guide_mesh_warp():
    return obj(
        "",
        mode=enum("grid", "ribbon"),
        cols=integer(2, 64),
        rows=integer(2, 64),
        srcPoints=array(ref("point"), 4, 4096),
        dstPoints=array(ref("point"), 4, 4096),
        srcCenterline=array(ref("point"), 2, 256),
        dstCenterline=array(ref("point"), 2, 256),
        srcWidths=array({"type": "number"}, 2, 256),
        dstWidths=array({"type": "number"}, 2, 256),
        foreshortenShade=number(0, 1),
        featherPx=number(0, 64),
        matchLighting=enum("none", "local"),
        sampleSource=enum("original", "current"),
        lockAlpha={"type": "boolean"},
        seed=integer(0, 4294967295),
    )


def guide_repair():
    return obj(
        "",
        mask=ref("id"),
        exclude=ref("id"),
        excludeRects=array(ref("bounds")),
        removal={"type": "object"},
        sensitiveMask=ref("id"),
        marginPx=integer(0, 64),
        operations={"type": "array"},
        lockAlpha={"type": "boolean"},
        quality=enum("draft", "fast", "final"),
        illumination=enum("none", "local", "global"),
        match=enum("spatial", "color", "patch"),
        blend=enum("multiband-screened", "multiband", "poisson", "feather"),
        seed=integer(0, 4294967295),
        core=ref("id"),
        donorMask=ref("id"),
        guides={"type": "array"},
    )


def guide_adjust():
    return obj(
        "",
        exposureEv=number(-3, 3),
        temperature=number(-1, 1),
        tint=number(-1, 1),
        saturation=number(0, 2),
        contrast=number(0.2, 2.5),
        gamma=number(0.2, 4),
        featherPx=number(0, 64),
        lockAlpha={"type": "boolean"},
    )


def change_schema(kind, guide):
    return {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "id": ref("id"),
            "kind": kind,
            "mask": ref("id"),
            "guide": guide,
            "material": ref("id"),
        },
        "required": ["kind", "guide"],
    }


def request_schema():
    id_def = {"type": "string", "pattern": ID_PATTERN}
    bounds = {
        "type": "array",
        "minItems": 4,
        "maxItems": 4,
        "prefixItems": [
            integer(0, 32767),
            integer(0, 32767),
            integer(1, 32767),
            integer(1, 32767),
        ],
    }
    point = {
        "type": "array",
        "minItems": 2,
        "maxItems": 2,
        "prefixItems": [{"type": "number"}, {"type": "number"}],
    }
    # Only the four modelling primitives accept an inline guide object; the six
    # legacy kinds stay reference-only so an inline blob can never widen W.
    changes = [
        change_schema(enum(*LEGACY_KINDS), ref("id")),
        change_schema(const("vector"), {"oneOf": [ref("id"), ref("guide_vector")]}),
        change_schema(const("mesh_warp"), {"oneOf": [ref("id"), ref("guide_mesh_warp")]}),
        change_schema(const("repair"), {"oneOf": [ref("id"), ref("guide_repair")]}),
        change_schema(const("adjust"), {"oneOf": [ref("id"), ref("guide_adjust")]}),
    ]
    base_obj = obj(
        "project revision epoch",
        project=ref("id"),
        revision=ref("id"),
        epoch=integer(0, UTF8_CAP),
    )
    selection_obj = obj("bounds mask protect", bounds=ref("bounds"), mask=ref("id"), protect=ref("id"))
    output_obj = obj(
        "format precision privacy",
        format=enum("svg", "svgz", "png"),
        precision=enum("srgb8-exact", "srgb8-derived", "native", "vector"),
        privacy=enum("clean", "redacted"),
    )
    preview_obj = obj(
        "",
        includeStepPreviews={"type": "boolean"},
        roi=ref("bounds"),
        zoom=integer(1, 16),
        returnInlineImages={"type": "boolean"},
        maxImageBytes=integer(16384, 4194304),
    )

    def phase_obj(phase, required=(), **extra):
        return {
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "schema": const(WIRE),
                "phase": const(phase),
                "requestId": ref("id"),
                "base": ref("base"),
                "intent": {"type": "string", "minLength": 1, "maxLength": 512},
                "selection": ref("selection"),
                "changes": array({"oneOf": changes}, 1, 32),
                **extra,
                "output": ref("output"),
                "preview": ref("preview"),
            },
            "required": [
                "schema",
                "phase",
                "requestId",
                "base",
                "intent",
                "selection",
                "changes",
                *required,
                "output",
            ],
        }

    # draft seeds a preview only; prepare pins candidates; commit carries no
    # changes, no output and no preview - it may only re-state a pinned triple.
    commit_obj = obj(
        "schema phase requestId base preparedRequestId candidate decisionRef",
        schema=const(WIRE),
        phase=const("commit"),
        requestId=ref("id"),
        base=ref("base"),
        preparedRequestId=ref("id"),
        candidate=ref("id"),
        decisionRef=ref("id"),
    )
    return {
        **HEADER,
        "$id": uri("request"),
        "title": "Pixelweave 0.2.0 direct-edit request contract",
        "$defs": {
            "id": id_def,
            "bounds": bounds,
            "point": point,
            "base": base_obj,
            "selection": selection_obj,
            "output": output_obj,
            "preview": preview_obj,
            "guide_vector": guide_vector(),
            "guide_mesh_warp": guide_mesh_warp(),
            "guide_repair": guide_repair(),
            "guide_adjust": guide_adjust(),
            "change": {"oneOf": changes},
            "draft": phase_obj("draft", variant=integer(0, 3)),
            "prepare": phase_obj("prepare", ("candidates",), candidates=integer(1, 4)),
            "commit": commit_obj,
        },
        "oneOf": [ref("draft"), ref("prepare"), ref("commit")],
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
        "SVG_UNSAFE_NODE",
        "SVG_COMPLEXITY_LIMIT",
        "WARP_FOLD_INVERTED",
        "SUBMASK_NOT_REGISTERED",
        "DRAFT_CANNOT_AUTHORIZE",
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
    # draft reports stay open-ended on purpose: no additionalProperties:false,
    # so preview bookkeeping can grow without a contract bump.
    drafted = {
        "type": "object",
        "properties": {
            "schema": const(REPORT),
            "phase": const("draft"),
            "status": const("drafted"),
            "publicReady": const(False),
            "requestId": id_def,
            "docClass": enum("A", "B"),
            "previews": {"type": "array"},
            "stepPreviews": {"type": "array"},
        },
        "required": ["schema", "phase", "status", "publicReady", "requestId", "docClass"],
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
            "previews": {"type": "array"},
            "stepPreviews": {"type": "array"},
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
        "title": "Pixelweave 0.2.0 direct-edit report contract",
        "$defs": {
            "diagCheck": diag_check,
            "drafted": drafted,
            "prepared": prepared,
            "committed": committed,
            "error": error,
        },
        "oneOf": [ref("drafted"), ref("prepared"), ref("committed"), ref("error")],
    }


def rpc_schema():
    ident = {"oneOf": [const(None), integer(-UTF8_CAP), {"type": "string", "maxLength": 256}]}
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
        "title": "Pixelweave 0.2.0 direct-edit JSON-RPC 2.0 contract",
        "$defs": {"capabilities": caps, "request": req, "response": resp},
        "oneOf": [ref("request"), ref("response")],
    }


def fixture_requests():
    good = {}
    for path in sorted(PLAN_FIXTURES.glob("*.prepare.json")):
        good[path.name.split(".")[0]] = json.loads(path.read_text(encoding="utf-8"))
    assert len(good) == 2, f"expected 2 positive fixtures, got {len(good)}"
    return good


def extra_positive_requests(good):
    draft = deepcopy(good["hand-peace"])
    draft["phase"] = "draft"
    draft["variant"] = 1
    del draft["candidates"]
    commit = {
        "schema": WIRE,
        "phase": "commit",
        "requestId": "hand-peace-v2-commit-001",
        "base": {"project": "hand", "revision": "r01", "epoch": 5},
        "preparedRequestId": "hand-peace-v2-001",
        "candidate": "cand-1",
        "decisionRef": "decision-1",
    }
    return {"draft": draft, "commit": commit}


def negative_fixture_cases():
    doc = json.loads((PLAN_FIXTURES / "negative-v0.2.json").read_text(encoding="utf-8"))
    cases = doc["cases"]
    assert len(cases) == 8, f"expected 8 negative fixtures, got {len(cases)}"
    return cases


def vector_step(sample):
    return next(i for i, change in enumerate(sample["changes"]) if change["kind"] == "vector")


def schema_negative_requests(good):
    """Requests 0.2.0 must reject without running the engine."""
    assert len(RUNTIME_NEGATIVES) == 7
    schema_level = [case for case in negative_fixture_cases() if case["name"] not in RUNTIME_NEGATIVES]
    assert [case["name"] for case in schema_level] == ["agent_inline_deliver_path_attempt"], schema_level
    assert schema_level[0]["expectedError"] == "INVALID_INPUT"
    source = good["hand-peace"]
    unknown = deepcopy(source)
    unknown["unknownTopLevel"] = True
    too_many = deepcopy(source)
    too_many["changes"] = [deepcopy(source["changes"][0]) for _ in range(33)]
    huge_svg = deepcopy(source)
    huge_svg["changes"][vector_step(source)]["guide"]["svg"] = "<svg/>" + " " * 524288
    legacy_inline = deepcopy(source)
    legacy_inline["changes"].append(
        {"kind": "erase", "guide": {"svg": '<svg xmlns="http://www.w3.org/2000/svg"/>'}}
    )
    draft_candidates = deepcopy(source)
    draft_candidates["phase"] = "draft"
    huge_image = deepcopy(source)
    huge_image["preview"]["maxImageBytes"] = 4194305
    deliver = deepcopy(source)
    deliver["deliver"] = "hand-peace.svg"
    return [
        ("unknown_top_level_field", unknown),
        ("changes_length_33", too_many),
        ("vector_svg_over_512kib", huge_svg),
        ("legacy_erase_inline_guide", legacy_inline),
        ("draft_with_candidates", draft_candidates),
        ("preview_max_image_bytes_over_cap", huge_image),
        ("agent_inline_deliver_path_attempt", deliver),
    ]


def positive_reports():
    return {
        "drafted": {
            "schema": REPORT, "phase": "draft", "status": "drafted", "publicReady": False,
            "requestId": "hand-peace-v2-001", "docClass": "A",
            "previews": [{"path": "preview/roi.png"}], "stepPreviews": [{"index": 0}],
        },
        "prepared": {
            "schema": REPORT, "phase": "prepare", "status": "prepared", "publicReady": False,
            "requestId": "hand-peace-v2-001", "docClass": "A", "candidates": [{"id": "cand-1"}],
        },
        "committed": {
            "schema": REPORT, "phase": "commit", "status": "published", "publicReady": True,
            "delivery": {"delivered": True}, "requestId": "hand-peace-v2-commit-001",
            "project": "hand", "revision": "r02", "revisionHash": "0" * 64, "epoch": 6,
        },
        "error": {
            "schema": REPORT, "status": "failed", "publicReady": False, "exitCode": 3,
            "reason": "SVG_UNSAFE_NODE", "message": "script element rejected",
        },
    }


def positive_rpc():
    caps = {
        "name": "pixelweave",
        "version": "0.2.0",
        "protocol": WIRE,
        "reportSchema": REPORT,
        "contractSha256": "0" * 64,
        "writeMethods": ["edit"],
        "methods": ["capabilities", "edit", "observe", "verify", "audit", "classify", "job.status", "job.cancel"],
    }
    # capabilities travels as a result payload, exactly like in 1.9.
    return {
        "capabilities_result": {"jsonrpc": "2.0", "id": 1, "result": caps},
        "request": {"jsonrpc": "2.0", "id": 1, "method": "edit", "params": {}},
    }


def structural_problem(sample):
    """Hand-rolled stand-in for the request contract, used when jsonschema is absent."""
    if not isinstance(sample, dict):
        return "request is not an object"
    if sample.get("schema") != WIRE:
        return "schema is not " + WIRE
    phase = sample.get("phase")
    common = {"schema", "phase", "requestId", "base", "intent", "selection", "changes", "output", "preview"}
    if phase == "commit":
        allowed = {"schema", "phase", "requestId", "base", "preparedRequestId", "candidate", "decisionRef"}
    elif phase in ("draft", "prepare"):
        allowed = common | ({"variant"} if phase == "draft" else {"candidates"})
    else:
        return "unknown phase"
    missing = allowed - set(sample) if phase == "commit" else \
        {"schema", "phase", "requestId", "base", "intent", "selection", "changes", "output"} - set(sample)
    if missing:
        return "missing fields: " + " ".join(sorted(missing))
    extra = set(sample) - allowed
    if extra:
        return "unexpected fields: " + " ".join(sorted(extra))
    if phase == "prepare" and not 1 <= sample.get("candidates", 0) <= 4:
        return "candidates must be 1..4"
    if phase == "draft" and not 0 <= sample.get("variant", 0) <= 3:
        return "variant must be 0..3"
    preview = sample.get("preview", {})
    if phase != "commit":
        changes = sample.get("changes")
        if not isinstance(changes, list) or not 1 <= len(changes) <= 32:
            return "changes must hold 1..32 steps"
        for change in changes:
            problem = structural_change_problem(change)
            if problem:
                return problem
        if not isinstance(preview, dict):
            return "preview must be an object"
        if set(preview) - {"includeStepPreviews", "roi", "zoom", "returnInlineImages", "maxImageBytes"}:
            return "unexpected preview fields: " + " ".join(sorted(set(preview)))
        if not 16384 <= preview.get("maxImageBytes", 16384) <= 4194304:
            return "maxImageBytes must be 16384..4194304"
    return None


def structural_change_problem(change):
    if not isinstance(change, dict):
        return "change is not an object"
    extra = set(change) - {"id", "kind", "mask", "guide", "material"}
    if extra:
        return "unexpected change fields: " + " ".join(sorted(extra))
    kind = change.get("kind")
    if kind not in INLINE_KINDS + LEGACY_KINDS:
        return "unknown change kind"
    guide = change.get("guide")
    if isinstance(guide, str):
        return None
    if kind not in INLINE_KINDS:
        return "inline guide rejected for " + kind
    if not isinstance(guide, dict):
        return "guide must be an id or an inline object"
    if "svg" in guide:
        if not isinstance(guide["svg"], str) or len(guide["svg"]) > 524288:
            return "svg fragment over 512 KiB"
    if kind == "vector" and "svg" not in guide and "elements" not in guide:
        return "vector guide needs svg or elements"
    return None


def validate_contract(req_doc, docs):
    good = fixture_requests()
    positives = {**good, **extra_positive_requests(good)}
    negatives = schema_negative_requests(good)
    try:
        from jsonschema import Draft202012Validator
    except ImportError:
        print("jsonschema unavailable: falling back to hand-rolled structural checks")
        for name, sample in positives.items():
            problem = structural_problem(sample)
            assert problem is None, f"positive fixture rejected: {name}: {problem}"
        for label, sample in negatives:
            assert structural_problem(sample) is not None, f"negative unexpectedly accepted: {label}"
        return
    for doc in docs:
        Draft202012Validator.check_schema(doc)
    validator = Draft202012Validator(req_doc)
    for name, sample in positives.items():
        validator.validate(sample)
    for label, sample in negatives:
        assert not validator.is_valid(sample), f"negative mutation unexpectedly accepted: {label}"
    report_validator = Draft202012Validator(docs[1])
    for name, sample in positive_reports().items():
        report_validator.validate(sample)
    rpc_validator = Draft202012Validator(docs[2])
    for name, sample in positive_rpc().items():
        rpc_validator.validate(sample)


def verify_manifest(manifest):
    assert len(manifest["schemas"]) == 3, "manifest must pin exactly 3 schemas"
    for name, entry in manifest["schemas"].items():
        digest = sha256((BASE / name).read_bytes()).hexdigest()
        assert digest == entry["sha256"], "manifest sha256 mismatch for " + name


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
    doc_by_kind = {"request": req_doc, "report": report_schema(), "rpc": rpc_schema()}
    validate_contract(req_doc, tuple(doc_by_kind.values()))
    for kind, doc in doc_by_kind.items():
        name = f"direct-edit-{kind}-0.2.json"
        manifest["schemas"][name] = {"uri": doc["$id"], "sha256": save_doc(name, doc)}
    save_doc("manifest-direct-edit-0.2.json", manifest)
    verify_manifest(manifest)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    emit(parser.parse_args().check)
