"""Pack one or more local Pixelweave reports (v1 or 0.2-draft.2) as a self-contained offline proof."""
import argparse
import base64
from hashlib import sha256
from html import escape
import json
from pathlib import Path
import re
import struct

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
ABS_PATH_RE = re.compile(r"(?:^|[\s\"'=:(])(?:/(?:home|tmp|var|etc|Users|private|mnt|opt)/[^\s\"')>]+|[A-Za-z]:\\[^\s\"')>]+)")


def sanitize_value(value):
    """Strip host absolute paths from embedded metadata so private/temp paths never leak."""
    if isinstance(value, str):
        if ABS_PATH_RE.search(value):
            return Path(value).name if ("/" in value or "\\" in value) and " " not in value.strip() else ABS_PATH_RE.sub(" <redacted-path>", value)
        return value
    if isinstance(value, list):
        return [sanitize_value(item) for item in value]
    if isinstance(value, dict):
        return {k: sanitize_value(v) for k, v in value.items()}
    return value


def read_local_png(directory, filename, expected_sha=None, expected_bytes=None, expected_wh=None, max_bytes=None):
    path = directory / filename
    if path.parent != directory or path.is_symlink() or not path.is_file():
        raise ValueError(f"Preview must be a local regular file: {filename}")
    raw = path.read_bytes()
    if max_bytes is not None and len(raw) > max_bytes:
        return None
    digest = sha256(raw).hexdigest()
    if raw[:8] != PNG_MAGIC or len(raw) < 24:
        raise ValueError(f"Invalid PNG preview: {filename}")
    width, height = struct.unpack_from(">II", raw, 16)
    if expected_sha is not None and digest != expected_sha:
        raise ValueError(f"Preview SHA-256 mismatch: {filename}")
    if expected_bytes is not None and len(raw) != expected_bytes:
        raise ValueError(f"Preview size mismatch: {filename}")
    if expected_wh is not None and (width, height) != expected_wh:
        raise ValueError(f"Preview dimensions mismatch: {filename}")
    return dict(
        raw=raw,
        sha256=digest,
        bytes=len(raw),
        width=width,
        height=height,
    )


def embed_png(images, info):
    if info is None:
        return None
    digest = info["sha256"]
    if digest not in images:
        images[digest] = "data:image/png;base64," + base64.b64encode(info["raw"]).decode("ascii")
    return digest


def collect_v1(label, report, directory, images, max_bytes):
    report = sanitize_value(report)
    report["label"] = label
    report["kind"] = "v1"
    for frame in report["frames"]:
        for view in frame.get("views", {}).values():
            info = read_local_png(
                directory,
                view["file"],
                expected_sha=view["sha256"],
                expected_bytes=view["bytes"],
                expected_wh=(view["width"], view["height"]),
                max_bytes=max_bytes,
            )
            if info is None:
                raise ValueError(f"Preview exceeds budget ({max_bytes} bytes): {view['file']}")
            embed_png(images, info)
    if not any(f.get("views") for f in report["frames"]):
        raise ValueError("No previews available; include view in the request")
    return report


