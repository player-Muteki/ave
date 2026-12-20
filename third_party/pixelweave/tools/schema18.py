"""Emit the offline draft.2 registry. Keep the two older registries immutable."""
from pathlib import Path
from hashlib import sha256
import json
import argparse

BASE = Path(__file__).resolve().parents[1] / "schema"
HEADER = {"$schema": "https://json-schema.org/draft/2020-12/schema"}
WIRE = "pixelweave/0.2-draft.2"
REPORT = "pixelweave.report/0.2-draft.2"
STRING = {"type": "string"}
BOOL = {"type": "boolean"}
NUMBER = {"type": "number"}
MAP = {"type": "object"}
SHA = dict(STRING, pattern="^[a-f0-9]{64}$", maxLength=64)
NAME = dict(STRING, pattern="^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,179}$", maxLength=180)


def uri(kind):
    return "urn:pixelweave:" + kind + ":0.2-draft.2"


def ref(name, kind=None):
    return {"$ref": (uri(kind) if kind else "") + "#/$defs/" + name}


def const(value):
    return {"const": value}


def integer(low=0, high=9007199254740991):
    return {"type": "integer", "minimum": low, "maximum": high}


def enum(*items):
    return {"enum": list(items)}


def obj(required=None, **fields):
    return {"type": "object", "additionalProperties": False, "properties": fields,
            "required": required.split() if required is not None else list(fields)}


def arr(items, low=0, high=1000000, **more):
    return {"type": "array", "minItems": low, "maxItems": high, "items": items, **more}


def checks(*kinds):
    return arr(enum(*kinds), len(kinds), len(kinds), uniqueItems=True)


def schema(kind, defs, *options):
    return {**HEADER, "$id": uri(kind), "$defs": defs, "oneOf": [ref(x) for x in options]}


