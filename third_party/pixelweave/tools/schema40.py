"""Emit and verify the offline Pixelweave 0.4 direct-edit schema registry.

Freezes `pixelweave/direct-edit/0.4` (request, report, rpc, and manifest) without
touching the historical 0.2.0 schema files emitted by tools/schema20.py.
"""
import argparse
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / "schema"

HEADER = {"$schema": "https://json-schema.org/draft/2020-12/schema"}
WIRE = "pixelweave/direct-edit/0.4"
REPORT = "pixelweave.direct-edit.report/0.4"
ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$"
SHA_PATTERN = "^[0-9a-f]{64}$"
UTF8_CAP = 9007199254740991

INLINE_KINDS = (
    "pixel_patch",
    "vector",
    "diffusion_curves",
    "sculpt",
    "mesh_warp",
    "texture_transfer",
    "repair",
    "adjust",
)
LEGACY_KINDS = ("erase", "shape", "recolor", "warp", "synthesize", "integrate")
ALL_DIAG_CHECKS = (
    "copy",
    "structure",
    "light",
    "detail",
    "contact",
    "occlusion",
    "material",
    "intent",
    "vector_seam",
    "warp_distortion",
)


def uri(kind):
    return f"urn:pixelweave:direct-edit-{kind}:0.4"


def ref(name):
    return {"$ref": "#/$defs/" + name}


def const(v):
    return {"const": v}


def enum(*vals):
    return {"enum": list(vals)}


def integer(lo=0, hi=UTF8_CAP):
    return {"type": "integer", "minimum": lo, "maximum": hi}


def number(lo=None, hi=None):
    doc = {"type": "number"}
    if lo is not None:
        doc["minimum"] = lo
    if hi is not None:
        doc["maximum"] = hi
    return doc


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


def guide_pixel_patch():
    sparse_entry = obj(
        "x y",
        x=integer(0, 32767),
        y=integer(0, 32767),
        rgba=array(integer(0, 255), 4, 4),
        rgb=array(integer(0, 255), 3, 3),
        r=integer(0, 255),
        g=integer(0, 255),
        b=integer(0, 255),
        a=integer(0, 255),
    )
    doc = obj(
        "",
        pixels=array(sparse_entry, 1, 65536),
        rect=ref("bounds"),
        rgba8={"type": "string"},
        rgb8={"type": "string"},
        blend=enum("replace", "over"),
        opacity=number(0, 1),
        lockAlpha={"type": "boolean"},
    )
    doc["anyOf"] = [{"required": ["pixels"]}, {"required": ["rect"]}]
    return doc