def collect_v2(label, report, directory, images, max_bytes):
    clean = sanitize_value(report)
    frames = []
    canvas_w = clean.get("width")
    canvas_h = clean.get("height")

    # 1. Compare / Apply candidate arrays
    if isinstance(clean.get("candidates"), list) and clean["candidates"]:
        for idx, cand in enumerate(clean["candidates"]):
            views = {}
            for key, view in (cand.get("views") or {}).items():
                info = read_local_png(
                    directory,
                    view["file"],
                    expected_sha=view.get("sha256"),
                    expected_bytes=view.get("bytes"),
                    expected_wh=(view["width"], view["height"]) if "width" in view and "height" in view else None,
                    max_bytes=max_bytes,
                )
                if info is not None:
                    embed_png(images, info)
                    views[key] = view
                    sr = view.get("sourceRect")
                    if sr and (canvas_w is None or sr[0] + sr[2] > canvas_w):
                        canvas_w = sr[0] + sr[2]
                    if sr and (canvas_h is None or sr[1] + sr[3] > canvas_h):
                        canvas_h = sr[1] + sr[3]

            # Embed diagnostic overview and source maps when present and within preview budget.
            diag = cand.get("diagnostics") or {}
            previews = diag.get("previews")
            if isinstance(previews, dict):
                for pkey, pmeta in previews.items():
                    if isinstance(pmeta, dict) and pmeta.get("file"):
                        info = read_local_png(
                            directory,
                            pmeta["file"],
                            expected_sha=pmeta.get("sha256"),
                            expected_bytes=pmeta.get("bytes"),
                            max_bytes=max_bytes,
                        )
                        if info is not None:
                            embed_png(images, info)
                            views[f"diag_{pkey}"] = dict(
                                file=pmeta["file"],
                                sha256=info["sha256"],
                                bytes=info["bytes"],
                                width=info["width"],
                                height=info["height"],
                                sourceRect=pmeta.get("sourceRect", [0, 0, info["width"], info["height"]]),
                            )
            elif isinstance(previews, list):
                for pmeta in previews:
                    if isinstance(pmeta, dict) and pmeta.get("file"):
                        pkey = pmeta.get("kind", "overview")
                        info = read_local_png(
                            directory,
                            pmeta["file"],
                            expected_sha=pmeta.get("sha256"),
                            expected_bytes=pmeta.get("bytes"),
                            max_bytes=max_bytes,
                        )
                        if info is not None:
                            embed_png(images, info)
                            views[f"diag_{pkey}"] = dict(
                                file=pmeta["file"],
                                sha256=info["sha256"],
                                bytes=info["bytes"],
                                width=info["width"],
                                height=info["height"],
                                sourceRect=pmeta.get("sourceRect", [0, 0, info["width"], info["height"]]),
                            )

            # Apply / 0.1.9 direct-edit reports write variant-N.png or candidate-a.png
            stem = None
            cand_file = cand.get("file")
            if not cand_file and isinstance(cand.get("candidate"), str):
                probe = cand["candidate"] + ".png"
                if (directory / probe).is_file():
                    cand_file = probe
            if isinstance(cand_file, str) and cand_file.endswith(".png"):
                stem = cand_file[:-4]
                if "candidate" not in views:
                    info = read_local_png(
                        directory,
                        cand_file,
                        expected_sha=cand.get("sha256"),
                        max_bytes=max_bytes,
                    )
                    if info is not None:
                        embed_png(images, info)
                        views["candidate"] = dict(
                            file=cand_file,
                            sha256=info["sha256"],
                            bytes=info["bytes"],
                            width=info["width"],
                            height=info["height"],
                            sourceRect=[0, 0, info["width"], info["height"]],
                        )
                        canvas_w = canvas_w or info["width"]
                        canvas_h = canvas_h or info["height"]
                ov_name = f"{stem}-diag-overview.png"
                if "diag_overview" not in views and (directory / ov_name).is_file():
                    info = read_local_png(directory, ov_name, max_bytes=max_bytes)
                    if info is not None:
                        embed_png(images, info)
                        w_ref = canvas_w or info["width"]
                        h_ref = canvas_h or info["height"]
                        views["diag_overview"] = dict(
                            file=ov_name,
                            sha256=info["sha256"],
                            bytes=info["bytes"],
                            width=info["width"],
                            height=info["height"],
                            sourceRect=[0, 0, w_ref, h_ref],
                        )
                for number, digest in enumerate(cand.get("sources", []), 1):
                    src_name = f"{stem}-sources-{number}.png"
                    info = read_local_png(directory, src_name, expected_sha=digest, max_bytes=max_bytes)
                    if info is not None:
                        embed_png(images, info)
                        views[f"sources_{number}"] = dict(
                            file=src_name,
                            sha256=info["sha256"],
                            bytes=info["bytes"],
                            width=info["width"],
                            height=info["height"],
                            sourceRect=[0, 0, info["width"], info["height"]],
                        )
                        canvas_w = canvas_w or info["width"]
                        canvas_h = canvas_h or info["height"]

            frames.append(dict(
                index=idx + 1,
                pts=idx,
                candidateId=cand.get("candidate", f"choice-{idx + 1}"),
                pixels=cand.get("pixels"),
                views=views,
                audit=cand.get("pixelAudit"),
                diagnostics=diag if diag else None,
                statistics=cand.get("statistics"),
                quality=cand.get("quality"),
                verification=cand.get("verification"),
            ))
    else:
        # Single-view report (observe, verify, or audit/export summary)
        views = {}
        for key, view in (clean.get("views") or {}).items():
            info = read_local_png(
                directory,
                view["file"],
                expected_sha=view.get("sha256"),
                expected_bytes=view.get("bytes"),
                max_bytes=max_bytes,
            )
            if info is not None:
                embed_png(images, info)
                views[key] = view
                sr = view.get("sourceRect")
                if sr:
                    canvas_w = max(canvas_w or 0, sr[0] + sr[2])
                    canvas_h = max(canvas_h or 0, sr[1] + sr[3])
        if not views:
            for png_file in sorted(directory.glob("*.png")):
                info = read_local_png(directory, png_file.name, max_bytes=max_bytes)
                if info is not None:
                    embed_png(images, info)
                    key = "diag_overview" if "overview" in png_file.name else "candidate"
                    views[key] = dict(
                        file=png_file.name,
                        sha256=info["sha256"],
                        bytes=info["bytes"],
                        width=info["width"],
                        height=info["height"],
                        sourceRect=[0, 0, info["width"], info["height"]],
                    )
                    canvas_w = canvas_w or info["width"]
                    canvas_h = canvas_h or info["height"]
        frames.append(dict(
            index=1,
            pts=0,
            candidateId=clean.get("candidate", clean.get("revision", "main")),
            pixels=clean.get("pixels"),
            views=views,
            audit=clean.get("pixelAudit"),
            diagnostics=clean.get("diagnostics"),
            deliveryAudit=clean.get("deliveryAudit"),
            privacyAudit=clean.get("privacyAudit"),
            quality=clean.get("quality"),
        ))

    if not any(f.get("views") for f in frames):
        raise ValueError("No previews fit within preview budget; increase --max-preview-bytes or include views")

    return dict(
        schema=clean["schema"],
        kind="v2",
        label=label,
        status=clean.get("status", "review"),
        publicReady=bool(clean.get("publicReady", False)),
        private=True,
        projectId=clean.get("projectId"),
        revision=clean.get("revision"),
        authorization=clean.get("authorization"),
        width=canvas_w or 0,
        height=canvas_h or 0,
        transfer=clean.get("transfer", "linear"),
        timeBase=[1, 1],
        requestSha256=clean.get("authorization") or clean.get("manifestSha256") or clean.get("revision") or "",
        deliveryAudit=clean.get("deliveryAudit"),
        privacyAudit=clean.get("privacyAudit"),
        frames=frames,
    )