def request_defs():
    pos = integer(0, 32766)
    point = arr(dict(NUMBER, minimum=0, maximum=32767), 2, 2)
    rect = dict(arr(False, 4, 4), prefixItems=[pos, pos, integer(1, 32767), integer(1, 32767)])
    locate = obj("quad", quad=arr(arr(NUMBER, 2, 2), 4, 4), radius=integer(2, 64))
    view = obj("", crop=rect, grid=integer(0, 32767), zoom=integer(1, 64), maxSide=integer(16, 4096),
               sample=arr(pos, 2, 2), diffGain=dict(NUMBER, minimum=1, maximum=65535),
               byteBudget=integer(4096, 2097152), showGate=BOOL, locate=arr(locate, 1, 8))
    diagnostics = obj("", intent=const("repair"), checks=checks("copy", "structure", "light", "detail"),
                      maxFindings=integer(1, 32), budgetMs=integer(1, 60000),
                      previewBytes={"oneOf": [const(0), integer(4096, 2097152)]})
    common = dict(sensitiveMask=NAME, marginPx=integer(0, 32767), completeCoverage=const(True),
                  counterfactual=const(True))
    solid = obj(**common, method=const("solid"), color=arr(integer(0, 255), 3, 3))
    isolated = obj(**common, method=const("isolated-inpaint"))
    guide = obj("type points", type=enum("structure", "barrier"), points=arr(point, 2, 128),
                continuation=const("from-start"),curve=const("cubic"), anchors=arr(point, 2, 2), period=dict(NUMBER, minimum=1, maximum=32767))
    guide["allOf"] = [
        {"if": {"required": ["curve"]}, "then": {"properties": {"points": arr(point, 4, 4)}}},
        {"if": {"anyOf": [{"required": ["period"]}, {"required": ["anchors"]}, {"required": ["continuation"]}]}, "then": {"properties": {"type": const("structure")}}}]
    shadow = dict(type=const("shadow"), points=arr(point, 2, 128), litPoint=point, curve=const("cubic"))
    manual = dict(ratio=arr(dict(NUMBER, minimum=.01, maximum=1), 3, 3),
                  penumbraPx=dict(NUMBER, minimum=0, maximum=256))
    guide = {"oneOf": [guide, obj("type points mode litPoint", **shadow, mode=const("auto")),
                       obj("type points mode litPoint ratio penumbraPx", **shadow, mode=const("manual"), **manual)],
             "allOf": [guide["allOf"][0]]}
    operation = obj("op mask", op=const("inpaint"), mask=NAME, core=NAME, donorMask=NAME,
                    exclude=NAME, seed=integer(0, 4294967295), variants=integer(1, 4),
                    quality=enum("final", "preview"), guides=arr(ref("guide"), 0, 32),
                    illumination=enum("none", "local"), match=enum("none", "global", "spatial"),
                    blend=enum("feather", "multiband", "multiband-screened"))
    base = dict(schema=const(WIRE), project=NAME, revision=SHA)
    prefix = "schema project revision "
    gate = dict(mask=NAME, protect=NAME, lockAlpha=BOOL, region=rect, threads=integer(1, 32),
                diagnostics=ref("diagnostics"), excludeRects=arr(rect, 1, 64))
    apply = {"oneOf": [
        obj(prefix+"mask operations", **base, **gate, operations=arr(ref("operation"), 1, 32),
            removal=ref("isolated")),
        obj(prefix+"mask operations removal", **base, **gate, operations=arr(False, 0, 0),
            removal=ref("solid"))]}
    publish = dict(**base, approval=SHA, formats=arr(enum("png", "svg", "svgz"), 1, 3, uniqueItems=True),
                   precision=enum("native", "srgb8-exact", "srgb8-derived"), history=const("none"))
    audits = ("pixelAudit", "diagnostics", "deliveryAudit")
    deliver = {"oneOf": [obj(**publish, profile=const("flat-exact"), require=checks(*audits)),
                         obj(**publish, profile=const("redacted"), require=checks(*audits, "privacyAudit"),
                             removal={"oneOf": [ref("solid"), ref("isolated")]})]}
    return dict(view=view, solid=solid, isolated=isolated, guide=guide, operation=operation,
                diagnostics=diagnostics, apply=apply, observe=obj(**base, view=ref("view")),
                verify=obj(prefix+"candidate authorization", **base, candidate=SHA, authorization=SHA,
                           diagnostics=ref("diagnostics")),
                decision=obj(**base, candidate=SHA, verification=SHA, decision=const("accept"),
                             reason=dict(STRING, pattern=r"\S", maxLength=8192)),
                compare=obj(prefix+"candidates", **base, candidates=arr(SHA, 1, 4), view=ref("view")),
                delivery=deliver)


def project_schema():
    base = dict(schema=const("pixelweave.project/0.1"), sequence=integer(1), previous=SHA)
    parent = dict(**base, branch=NAME, parent=SHA)
    imported = obj(schema=base["schema"], action=const("import"), previous=const(""),
                   sequence=const(0), projectId=SHA, original=SHA, format=enum("png", "svg", "svgz"),
                   revision=SHA)
    body = {"oneOf": [imported, obj(**base, action=const("asset"), name=NAME, blob=SHA),
                      obj(**parent, action=const("accept"), revision=SHA),
                      obj(**parent, action=enum("undo", "redo")),
                      obj(**parent, action=enum("checkout", "branch"), name=NAME)]}
    rev = dict(projectId=SHA, schema=const("pixelweave.revision/1"), pixels=SHA, engine=STRING,
               width=integer(1, 32767), height=integer(1, 32767), transfer=enum("linear", "srgb"),
               depth=enum(8, 16))
    delta = dict(**rev, parent=SHA, patch=SHA, changed=integer(), runs=integer(), patchBytes=integer(),
                 evidence=SHA, approval=SHA, distance=integer(0, 19), deltaBytes=integer())
    return schema("project", dict(
        event=obj(body=body, sha256=SHA),
        initial=obj(**rev, parent=const(""), original=SHA, checkpoint=SHA, deltaBytes=const(0),
                    distance=const(0)),
        revision=obj(" ".join(delta), **delta, checkpoint=SHA),
        archive=obj(entries=integer(1), events=integer(1), projectId=SHA, revision=SHA)),
        "event", "initial", "revision", "archive")


