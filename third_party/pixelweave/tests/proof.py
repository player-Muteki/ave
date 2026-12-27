"""Verify offline proof packaging (v1 + 0.2-draft.2), path sanitization, CSP, and <=0.25 px coordinate round-trip."""
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys

from studio import EXE, png
from workdir import workspace

ROOT = Path(__file__).resolve().parent.parent
PROOF_PY = ROOT / "tools" / "proof.py"
PROOF_HTML = ROOT / "tools" / "proof.html"


def run_pw(*args):
    proc = subprocess.run([EXE, *args], text=True, capture_output=True, timeout=60)
    assert proc.returncode == 0, (args, proc.stdout, proc.stderr)
    return json.loads(proc.stdout)


def extract_js_helpers():
    html = PROOF_HTML.read_text(encoding="utf-8")
    m = re.search(
        r"(function clientToCanvas[\s\S]*?function buildRequestExport[\s\S]*?\n\})",
        html,
    )
    assert m, "Could not locate JS coordinate/export helpers in tools/proof.html"
    return m.group(1)


def test_js_roundtrip_and_export(sample_request):
    node = shutil.which("node")
    if not node:
        return
    helpers = extract_js_helpers()
    script = helpers + r"""
const sampleReq = JSON.parse(process.argv[1]);
const sourceRects = [
  [0, 0, 1254, 1254],
  [226, 190, 192, 338],
  [838, 178, 224, 344],
];
const scales = [
  {zoom: 1, dpr: 1},
  {zoom: 4, dpr: 1},
  {zoom: 1, dpr: 2},
  {zoom: 4, dpr: 2},
];
let maxErr = 0;
for (const sr of sourceRects) {
  for (const {zoom, dpr} of scales) {
    // Simulate CSS bounding rect (in CSS pixels, including fractional DPR alignment).
    const rect = {left: 17.5, top: 23.25, width: sr[2] * zoom, height: sr[3] * zoom};
    for (let k = 0; k < 40; ++k) {
      const cx0 = sr[0] + ((k * 37 + 13) % (sr[2] * 4)) / 4.0;
      const cy0 = sr[1] + ((k * 53 + 7) % (sr[3] * 4)) / 4.0;
      const [px, py] = canvasToClient(cx0, cy0, rect, sr);
      // Verify pure CSS->canvas round-trip (subpixel PointerEvent coordinates).
      const [cx1, cy1] = clientToCanvas(px, py, rect, sr);
      const err = Math.hypot(cx1 - cx0, cy1 - cy0);
      if (err > maxErr) maxErr = err;
      if (err > 0.25) {
        throw new Error(`Round-trip error ${err} > 0.25 px for zoom=${zoom} dpr=${dpr}`);
      }
      // At 4x (or DPR 2 at >=2x), even device-pixel snapping stays <= 0.25 px.
      if (zoom * dpr >= 4) {
        const qx = Math.round(px * dpr) / dpr;
        const qy = Math.round(py * dpr) / dpr;
        const [cx2, cy2] = clientToCanvas(qx, qy, rect, sr);
        const qerr = Math.hypot(cx2 - cx0, cy2 - cy0);
        if (qerr > 0.25) {
          throw new Error(`Snapped error ${qerr} > 0.25 px for zoom=${zoom} dpr=${dpr}`);
        }
      }
    }
  }
}
const edits = {
  ops: {
    0: {
      guides: [
        {type: "barrier", points: [[32, 0], [32, 48]]},
        {type: "structure", continuation: "from-start", period: 8, points: [[8.5, 20.25], [30.75, 20.25]]},
      ],
    },
  },
  excludeBoxes: [exclusionRect(9.75, 5.25, 7.25, 1)],
};
const exported = buildRequestExport(sampleReq, edits);
edits.ops[0].guides.push({type:"shadow",mode:"auto",points:[[10,15],[50,16]]});
let rejected=false;
try{buildRequestExport(sampleReq, edits);}catch{rejected=true;}
if(!rejected)throw new Error("Missing illuminated point was accepted");
console.log(JSON.stringify({maxErr, exported}));
"""
    proc = subprocess.run([node, "-e", script, json.dumps(sample_request)], text=True, capture_output=True, timeout=20)
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    out = json.loads(proc.stdout)
    assert out["maxErr"] <= 0.25, out
    assert out["exported"]["excludeRects"] == [[7, 1, 3, 5]]
    Path("revised.json").write_text(json.dumps(out["exported"]))
    run_pw("apply", "--protocol", "0.2-draft.2", "revised.json", "revised")

    # Validate exported request against schema/studio-v0.2-draft.2.json when jsonschema is installed.
    try:
        import jsonschema
    except ImportError:
        return
    schema = json.loads((ROOT / "schema" / "studio-v0.2-draft.2.json").read_text(encoding="utf-8"))
    jsonschema.validate(out["exported"], schema)