def collect(label, directory, images, max_bytes=None):
    report = json.loads((directory / "report.json").read_text(encoding="utf-8"))
    schema = report.get("schema")
    if schema == "pixelweave.report/0.1":
        return collect_v1(label, report, directory, images, max_bytes)
    if schema in ("pixelweave.report/0.2-draft.2", "pixelweave.direct-edit.report/0.1-draft.1"):
        return collect_v2(label, report, directory, images, max_bytes)
    raise ValueError(f"Unsupported report format: {schema}")


def public_summary(reports):
    # A publication report may contain private diagnostics even on success.
    # Never traverse its previews, candidate records or arbitrary metadata.
    sections = []
    for label, folder in reports:
        report = json.loads((Path(folder) / "report.json").read_bytes())
        schema = report.get("schema")
        if schema == "pixelweave.direct-edit.report/0.1-draft.1":
            audit = report.get("audit", {})
            if (report.get("publicReady") is not True
                    or report.get("status") not in ("published", "unchanged")
                    or audit.get("status") != "passed"):
                raise ValueError("--public requires a successful direct-edit publication report")
            key = audit.get("sha256")
            if not isinstance(key, str) or not re.fullmatch("[0-9a-f]{64}", key):
                raise ValueError("Missing public SHA-256")
            sections.append(f"<section><h2>{escape(label)}</h2><p>已发布 · 直接编辑交付核验通过</p>"
                            f"<p>成品文件 SHA-256</p><code>{key}</code></section>")
            continue
        audit = report.get("deliveryAudit", {})
        if (schema != "pixelweave.report/0.2-draft.2" or report.get("private")
                or report.get("publicReady") is not True or report.get("status") != "published"
                or audit.get("status") != "passed"):
            raise ValueError("--public requires a successful public export report")
        package = "files" in audit
        key = report.get("manifestSha256") if package else audit.get("sha256")
        if not isinstance(key, str) or not re.fullmatch("[0-9a-f]{64}", key):
            raise ValueError("Missing public SHA-256")
        kind = "manifest.json" if package else "成品文件"
        sections.append(f"<section><h2>{escape(label)}</h2><p>已发布 · 交付核验通过</p>"
                        f"<p>{kind} SHA-256</p><code>{key}</code></section>")
    return ('<!doctype html><html lang="zh-CN"><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width,initial-scale=1">'
            '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">'
            '<title>Pixelweave 交付摘要</title><style>body{max-width:44rem;margin:8vh auto;'
            'padding:0 1rem;font:16px/1.6 system-ui;color:#163738}section{border-top:1px solid #abc;'
            'padding-bottom:2rem}code{overflow-wrap:anywhere}</style><h1>Pixelweave 交付摘要</h1>'
            + "".join(sections) + "</html>")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--report", action="append", nargs=2, metavar=("LABEL", "DIR"), required=True)
    parser.add_argument("--request", type=Path, default=None,
                        help="Optional pixelweave/0.2-draft.2 request JSON to preload in the offline guide editor")
    parser.add_argument("--max-preview-bytes", type=int, default=4 * 1024 * 1024,
                        help="Skip or reject individual preview images exceeding this byte budget")
    parser.add_argument("--public", action="store_true",
                        help="Export only the supplied labels, publication status and public SHA-256")
    args = parser.parse_args()
    if args.public:
        if args.request:
            parser.error("Cannot embed a private repair request in --public mode")
        html = public_summary(args.report)
        with args.output.open("x", encoding="utf-8") as file:
            file.write(html)
        return
    images = {}
    reports = [
        collect(label, Path(folder), images, max_bytes=args.max_preview_bytes)
        for label, folder in args.report
    ]
    loaded_request = None
    if args.request is not None:
        loaded_request = sanitize_value(json.loads(args.request.read_text(encoding="utf-8")))
    template = Path(__file__).with_name("proof.html").read_text(encoding="utf-8")
    payload = dict(images=images, reports=reports, request=loaded_request, publicOnly=args.public)
    data = json.dumps(payload, allow_nan=False).replace("<", "\\u003c")
    with args.output.open("x", encoding="utf-8") as file:
        file.write(template.replace("__PROOF__", data))


if __name__ == "__main__":
    main()