def report_schema():
    common = dict(schema=const(REPORT), projectId=SHA, revision=SHA, publicReady=const(False),
                  private=const(True))
    need = " ".join(common) + " status"
    project = obj(need, **common, status=const("ok"), parent={"anyOf": [SHA, const("")]},
                  branch=NAME, branches=MAP, sourceFormat=enum("png", "svg", "svgz"), sourceSha256=SHA,
                  assets=MAP, transaction=integer(), revisionCount=integer(1), canUndo=BOOL, canRedo=BOOL,
                  pixels=SHA, width=integer(1), height=integer(1), transfer=enum("linear", "srgb"),
                  depth=enum(8, 16), approval=SHA, versions={"oneOf": [integer(), arr(MAP)]}, asset=NAME,
                  sha256=SHA, archiveSeal=SHA, bytes=integer(), profile=const("project"),
                  includesOriginal=const(True), objects=integer(), restored=enum("original", "samples"))
    project["properties"]["assets"] = {"oneOf": [integer(), MAP]}
    views = dict(views=MAP, sample=MAP, locations=arr(MAP))
    verify = dict(kind=const("verification"), candidate=SHA, parent=SHA, authorization=SHA,
                  verification=SHA, pixels=SHA, pixelAudit=MAP, diagnostics=MAP, sourceAudit=MAP,
                  quality=enum("preview", "final"), status=const("review"))
    variant = dict(**verify, projectId=SHA, file=NAME, sha256=SHA, sources=arr(SHA),
                   statistics=arr(MAP), variant=integer(0, 3))
    delivery = dict(schema=const(REPORT), profile=enum("flat-exact", "redacted"), projectId=SHA,
                    revision=SHA, approval=SHA, manifestSha256=SHA, deliveryAudit=MAP,
                    pixelAudit=MAP, diagnostics=MAP, privacyAudit=MAP)
    defs = dict(
        project=project,
        observe=obj(need+" views pixels", **common, **views, status=const("observed"), pixels=SHA),
        apply=obj(**common, requested=integer(1, 4), duplicates=integer(0, 3),
                  candidates=arr(obj(" ".join(variant), **variant, reason=STRING), 1, 4),
                  status=const("review"), authorization=SHA),
        compare=obj(**common, status=const("review"), candidates=arr(
            obj("candidate pixels views", candidate=SHA, pixels=SHA, **views), 1, 4)),
        verify=obj(" ".join([*common, *verify, "replay"]), **common, **verify,
                   replay=const("passed"), reason=STRING),
        export=obj(**delivery, status=const("published"), publicReady=const(True)),
        audit=obj(**delivery, status=const("verified"), publicReady=const(False)),
        error=obj("status exitCode publicReady message reason", status=enum("review", "cancelled", "failed"),
                  exitCode=integer(1, 6), publicReady=const(False), message=STRING, reason=STRING,
                  targetRect=arr(integer(), 4, 4)))
    return schema("report", defs, *defs)