def guide_vector():
    doc = obj(
        "",
        svg={"type": "string", "minLength": 1, "maxLength": 524288},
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


def guide_diffusion_curves():
    rgb = array(number(0, 255), 3, 3)
    curve = obj(
        "points",
        points=array(ref("point"), 2, 1024),
        color=rgb,
        leftColor=rgb,
        rightColor=rgb,
    )
    return obj(
        "curves",
        curves=array(curve, 1, 256),
        iterations=integer(1, 2000),
        blurSigma=number(0, 32),
        opacity=number(0, 1),
        lockAlpha={"type": "boolean"},
        boundaryMode=enum("canvas", "curves"),
    )


def guide_sculpt():
    rgb = array(number(0, 255), 3, 3)
    vec3 = array(number(), 3, 3)
    shape = obj(
        "points",
        type={"type": "string"},
        points=array(ref("point"), 1, 1024),
        radius=number(0.1, 2048),
        height=number(-256, 256),
    )
    return obj(
        "shapes",
        shapes=array(shape, 1, 128),
        albedo=rgb,
        lightDir=vec3,
        ambient=number(0, 2),
        wrapSss=number(0, 2),
        sssColor=rgb,
        specular=number(0, 4),
        shininess=number(1, 512),
        creviceAo=number(0, 2),
        opacity=number(0, 1),
        lockAlpha={"type": "boolean"},
    )


def guide_mesh_warp():
    pin = {
        "oneOf": [
            ref("point"),
            obj("", at=ref("point"), x=number(), y=number(), radius=number(0.001, 32767)),
        ]
    }
    handle = obj(
        "at",
        at=ref("point"),
        delta=ref("point"),
        radius=number(0.001, 32767),
        mode=enum("push", "expand"),
        strength=number(),
    )
    return obj(
        "mode",
        mode=enum("grid", "ribbon", "handles"),
        cols=integer(2, 64),
        rows=integer(2, 64),
        nu=integer(2, 64),
        nv=integer(2, 64),
        srcPoints=array(ref("point"), 4, 4096),
        dstPoints=array(ref("point"), 4, 4096),
        srcCenterline=array(ref("point"), 2, 256),
        dstCenterline=array(ref("point"), 2, 256),
        srcWidths=array(number(0), 2, 256),
        dstWidths=array(number(0), 2, 256),
        pins=array(pin, 0, 256),
        handles=array(handle, 1, 256),
        rect=ref("bounds"),
        foreshortenShade=number(0, 1),
        featherPx=number(0, 64),
        matchLighting=enum("none", "local"),
        sampleSource=enum("original", "current"),
        lockAlpha={"type": "boolean"},
        seed=integer(0, 4294967295),
    )


def guide_texture_transfer():
    return obj(
        "donorRect",
        donorRect=ref("bounds"),
        strength=number(0, 2),
        blurRadius=integer(1, 16),
        tileMode=enum("mirror", "repeat"),
        lockAlpha={"type": "boolean"},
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
        quality=enum("draft", "preview", "fast", "final"),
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
    changes = [
        change_schema(enum(*LEGACY_KINDS), ref("id")),
        change_schema(const("pixel_patch"), {"oneOf": [ref("id"), ref("guide_pixel_patch")]}),
        change_schema(const("vector"), {"oneOf": [ref("id"), ref("guide_vector")]}),
        change_schema(const("diffusion_curves"), {"oneOf": [ref("id"), ref("guide_diffusion_curves")]}),
        change_schema(const("sculpt"), {"oneOf": [ref("id"), ref("guide_sculpt")]}),
        change_schema(const("mesh_warp"), {"oneOf": [ref("id"), ref("guide_mesh_warp")]}),
        change_schema(const("texture_transfer"), {"oneOf": [ref("id"), ref("guide_texture_transfer")]}),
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
        "format",
        format=enum("svg", "svgz", "png"),
        precision=enum("srgb8-derived", "srgb8-exact", "native"),
        privacy=enum("clean", "redacted"),
        order=enum("color", "bands"),
    )
    preview_obj = obj(
        "",
        includeStepPreviews={"type": "boolean"},
        includeContext={"type": "boolean"},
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

    commit_obj = obj(
        "schema phase requestId base preparedRequestId candidate decisionRef",
        schema=const(WIRE),
        phase=const("commit"),
        requestId=ref("id"),
        base=ref("base"),
        preparedRequestId=ref("id"),
        candidate=ref("id"),
        decisionRef=ref("id"),
        deliverDir={"type": "string", "minLength": 1, "maxLength": 180},
        compress={"type": "boolean"},
    )
    return {
        **HEADER,
        "$id": uri("request"),
        "title": "Pixelweave 0.4 direct-edit request contract",
        "$defs": {
            "id": id_def,
            "bounds": bounds,
            "point": point,
            "base": base_obj,
            "selection": selection_obj,
            "output": output_obj,
            "preview": preview_obj,
            "guide_pixel_patch": guide_pixel_patch(),
            "guide_vector": guide_vector(),
            "guide_diffusion_curves": guide_diffusion_curves(),
            "guide_sculpt": guide_sculpt(),
            "guide_mesh_warp": guide_mesh_warp(),
            "guide_texture_transfer": guide_texture_transfer(),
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
        "INVALID_SVG",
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
            "name": enum(*ALL_DIAG_CHECKS),
            "status": enum("passed", "warning", "failed", "not_applicable", "incomplete"),
            "reason": {"type": "string"},
            "confidence": enum("low", "medium", "high"),
            "elapsedMs": {"type": "number"},
        },
        "required": ["name", "status", "reason"],
    }
    drafted = {
        "type": "object",
        "properties": {
            "schema": const(REPORT),
            "phase": const("draft"),
            "status": const("drafted"),
            "publicReady": const(False),
            "requestId": id_def,
            "docClass": const("A"),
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
            "docClass": const("A"),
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
            "delivery": {
                "type": "object",
                "properties": {"delivered": {"type": "boolean"}},
                "required": ["delivered"],
            },
            "bundle": {"type": "object"},
            "requestId": id_def,
            "project": id_def,
            "revision": id_def,
            "revisionHash": sha,
            "epoch": integer(0),
            "unchanged": {"type": "boolean"},
        },
        "required": [
            "schema",
            "phase",
            "status",
            "publicReady",
            "requestId",
            "project",
            "revision",
            "epoch",
            "delivery",
        ],
    }
    helper_ok = {
        "type": "object",
        "properties": {
            "schema": const(REPORT),
            "status": enum("ok", "passed", "rendered", "published", "verified"),
            "publicReady": {"type": "boolean"},
            "pixels": sha,
            "pixelValues": {"type": "object"},
        },
        "required": ["schema", "status", "publicReady"],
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
        "required": ["schema", "status", "publicReady", "exitCode", "reason", "message"],
    }
    return {
        **HEADER,
        "$id": uri("report"),
        "title": "Pixelweave 0.4 direct-edit report contract",
        "$defs": {
            "diagCheck": diag_check,
            "drafted": drafted,
            "prepared": prepared,
            "committed": committed,
            "helperOk": helper_ok,
            "error": error,
        },
        "anyOf": [ref("drafted"), ref("prepared"), ref("committed"), ref("helperOk"), ref("error")],
    }


def rpc_schema():
    ident = {"oneOf": [const(None), integer(-UTF8_CAP), {"type": "string", "maxLength": 256}]}
    methods = enum("capabilities", "convert", "observe", "edit", "verify", "render", "audit")
    write_methods = {"type": "array", "minItems": 1, "maxItems": 1, "items": const("edit")}
    caps = {
        "type": "object",
        "properties": {
            "name": const("pixelweave"),
            "version": {"type": "string"},
            "protocol4": const(WIRE),
            "reportSchema4": const(REPORT),
            "contract4Sha256": {"type": "string", "pattern": SHA_PATTERN},
            "writeMethods": write_methods,
            "readMethods": {"type": "array", "items": enum("capabilities", "observe", "verify", "audit")},
            "fileHelperMethods": {"type": "array", "items": enum("convert", "render")},
            "methods": {"type": "array", "items": methods},
            "inputFormats": {"type": "array", "items": enum("png", "jpeg", "svg", "svgz")},
            "formats": {"type": "array", "items": enum("svg", "svgz", "png")},
            "orders": {"type": "array", "items": enum("color", "bands")},
            "precisions": {"type": "array", "items": enum("srgb8-exact", "srgb8-derived", "native")},
        },
        "required": [
            "name",
            "version",
            "protocol4",
            "reportSchema4",
            "contract4Sha256",
            "writeMethods",
            "methods",
        ],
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
                error=obj(
                    "code message",
                    code=integer(-32768, -32000),
                    message={"type": "string"},
                    data={"type": "object"},
                ),
            ),
        ]
    }
    return {
        **HEADER,
        "$id": uri("rpc"),
        "title": "Pixelweave 0.4 direct-edit JSON-RPC 2.0 contract",
        "$defs": {"capabilities": caps, "request": req, "response": resp},
        "oneOf": [ref("request"), ref("response")],
    }


def sample_positive_requests():
    base = {"project": "demo", "revision": "r01", "epoch": 2}
    sel = {"bounds": [16, 16, 64, 64], "mask": "m1", "protect": "none"}
    changes = [
        {
            "id": "warp1",
            "kind": "mesh_warp",
            "guide": {
                "mode": "handles",
                "cols": 12,
                "rows": 12,
                "pins": [{"at": [20, 20], "radius": 8}],
                "handles": [
                    {"at": [48, 48], "delta": [4, -2], "radius": 16, "mode": "push", "strength": 1.0},
                    {"at": [52, 52], "radius": 12, "mode": "expand", "strength": 0.2},
                ],
                "featherPx": 2.0,
            },
        },
        {
            "kind": "diffusion_curves",
            "guide": {
                "curves": [{"points": [[24, 30], [60, 30]], "leftColor": [240, 80, 60], "rightColor": [30, 110, 210]}],
                "opacity": 0.7,
                "lockAlpha": False,
            },
        },
        {
            "kind": "sculpt",
            "guide": {
                "shapes": [{"type": "capsule", "points": [[30, 44], [58, 44]], "radius": 6, "height": 2.0}],
                "lightDir": [0.3, -0.5, 0.8],
                "lockAlpha": False,
            },
        },
        {
            "kind": "texture_transfer",
            "guide": {"donorRect": [0, 0, 32, 32], "strength": 0.5, "blurRadius": 3, "tileMode": "mirror"},
        },
        {
            "kind": "pixel_patch",
            "guide": {"pixels": [{"x": 40, "y": 40, "rgba": [255, 0, 0, 255]}], "blend": "over", "lockAlpha": False},
        },
    ]
    draft = {
        "schema": WIRE,
        "phase": "draft",
        "requestId": "v4-draft-1",
        "base": base,
        "intent": "Exercise 0.4 primitives with context preview",
        "selection": sel,
        "changes": changes,
        "output": {"format": "svg", "order": "bands"},
        "preview": {"includeContext": True, "roi": [16, 16, 64, 64], "zoom": 4, "returnInlineImages": True},
    }
    prepare = {
        "schema": WIRE,
        "phase": "prepare",
        "requestId": "v4-prep-1",
        "base": base,
        "intent": "Prepare 0.4 banded lossless SVG candidate",
        "selection": sel,
        "changes": changes,
        "candidates": 1,
        "output": {"format": "svgz", "precision": "srgb8-exact", "privacy": "clean", "order": "bands"},
    }
    commit = {
        "schema": WIRE,
        "phase": "commit",
        "requestId": "v4-commit-1",
        "base": base,
        "preparedRequestId": "v4-prep-1",
        "candidate": "candidate-a",
        "decisionRef": "dec-v4-1",
        "deliverDir": "bundle_out",
        "compress": True,
    }
    return {"draft": draft, "prepare": prepare, "commit": commit}


def sample_negative_requests(positives):
    bad_prec = deepcopy(positives["prepare"])
    bad_prec["output"]["precision"] = "vector"
    bad_order = deepcopy(positives["prepare"])
    bad_order["output"]["order"] = "hilbert"
    bad_commit_extra = deepcopy(positives["commit"])
    bad_commit_extra["changes"] = []
    bad_draft_cands = deepcopy(positives["draft"])
    bad_draft_cands["candidates"] = 2
    bad_legacy_inline = deepcopy(positives["draft"])
    bad_legacy_inline["changes"] = [{"kind": "erase", "guide": {"color": [0, 0, 0]}}]
    bad_handles_empty = deepcopy(positives["draft"])
    bad_handles_empty["changes"] = [{"kind": "mesh_warp", "guide": {"mode": "handles", "handles": []}}]
    return [
        ("retired_vector_precision", bad_prec),
        ("unknown_output_order", bad_order),
        ("commit_with_changes", bad_commit_extra),
        ("draft_with_candidates", bad_draft_cands),
        ("legacy_erase_inline", bad_legacy_inline),
        ("mesh_warp_empty_handles", bad_handles_empty),
    ]


def positive_reports():
    return {
        "drafted": {
            "schema": REPORT,
            "phase": "draft",
            "status": "drafted",
            "publicReady": False,
            "requestId": "v4-draft-1",
            "docClass": "A",
            "previews": [{"name": "compare-roi"}, {"name": "context-1x"}],
        },
        "prepared": {
            "schema": REPORT,
            "phase": "prepare",
            "status": "prepared",
            "publicReady": False,
            "requestId": "v4-prep-1",
            "docClass": "A",
            "candidates": [{"candidate": "candidate-a"}],
        },
        "committed": {
            "schema": REPORT,
            "phase": "commit",
            "status": "published",
            "publicReady": True,
            "delivery": {"delivered": True},
            "bundle": {"compressed": True},
            "requestId": "v4-commit-1",
            "project": "demo",
            "revision": "r02",
            "revisionHash": "0" * 64,
            "epoch": 3,
        },
        "error": {
            "schema": REPORT,
            "status": "failed",
            "publicReady": False,
            "exitCode": 2,
            "reason": "INVALID_INPUT",
            "message": "bad field",
        },
    }


def positive_rpc():
    caps = {
        "name": "pixelweave",
        "version": "0.4.1",
        "protocol4": WIRE,
        "reportSchema4": REPORT,
        "contract4Sha256": "0" * 64,
        "writeMethods": ["edit"],
        "readMethods": ["capabilities", "observe", "verify", "audit"],
        "fileHelperMethods": ["convert", "render"],
        "methods": ["capabilities", "convert", "observe", "edit", "verify", "render", "audit"],
        "inputFormats": ["png", "jpeg", "svg", "svgz"],
        "formats": ["svg", "svgz", "png"],
        "orders": ["color", "bands"],
        "precisions": ["srgb8-exact", "srgb8-derived", "native"],
    }
    return {
        "capabilities_result": {"jsonrpc": "2.0", "id": 1, "result": caps},
        "request": {"jsonrpc": "2.0", "id": 2, "method": "audit", "params": {"file": "a.svg", "reference": "a.png"}},
    }


def structural_problem(sample):
    if not isinstance(sample, dict) or sample.get("schema") != WIRE:
        return "invalid schema"
    phase = sample.get("phase")
    if phase == "commit":
        req_f = {"schema", "phase", "requestId", "base", "preparedRequestId", "candidate", "decisionRef"}
        opt_f = {"deliverDir", "compress"}
        if req_f - set(sample):
            return "missing commit fields"
        if set(sample) - (req_f | opt_f):
            return "extra commit fields"
        return None
    if phase not in ("draft", "prepare"):
        return "invalid phase"
    common = {"schema", "phase", "requestId", "base", "intent", "selection", "changes", "output", "preview"}
    allowed = common | ({"variant"} if phase == "draft" else {"candidates"})
    if (common - {"preview"}) - set(sample):
        return "missing fields"
    if set(sample) - allowed:
        return "extra fields"
    out = sample.get("output", {})
    if out.get("precision") not in (None, "srgb8-derived", "srgb8-exact", "native"):
        return "invalid output.precision"
    if out.get("order") not in (None, "color", "bands"):
        return "invalid output.order"
    for ch in sample.get("changes", []):
        kind = ch.get("kind")
        g = ch.get("guide")
        if isinstance(g, dict) and kind not in INLINE_KINDS:
            return "legacy inline rejected"
        if kind == "mesh_warp" and isinstance(g, dict) and g.get("mode") == "handles":
            if not g.get("handles"):
                return "handles must be non-empty"
    return None


def validate_contract(req_doc, docs):
    positives = sample_positive_requests()
    negatives = sample_negative_requests(positives)
    try:
        from jsonschema import Draft202012Validator
    except ImportError:
        for name, sample in positives.items():
            prob = structural_problem(sample)
            assert prob is None, f"positive rejected: {name}: {prob}"
        for label, sample in negatives:
            assert structural_problem(sample) is not None, f"negative accepted: {label}"
        return
    for doc in docs:
        Draft202012Validator.check_schema(doc)
    req_v = Draft202012Validator(req_doc)
    for name, sample in positives.items():
        req_v.validate(sample)
    for label, sample in negatives:
        assert not req_v.is_valid(sample), f"negative accepted: {label}"
    rep_v = Draft202012Validator(docs[1])
    for name, sample in positive_reports().items():
        rep_v.validate(sample)
    rpc_v = Draft202012Validator(docs[2])
    for name, sample in positive_rpc().items():
        rpc_v.validate(sample)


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
        "fileHelperTools": ["convert", "render"],
        "readOnlyTools": ["observe", "verify", "audit"],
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
        name = f"direct-edit-{kind}-0.4.json"
        manifest["schemas"][name] = {"uri": doc["$id"], "sha256": save_doc(name, doc)}
    save_doc("manifest-direct-edit-0.4.json", manifest)
    verify_manifest(manifest)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    emit(parser.parse_args().check)