def test_proof_packaging():
    w, h = 64, 48

    def inside(x, y):
        return 20 <= x < 44 and 14 <= y < 34

    def photo(x, y):
        if inside(x, y):
            return (240, 20, 20, 255)
        if x < 32:
            return (30 + (x * 13 + y * 7) % 25, 95 + (y % 4) * 7, 130, 255)
        return (120 + (x * 9 + y * 19) % 25, 55, 65, 255)

    png("photo.png", w, h, photo, depth=8)
    png("permit.png", w, h, lambda x, y: (255 * inside(x, y),), depth=8, gray=True)
    png("donor.png", w, h, lambda x, y: (255 * (4 <= x < 60 and 4 <= y < 44),), depth=8, gray=True)

    # 1. Generate real v1 observe report
    v1_req = {
        "schema": "pixelweave/0.1",
        "frames": [{"source": "photo.png"}],
        "view": {"crop": [0, 0, w, h], "grid": 16},
    }
    Path("v1_req.json").write_text(json.dumps(v1_req))
    run_pw("observe", "v1_req.json", "v1_out")

    # 2. Generate real 0.2-draft.2 apply + compare reports
    proj = run_pw("project", "import", "photo.png", "--project", "demo")
    run_pw("project", "asset", "permit.png", "--project", "demo", "--name", "permit")
    run_pw("project", "asset", "donor.png", "--project", "demo", "--name", "donor")

    v2_req = {
        "schema": "pixelweave/0.2-draft.2",
        "project": "demo",
        "revision": proj["revision"],
        "mask": "permit",
        "operations": [{
            "op": "inpaint",
            "mask": "permit",
            "donorMask": "donor",
            "guides": [{"type": "barrier", "points": [[32, 0], [32, 48]]}],
            "variants": 2,
            "seed": 7,
            "quality": "final",
        }],
        "lockAlpha": True,
        "threads": 1,
    }
    v2_req["operations"].append(dict(v2_req["operations"][0], seed=8))
    Path("v2_req.json").write_text(json.dumps(v2_req))
    apply_res = run_pw("apply", "--protocol", "0.2-draft.2", "v2_req.json", "v2_apply")
    cands = [c["candidate"] for c in apply_res["candidates"]]
    assert len(cands) >= 1

    cmp_req = {
        "schema": "pixelweave/0.2-draft.2",
        "project": "demo",
        "revision": proj["revision"],
        "candidates": cands,
        "view": {"crop": [8, 6, 48, 36], "zoom": 2},
    }
    Path("cmp_req.json").write_text(json.dumps(cmp_req))
    run_pw("compare", "--protocol", "0.2-draft.2", "cmp_req.json", "v2_cmp")

    # Inject a simulated temp absolute path into a copy of v2_cmp report to verify path scrubbing.
    scrub_dir = Path("v2_cmp_scrub")
    shutil.copytree("v2_cmp", scrub_dir)
    rep = json.loads((scrub_dir / "report.json").read_text(encoding="utf-8"))
    rep["debugNote"] = "/tmp/secret-staging/dir/file.png"
    (scrub_dir / "report.json").write_text(json.dumps(rep), encoding="utf-8")

    # Pack v1 + v2 apply + v2 compare + request into one offline HTML proof
    proc = subprocess.run(
        [
            sys.executable, str(PROOF_PY), "offline_proof.html",
            "--report", "v1观察", "v1_out",
            "--report", "v2候选生成", "v2_apply",
            "--report", "v2并排对照", "v2_cmp_scrub",
            "--request", "v2_req.json",
        ],
        text=True, capture_output=True, timeout=30,
    )
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    html = Path("offline_proof.html").read_text(encoding="utf-8")
    assert "default-src 'none'; img-src data:" in html
    urls = set(re.findall(r"https?://[^\s'\"<>]+", html))
    assert urls <= {"http://www.w3.org/2000/svg"}, f"Unexpected external URLs: {urls}"
    assert "/tmp/secret-staging" not in html
    assert str(Path.cwd()) not in html
    assert "data:image/png;base64," in html
    assert "pixelweave.report/0.2-draft.2" in html
    assert "pixelweave.report/0.1" in html
    assert '"sources_1":' in html and '"sources_2":' in html
    source = Path("v2_apply/variant-1-sources-2.png")
    source.write_bytes(source.read_bytes() + b"changed")
    refused = subprocess.run([sys.executable, PROOF_PY, "broken.html", "--report", "bad", "v2_apply"],
                             capture_output=True, timeout=15)
    assert refused.returncode and b"SHA-256 mismatch" in refused.stderr and not Path("broken.html").exists()

    # --public mode MUST refuse private engineering reports and private requests
    bad_pub = subprocess.run(
        [sys.executable, str(PROOF_PY), "pub_fail.html", "--report", "priv", "v2_apply", "--public"],
        text=True, capture_output=True, timeout=15,
    )
    assert bad_pub.returncode != 0 and not Path("pub_fail.html").exists()

    # Even a successful export carries private identifiers and source findings.
    published = run_pw("export", "photo.png", "--output", "final.svg")
    published.update(revision="private-id", authorization="private-auth",
                     diagnostics={"findings": [{"message": "private-finding"}]},
                     views={"candidate": {"file": "must-not-open.png"}})
    Path("report.json").write_text(json.dumps(published))
    cmd = [sys.executable, str(PROOF_PY), "public.html", "--report", "<label>", ".", "--public"]
    proc = subprocess.run([*cmd, "--request", "v2_req.json"], capture_output=True, timeout=15)
    assert proc.returncode != 0 and not Path("public.html").exists()
    subprocess.run(cmd, check=True, timeout=15)
    summary = Path("public.html").read_text(encoding="utf-8")
    assert published["deliveryAudit"]["sha256"] in summary and "&lt;label&gt;" in summary
    assert all(word not in summary for word in ("private-", "data:image", "<script", "<label>"))

    # Verify JS coordinate round-trip <= 0.25 px and schema validation of exported JSON
    test_js_roundtrip_and_export(v2_req)


if __name__ == "__main__":
    with workspace():
        test_proof_packaging()
    print("proof: v1+0.2-draft.2 packaging, CSP, path scrubbing, --public isolation, and <=0.25px round-trip passed")