def rpc_schema():
    ident = {"oneOf": [const(None), integer(-9007199254740991), dict(STRING, maxLength=256)]}
    shared = {"workspace": NAME, "async": BOOL,
              "idempotencyKey": dict(STRING, minLength=1, maxLength=128)}

    def params(required=None, **data):
        spec = obj(required if required is not None else " ".join(data), **data, **shared)
        spec["if"] = {"required": ["idempotencyKey"]}
        spec["then"] = {"required": ["async"], "properties": {"async": const(True)}}
        return spec

    methods = {"capabilities": obj(), "job.status": obj(jobId=SHA), "job.cancel": obj(jobId=SHA)}
    for op in ["observe", "apply", "verify", "compare", "export", "audit"]:
        extra = {"input": NAME} if op == "audit" else {}
        doc = "delivery" if op in ("export", "audit") else op
        methods[op] = {"oneOf": [params(request=ref(doc, "request"), output=NAME, **extra),
                                 params(requestFile=NAME, output=NAME, **extra)]}
    for method, spec in {
        "import": params(project=NAME, input=NAME, sha256=SHA),
        "asset": params(project=NAME, input=NAME, sha256=SHA, name=NAME),
        "show": params(project=NAME), "history": params(project=NAME),
        "accept": params(project=NAME, parent=SHA, candidate=SHA, decision=ref("decision", "request")),
        "undo": params(project=NAME, parent=SHA), "redo": params(project=NAME, parent=SHA),
        "branch": params(project=NAME, parent=SHA, name=NAME),
        "checkout": params(project=NAME, parent=SHA, name=NAME),
        "restore": params("project output", project=NAME, output=NAME, original=BOOL, revision=SHA),
        "pack": params("project output", project=NAME, output=NAME, revision=SHA),
        "unpack": params(project=NAME, input=NAME, archiveSeal=SHA),
    }.items():
        methods["project." + method] = spec
    req = {"oneOf": [obj("jsonrpc method" + ("" if key == "capabilities" else " params"),
                         jsonrpc=const("2.0"), method=const(key), params=spec, id=ident)
                     for key, spec in methods.items()]}
    job = obj("jobId requestSha256 method stage status completed total publicReady",
              jobId=SHA, requestSha256=SHA, method=enum(*methods), stage=STRING,
              status=enum("queued", "running", "committing", "cancelling", "cancelled",
                          "completed", "failed", "interrupted"), completed=integer(), total=integer(),
              publicReady=BOOL, cancelAccepted=BOOL, exitCode=integer(0, 6), reason=STRING,
              publication=enum("unknown", "none"), result={"$ref": uri("report")})
    caps = obj(protocol=const(WIRE), reportSchema=const(REPORT), contractSha256=SHA,
               methods=checks(*methods), name=const("pixelweave"), version=STRING, formats=arr(STRING),
               operations=arr(STRING), profiles=arr(STRING), precisions=arr(STRING), limits=MAP,
               cancellation=const("job.cancel"))
    response = {"oneOf": [
        obj(jsonrpc=const("2.0"), id=ident,
            result={"oneOf": [caps, ref("job"), {"$ref": uri("report")}]}),
        obj(jsonrpc=const("2.0"), id=ident,
            error=obj("code message", code=integer(-32768, -32000), message=STRING, data=MAP))]}
    return schema("rpc", dict(request=req, response=response, job=job,
                              requests=arr(ref("request"), 1, 32), responses=arr(ref("response"), 1, 32)),
                  "request", "response", "requests", "responses")


def emit(check):
    manifest = dict(protocol=WIRE, report=REPORT, jsonrpc="2.0", schemas={})

    def save(name, doc):
        data = (json.dumps(doc, indent=2) + "\n").encode()
        path = BASE / name
        if check:
            if not path.is_file() or path.read_bytes() != data:
                raise ValueError("regenerate " + name)
        else:
            path.write_bytes(data)
        return sha256(data).hexdigest()

    for base, doc in {
        "studio": schema("request", request_defs(), "observe", "apply", "verify", "compare",
                         "decision", "delivery"),
        "project": project_schema(), "report": report_schema(), "rpc": rpc_schema()
    }.items():
        name = base + "-v0.2-draft.2.json"
        manifest["schemas"][name] = dict(uri=doc["$id"], sha256=save(name, doc))
    save("manifest-v0.2-draft.2.json", manifest)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    emit(parser.parse_args().check)
