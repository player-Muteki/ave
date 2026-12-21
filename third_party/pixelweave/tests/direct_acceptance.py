"""Regression tests for independent 0.1.9 acceptance findings, via installed interfaces."""
import json
import subprocess
from pathlib import Path
import tempfile
import unittest

from direct_edit import EXE, make_png, rpc_session, run_json

SCHEMA = "pixelweave/direct-edit/0.1-draft.1"
SVG = ('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">'
       '<rect id="patch" x="10" y="10" width="40" height="40" fill="#336699"/></svg>')


class Acceptance(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.w = Path(temp.name)

    def cli(self, *args, code=0):
        return run_json(self.w, *args, expect_code=code)

    def save(self, name, data):
        (self.w / name).write_text(json.dumps(data))
        return name

    def prepare_request(self, vector=False, mask=lambda x, y: True, guide=None, source=None):
        if not source:
            source = "source.svg"
            (self.w / source).write_text(SVG)
        self.cli("direct", "import", source, "--project", "p", "--name", "p")
        make_png(self.w / "mask.png", 64, 64, 0, lambda x, y: 255 if mask(x, y) else 0)
        self.cli("direct", "mask", "mask.png", "--project", "p", "--name", "m")
        self.save("g.json", guide or dict(color=[187, 34, 17]))
        self.cli("direct", "guide", "g.json", "--project", "p", "--name", "g")
        st = self.cli("direct", "show", "--project", "p")
        self.base = dict(project="p", revision=st["revision"], epoch=st["epoch"])
        return dict(schema=SCHEMA, phase="prepare", requestId="prep", base=self.base,
                    intent="recolor", selection=dict(bounds=[0, 0, 64, 64], mask="m", protect="none"),
                    changes=[dict(kind="recolor", guide="g")], candidates=1,
                    output=dict(format="svg", precision="srgb8-exact",
                                privacy="clean"))

    def edit(self, req, *args, code=0):
        return self.cli("edit", self.save("req.json", req), "--root", ".", *args, code=code)

    def authorize(self):
        self.cli("direct", "authorize", "--project", "p", "--prepared", "prep",
                 "--candidate", "candidate-a", "--decision-ref", "decision", "--reason", "test")
        return dict(schema=SCHEMA, phase="commit", requestId="commit", base=self.base,
                    preparedRequestId="prep", candidate="candidate-a", decisionRef="decision")

    def test_antialiased_curve_survives_master_roundtrip(self):
        source = self.w / "curve.svg"
        source.write_text('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" '
                          'viewBox="0 0 64 64"><path id="patch" d="M8 55 Q33 4 55 55 Z" '
                          'fill="#336699"/></svg>')
        self.edit(self.prepare_request(source=source.name))
        self.edit(self.authorize(), "--deliver", "curve-out.svg")
        audit = self.cli("direct", "audit", "curve-out.svg", "--project", "p",
                         "--format", "svg", "--precision", "srgb8-exact", "--privacy", "clean")
        self.assertEqual(audit["status"], "verified")
        reopened = self.cli("direct", "import", "curve-out.svg", "--project", "again",
                            "--name", "again")
        self.assertEqual(reopened["docClass"], "A")
        self.cli("direct", "restore", "--project", "p", "--original", "--output", "restored.svg")
        self.assertEqual((self.w / "restored.svg").read_bytes(), source.read_bytes())

    def test_vector_mask_is_not_a_bounding_box(self):
        req = self.prepare_request(mask=lambda x, y: (x, y) == (20, 20))
        res = self.edit(req)
        self.assertEqual(res["candidates"][0]["changedPixels"], 1)
        self.assertEqual(self.cli("direct", "show", "--project", "p")["revision"], "r01")

    def test_audit_binds_version_and_privacy(self):
        req = self.prepare_request()
        (self.w / "wrong.svg").write_text(SVG.replace("#336699", "#ff1234"))
        audit = ["--project", "p", "--format", "svg", "--precision", "srgb8-exact", "--privacy"]
        self.cli("direct", "audit", "wrong.svg", *audit, "clean", code=3)
        req["output"]["privacy"] = "clean"
        self.edit(req)
        self.edit(self.authorize(), "--deliver", "out.svg")
        self.assertEqual(self.cli("direct", "audit", "out.svg", *audit, "clean")["status"], "verified")
        self.cli("direct", "audit", "out.svg", *audit, "clean", "--revision", "r01", code=3)
        self.cli("direct", "audit", "out.svg", *audit, "redacted", code=3)

    def test_audit_requires_proof_and_rejects_added_png_chunks(self):
        make_png(self.w / "a.png", 64, 64, 2, lambda x, y: (30, 60, 90))
        self.cli("direct", "import", "a.png", "--project", "p")
        audit = ["--project", "p", "--format", "png", "--precision", "native", "--privacy"]
        self.assertEqual(self.cli("direct", "audit", "a.png", *audit, "redacted", code=3)["reason"],
                         "PRIVACY_UNPROVEN")
        import struct
        import zlib
        png = (self.w / "a.png").read_bytes()
        chunk = b"tEXtComment\0extra"
        note = struct.pack(">I", len(chunk)-4) + chunk + struct.pack(">I", zlib.crc32(chunk))
        (self.w / "tagged.png").write_bytes(png[:-12] + note + png[-12:])
        self.cli("direct", "audit", "tagged.png", *audit, "clean", code=3)

    def test_verify_requires_actual_revision(self):
        self.prepare_request()
        replies = rpc_session(self.w, "direct-edit", [
            dict(jsonrpc="2.0", id=i, method="verify", params=dict(project="p", revision=rev))
            for i, rev in enumerate(["r01", "r99999"])])
        self.assertEqual(replies[0]["result"]["revision"], "r01")
        self.assertEqual(replies[1]["error"]["data"]["reason"], "STALE_PARENT")

    def test_alpha_lock_keeps_each_original_value(self):
        make_png(self.w / "a.png", 64, 64, 6, lambda x, y: (30, 60, 90, 111 + x))
        req = self.prepare_request(False, guide=dict(color=[15, 120, 75], lockAlpha=True),
                                   source="a.png")
        req["output"].update(format="png", precision="native")
        self.edit(req)
        self.edit(self.authorize(), "--deliver", "out.png")
        # Compare decoded samples using the repository's independent reference audit.
        make_png(self.w / "ref.png", 64, 64, 6, lambda x, y: (15, 120, 75, 111 + x))
        self.cli("audit", "out.png", "--reference", "ref.png", "--profile", "flat-exact")

    def test_commit_then_deliver_and_read_back_retry(self):
        req = self.prepare_request()
        self.edit(req)
        commit = self.authorize()
        result = self.edit(commit)
        self.assertEqual(result["status"], "committed")
        self.assertFalse(result["publicReady"])
        self.assertFalse(result["delivery"]["delivered"])
        pub = self.edit(commit, "--deliver", "output.svg")
        path = self.w / "output.svg"
        self.assertEqual(pub["status"], "published")
        first = path.read_bytes()
        path.unlink()
        retry = self.edit(commit, "--deliver", "output.svg")
        self.assertEqual(retry["revision"], result["revision"])
        self.assertEqual(path.read_bytes(), first)
        self.edit(commit, "--deliver", "other.svg", code=5)
        self.assertFalse((self.w / "other.svg").exists())
        path.write_bytes(b"independent later edit")
        self.edit(commit, "--deliver", "output.svg", code=5)
        self.assertEqual(path.read_bytes(), b"independent later edit")

    def test_host_can_bind_mcp_delivery(self):
        self.edit(self.prepare_request())
        self.cli("direct", "authorize", "--project", "p", "--prepared", "prep",
                 "--candidate", "candidate-a", "--decision-ref", "bound", "--reason", "qa",
                 "--deliver", "chosen.svg")
        commit = dict(schema=SCHEMA, phase="commit", requestId="mcp", base=self.base,
                      preparedRequestId="prep", candidate="candidate-a", decisionRef="bound")
        msg = dict(jsonrpc="2.0", id=1, method="tools/call",
                   params=dict(name="edit", arguments=commit))
        result = rpc_session(self.w, "mcp", [msg])[0]["result"]["structuredContent"]
        self.assertTrue(result["publicReady"] and result["delivery"]["delivered"])
        self.assertTrue((self.w / "chosen.svg").is_file())

    def test_geometry_roundtrip_keeps_canonical_bytes(self):
        make_png(self.w / "a.png", 64, 64, 2,
                 lambda x, y: (12, 40, 67) if x >= 32 and x % 2 == 0 else (24, 50, 80))
        subprocess.run([EXE, "convert", str(self.w / "a.png"), "--mode", "spans", "-o", str(self.w / "a.svg")], check=True, timeout=30)
        req = self.prepare_request(False, mask=lambda x, y: 10 <= x < 16 and 10 <= y < 16,
                                   guide=dict(color=[24, 50, 80]), source="a.svg")
        self.cli("direct", "guide", self.save("red.json", dict(color=[255, 0, 0])),
                 "--project", "p", "--name", "red")
        for i, guide in enumerate(["g", "red", "g"]):
            st = self.cli("direct", "show", "--project", "p")
            req["base"].update(epoch=st["epoch"], revision=st["revision"])
            req["requestId"] = f"p{i}"
            req["changes"][0]["guide"] = guide
            self.edit(req)
            self.cli("direct", "authorize", "--project", "p", "--prepared", f"p{i}",
                     "--candidate", "candidate-a", "--decision-ref", f"d{i}", "--reason", "test")
            commit = dict(schema=SCHEMA, phase="commit", requestId=f"c{i}", base=req["base"],
                          preparedRequestId=f"p{i}", candidate="candidate-a", decisionRef=f"d{i}")
            self.edit(commit, "--deliver", f"out{i}.svg")
        self.assertEqual((self.w / "out0.svg").read_bytes(), (self.w / "out2.svg").read_bytes())
        self.cli("audit", "out2.svg", "--reference", "a.png", "--profile", "flat-exact")

    def test_large_vector_versions_share_storage_and_survive_gc(self):
        make_png(self.w / "large.png", 192, 192, 2,
                 lambda x, y: (x, y, (11*x + y) % 256))
        self.cli("direct", "import", "large.png", "--project", "p", "--name", "p")
        make_png(self.w / "m.png", 192, 192, 0, lambda x, y: 255 if x == y == 77 else 0)
        self.cli("direct", "mask", "m.png", "--project", "p", "--name", "m")

        def size():
            return sum(f.stat().st_size for f in (self.w / "p").rglob("*") if f.is_file())

        for i in range(2):
            guide = self.save("g.json", dict(color=[65+i, 50, 70]))
            self.cli("direct", "guide", guide, "--project", "p", "--name", f"g{i}")
            state = self.cli("direct", "show", "--project", "p")
            base = dict(project="p", revision=state["revision"], epoch=state["epoch"])
            old = size()
            self.edit(dict(schema=SCHEMA, phase="prepare", requestId=f"p{i}", base=base,
                           intent="recolor", selection=dict(bounds=[77, 77, 1, 1], mask="m",
                                                            protect="none"),
                           changes=[dict(kind="recolor", guide=f"g{i}")], candidates=1,
                           output=dict(format="svg", precision="srgb8-exact", privacy="clean")))
            self.cli("direct", "authorize", "--project", "p", "--prepared", f"p{i}",
                     "--candidate", "candidate-a", "--decision-ref", f"d{i}", "--reason", "test")
            self.edit(dict(schema=SCHEMA, phase="commit", requestId=f"c{i}", base=base,
                           preparedRequestId=f"p{i}", candidate="candidate-a", decisionRef=f"d{i}"),
                      "--deliver", f"v{i}.svg")
            if i:
                self.assertLess(size() - old, 256 * 1024)
        self.cli("direct", "gc", "--project", "p")
        self.cli("direct", "pack", "--project", "p", "--output", "bundle.pwproject")
        self.cli("direct", "unpack", "bundle.pwproject", "--project", "copy")
        for i in range(2):
            self.cli("direct", "audit", f"v{i}.svg", "--project", "copy",
                     "--revision", f"r0{i+2}", "--format", "svg", "--precision", "srgb8-exact",
                     "--privacy", "clean")

    def test_disjoint_protection_does_not_close_permitted_gap(self):
        req = self.prepare_request()
        make_png(self.w / "guard.png", 64, 64, 0,
                 lambda x, y: 255 if (x, y) in [(5, 6), (58, 55)] else 0)
        self.cli("direct", "mask", "guard.png", "--project", "p", "--name", "guard")
        self.base["epoch"] = self.cli("direct", "show", "--project", "p")["epoch"]
        req["selection"]["protect"] = "guard"
        self.assertEqual(self.edit(req)["candidates"][0]["changedPixels"], 64 * 64 - 2)
        result = self.edit(self.authorize(), "--deliver", "permitted.svg")
        self.assertEqual(result["audit"]["status"], "passed")

    def test_vector_checks_run_above_old_512_limit(self):
        (self.w / "wide.svg").write_text(SVG.replace('width="64"', 'width="640"')
                                         .replace('0 0 64 64', '0 0 640 64'))
        self.cli("direct", "import", "wide.svg", "--project", "p", "--name", "p")
        make_png(self.w / "m.png", 640, 64, 0, lambda x, y: 255)
        self.cli("direct", "mask", "m.png", "--project", "p", "--name", "m")
        self.cli("direct", "guide", self.save("g.json", dict(color=[170, 34, 17])),
                 "--project", "p", "--name", "g")
        st = self.cli("direct", "show", "--project", "p")
        req = dict(schema=SCHEMA, phase="prepare", requestId="prep", intent="recolor",
                   base=dict(project="p", revision=st["revision"], epoch=st["epoch"]),
                   selection=dict(mask="m", bounds=[0, 0, 640, 64], protect="none"),
                   changes=[dict(kind="recolor", guide="g")], candidates=1,
                   output=dict(format="svg", precision="srgb8-exact", privacy="clean"))
        cand = self.edit(req)["candidates"][0]
        self.assertEqual(cand["changedPixels"], 640 * 64)

    def test_sparse_edit_uses_two_tiles_through_product_interface(self):
        size = 512
        make_png(self.w / "canvas.png", size, size, 2, lambda x, y: (45, 63, 161))
        make_png(self.w / "two.png", size, size, 0,
                 lambda x, y: 255 if (x, y) in [(0, 0), (511, 511)] else 0)
        self.cli("direct", "import", "canvas.png", "--project", "p", "--name", "p")
        self.cli("direct", "mask", "two.png", "--project", "p", "--name", "two")
        self.cli("direct", "guide", self.save("g.json", dict(color=[61, 120, 70])),
                 "--project", "p", "--name", "g")
        st = self.cli("direct", "show", "--project", "p")
        req = dict(schema=SCHEMA, phase="prepare", requestId="prep", intent="recolor",
                   base=dict(project="p", revision=st["revision"], epoch=st["epoch"]),
                   selection=dict(mask="two", bounds=[0, 0, size, size], protect="none"),
                   changes=[dict(kind="recolor", guide="g")], candidates=1,
                   output=dict(format="svg", precision="srgb8-exact", privacy="clean"))
        stats = self.edit(req)["candidates"][0]["geometryStats"]
        self.assertEqual((stats["dirtyPixels"], stats["dirtyTiles"]), (2, 2))
        self.assertLessEqual(stats["dirtyBitmapBytes"], 2 * 64 * 64)


if __name__ == "__main__":
    unittest.main(argv=["direct_acceptance"])
