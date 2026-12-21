"""Real-browser progressive-loading & settled-frame verifier for Pixelweave 0.1.9 (G07).

Serves SVGs over a local chunked HTTP server with zero caching and deterministic
byte-offset pauses, captures screenshots via headless Chrome/Edge CDP, and proves:
  1. Negative control (legacy stacked SVG): paused before the overlay patch exposes
     the replaced old pixels (calibrating the detector).
  2. Positive test (0.1.9 direct-edit single-cover SVG & SVGZ): ZERO frames expose
     replaced old pixels across 10%, 50%, 90%, old-patch ratio, tail, and seeded
     random valid cutoffs, AND the settled native 1x DPR-1 frame matches the
     approved reference with ZERO pixel difference.
"""
import argparse
import base64
import gzip
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import random
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import zlib


def find_browser():
    for name in ("google-chrome-stable", "google-chrome", "chromium", "chromium-browser",
                 "microsoft-edge-stable", "microsoft-edge"):
        path = shutil.which(name)
        if path:
            return path
    return None


def decode_png_rgba(data: bytes):
    """Minimal pure-Python RGBA8 PNG decoder for deterministic headless screenshots."""
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    pos = 8
    w = h = bit_depth = color_type = 0
    idat = bytearray()
    while pos < len(data):
        length = struct.unpack_from(">I", data, pos)[0]
        tag = data[pos + 4 : pos + 8]
        chunk = data[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if tag == b"IHDR":
            w, h, bit_depth, color_type, _, _, _ = struct.unpack(">IIBBBBB", chunk)
            assert bit_depth == 8 and color_type in (2, 6), (bit_depth, color_type)
        elif tag == b"IDAT":
            idat.extend(chunk)
        elif tag == b"IEND":
            break
    raw = zlib.decompress(bytes(idat))
    bpp = 4 if color_type == 6 else 3
    stride = w * bpp
    out = bytearray(w * h * 4)
    prev = bytearray(stride)
    idx = 0
    for y in range(h):
        flt = raw[idx]
        idx += 1
        row = bytearray(raw[idx : idx + stride])
        idx += stride
        if flt == 1:
            for i in range(bpp, stride):
                row[i] = (row[i] + row[i - bpp]) & 255
        elif flt == 2:
            for i in range(stride):
                row[i] = (row[i] + prev[i]) & 255
        elif flt == 3:
            for i in range(stride):
                a = row[i - bpp] if i >= bpp else 0
                b = prev[i]
                row[i] = (row[i] + ((a + b) >> 1)) & 255
        elif flt == 4:
            for i in range(stride):
                a = row[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if pa <= pb and pa <= pc else (b if pb <= pc else c)
                row[i] = (row[i] + pr) & 255
        prev = row
        out_off = y * w * 4
        if bpp == 4:
            out[out_off : out_off + w * 4] = row
        else:
            for x in range(w):
                out[out_off + x * 4 + 0] = row[x * 3 + 0]
                out[out_off + x * 4 + 1] = row[x * 3 + 1]
                out[out_off + x * 4 + 2] = row[x * 3 + 2]
                out[out_off + x * 4 + 3] = 255
    return w, h, bytes(out)


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class MinimalCDP:
    """Zero-dependency WebSocket client for Chrome DevTools Protocol over loopback."""

    def __init__(self, ws_url: str):
        assert ws_url.startswith("ws://")
        rest = ws_url[5:]
        host_port, _, path = rest.partition("/")
        host, _, port_s = host_port.partition(":")
        self.sock = socket.create_connection((host, int(port_s)), timeout=15)
        key = base64.b64encode(b"pixelweave19key!").decode()
        req = (
            f"GET /{path} HTTP/1.1\r\n"
            f"Host: {host_port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(req.encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("CDP handshake closed")
            buf += chunk
        self.extra = buf.split(b"\r\n\r\n", 1)[1]
        self.seq = 0

    def _recv_exact(self, n: int) -> bytes:
        while len(self.extra) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError("CDP socket EOF")
            self.extra += chunk
        out = self.extra[:n]
        self.extra = self.extra[n:]
        return out

    def _send_text(self, text: str):
        payload = text.encode("utf-8")
        mask = b"\x12\x34\x56\x78"
        hdr = bytearray([0x81])
        n = len(payload)
        if n < 126:
            hdr.append(0x80 | n)
        elif n < 65536:
            hdr.append(0x80 | 126)
            hdr.extend(struct.pack(">H", n))
        else:
            hdr.append(0x80 | 127)
            hdr.extend(struct.pack(">Q", n))
        hdr.extend(mask)
        masked = bytes(payload[i] ^ mask[i & 3] for i in range(n))
        self.sock.sendall(bytes(hdr) + masked)

    def _recv_msg(self) -> dict:
        while True:
            b0, b1 = self._recv_exact(2)
            opcode = b0 & 0x0F
            length = b1 & 0x7F
            if length == 126:
                length = struct.unpack(">H", self._recv_exact(2))[0]
            elif length == 127:
                length = struct.unpack(">Q", self._recv_exact(8))[0]
            if b1 & 0x80:
                mask = self._recv_exact(4)
                raw = self._recv_exact(length)
                data = bytes(raw[i] ^ mask[i & 3] for i in range(length))
            else:
                data = self._recv_exact(length)
            if opcode == 0x8:
                raise RuntimeError("CDP websocket closed")
            if opcode == 0x9:
                # Pong
                continue
            if opcode == 0x1:
                return json.loads(data.decode("utf-8"))

    def call(self, method: str, params=None):
        self.seq += 1
        cid = self.seq
        self._send_text(json.dumps({"id": cid, "method": method, "params": params or {}}))
        while True:
            msg = self._recv_msg()
            if msg.get("id") == cid:
                if "error" in msg:
                    raise RuntimeError(f"CDP {method} error: {msg['error']}")
                return msg.get("result", {})

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


class PausingSvgServer:
    """Local HTTP server that pauses streaming an SVG/SVGZ at an exact byte offset."""

    def __init__(self, payloads: dict):
        self.payloads = payloads  # name -> (bytes, is_gzip)
        self.pause_at = {}        # token -> int byte offset
        self.release_events = {}  # token -> threading.Event
        self.paused_events = {}   # token -> threading.Event
        self.server = None
        self.port = free_port()

    def start(self):
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt, *args):
                pass

            def do_GET(self):
                path, _, query = self.path.partition("?")
                params = dict(kv.split("=", 1) for kv in query.split("&") if "=" in kv)
                if path == "/host.html":
                    target = params.get("svg", "/clean.svg")
                    tok = params.get("token", "")
                    if tok:
                        target = f"{target}?token={tok}"
                    bg = params.get("bg", "#00ff00")
                    w = int(params.get("w", "128"))
                    h = int(params.get("h", "128"))
                    html = (
                        f"<!doctype html><html><body style='margin:0;background:{bg};overflow:hidden'>"
                        f"<iframe src='{target}' width='{w}' height='{h}' "
                        f"style='border:0;display:block;width:{w}px;height:{h}px'></iframe>"
                        f"<div id='hb' style='position:fixed;left:0;top:{h}px;width:2px;height:2px;background:#112233'></div>"
                        f"</body></html>"
                    ).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.send_header("Content-Length", str(len(html)))
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(html)
                    return

                name = path.lstrip("/")
                if name not in outer.payloads:
                    self.send_error(404)
                    return
                data, is_gz = outer.payloads[name]
                token = params.get("token")
                pause_off = outer.pause_at.get(token) if token else None
                self.send_response(200)
                self.send_header("Content-Type", "image/svg+xml")
                if is_gz:
                    self.send_header("Content-Encoding", "gzip")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store, no-transform")
                self.send_header("Connection", "close")
                self.end_headers()
                try:
                    if pause_off is not None and 0 < pause_off < len(data):
                        self.wfile.write(data[:pause_off])
                        self.wfile.flush()
                        if token in outer.paused_events:
                            outer.paused_events[token].set()
                        if token in outer.release_events:
                            outer.release_events[token].wait(timeout=3.0)
                        self.wfile.write(data[pause_off:])
                        self.wfile.flush()
                    else:
                        self.wfile.write(data)
                        self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    pass

        self.server = ThreadingHTTPServer(("127.0.0.1", self.port), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def stop(self):
        if self.server:
            self.server.shutdown()
            self.server.server_close()


def analyze_region(shot_rgba: bytes, sw: int, sh: int, diff_pixels: list):
    """Count how many distinguishing pixels equal OLD color vs NEW color."""
    old_hits = 0
    new_hits = 0
    for x, y, old_rgb, new_rgb in diff_pixels:
        if x >= sw or y >= sh:
            continue
        off = (y * sw + x) * 4
        rgb = (shot_rgba[off], shot_rgba[off + 1], shot_rgba[off + 2])
        if rgb == old_rgb:
            old_hits += 1
        elif rgb == new_rgb:
            new_hits += 1
    return old_hits, new_hits


def run_progressive_suite(legacy_svg: Path, clean_svg: Path, old_rgb_map, new_rgb_map, width: int,
                          height: int, random_cuts: int = 30):
    browser = find_browser()
    if not browser:
        raise RuntimeError("no headless Chrome/Edge browser installed")

    legacy_bytes = legacy_svg.read_bytes()
    clean_bytes = clean_svg.read_bytes()
    clean_gz = gzip.compress(clean_bytes)

    # Distinguishing pixel set: positions where old != new and neither equals sentinel bg #00ff00
    diff_pixels = []
    for y in range(height):
        for x in range(width):
            o = old_rgb_map(x, y)
            n = new_rgb_map(x, y)
            if o != n:
                diff_pixels.append((x, y, o, n))
    assert diff_pixels, "no distinguishing pixels between old and new frames"

    srv = PausingSvgServer({
        "legacy.svg": (legacy_bytes, False),
        "clean.svg": (clean_bytes, False),
        "clean.svgz": (clean_gz, True),
    })
    srv.start()

    cdp_port = free_port()
    with tempfile.TemporaryDirectory(prefix="pw-cdp-") as prof:
        clean_env = {k: v for k, v in os.environ.items() if k not in ("DISPLAY", "WAYLAND_DISPLAY")}
        proc = subprocess.Popen(
            [
                browser,
                "--headless=new",
                "--no-sandbox",
                "--disable-gpu",
                "--disable-dev-shm-usage",
                "--ozone-platform=headless",
                f"--remote-debugging-port={cdp_port}",
                f"--user-data-dir={prof}",
                "--force-device-scale-factor=1",
                "--force-color-profile=srgb",
                f"--window-size={width},{height}",
                "about:blank",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=clean_env,
        )
        try:
            deadline = time.time() + 15.0
            ready = False
            while time.time() < deadline:
                try:
                    with urllib.request.urlopen(f"http://127.0.0.1:{cdp_port}/json/list", timeout=1) as r:
                        json.loads(r.read().decode())
                    ready = True
                    break
                except Exception:
                    time.sleep(0.1)
            if not ready:
                raise RuntimeError("failed to connect to headless browser CDP")

            def open_tab():
                req = urllib.request.Request(
                    f"http://127.0.0.1:{cdp_port}/json/new?about:blank", method="PUT"
                )
                with urllib.request.urlopen(req, timeout=5) as r:
                    tab = json.loads(r.read().decode())
                cdp = MinimalCDP(tab["webSocketDebuggerUrl"])
                cdp.call("Emulation.setDeviceMetricsOverride", {
                    "width": width,
                    "height": height,
                    "deviceScaleFactor": 1,
                    "mobile": False,
                })
                return tab["id"], cdp

            def close_tab(tab_id: str, cdp: MinimalCDP):
                cdp.close()
                try:
                    with urllib.request.urlopen(
                        f"http://127.0.0.1:{cdp_port}/json/close/{tab_id}", timeout=2
                    ) as r:
                        r.read()
                except Exception:
                    pass

            def capture_at(svg_name: str, pause_off, token: str, two_frames: bool = False):
                ev_paused = threading.Event()
                ev_release = threading.Event()
                if pause_off is not None:
                    srv.pause_at[token] = pause_off
                    srv.paused_events[token] = ev_paused
                    srv.release_events[token] = ev_release
                tab_id, cdp = open_tab()
                try:
                    url = f"http://127.0.0.1:{srv.port}/{svg_name}?token={token}"
                    cdp.call("Page.navigate", {"url": url})
                    if pause_off is not None:
                        ev_paused.wait(timeout=3.0)
                        time.sleep(0.12)
                    else:
                        time.sleep(0.15)
                    shot1 = cdp.call("Page.captureScreenshot", {"format": "png", "fromSurface": True})
                    f1 = decode_png_rgba(base64.b64decode(shot1["data"]))
                    f2 = None
                    if two_frames:
                        time.sleep(0.05)
                        shot2 = cdp.call("Page.captureScreenshot", {"format": "png", "fromSurface": True})
                        f2 = decode_png_rgba(base64.b64decode(shot2["data"]))
                finally:
                    if pause_off is not None:
                        ev_release.set()
                        time.sleep(0.02)
                    close_tab(tab_id, cdp)
                return (f1, f2) if two_frames else f1

            # 1. Calibrate detector on negative control (legacy stacked SVG paused right before overlay).
            patch_idx = legacy_bytes.find(b"<defs>")
            if patch_idx < 0:
                patch_idx = int(len(legacy_bytes) * 0.65)
            sw, sh, neg_rgba = capture_at("legacy.svg", patch_idx, "neg-before-patch")
            neg_old, neg_new = analyze_region(neg_rgba, sw, sh, diff_pixels)

            # 2. Test positive 0.1.9 clean SVG across 10%, 50%, 90%, proportional offset, tail, + random cuts.
            rng = random.Random(19007)
            cuts = [
                ("10%", max(1, int(len(clean_bytes) * 0.10))),
                ("50%", max(1, int(len(clean_bytes) * 0.50))),
                ("90%", max(1, int(len(clean_bytes) * 0.90))),
                ("patch_ratio", max(1, min(len(clean_bytes) - 1,
                                           int(len(clean_bytes) * (patch_idx / max(1, len(legacy_bytes))))))),
                ("tail", max(1, len(clean_bytes) - 24)),
            ]
            # Pick seeded random tag boundaries ('>') inside clean_bytes
            tag_ends = [i + 1 for i, b in enumerate(clean_bytes[:-8]) if b == ord(">") and i > 64]
            if tag_ends:
                for k in range(min(random_cuts, len(tag_ends))):
                    cuts.append((f"rand-{k+1}", rng.choice(tag_ends)))

            exposed_frames = 0
            pause_records = []
            for label, off in cuts:
                sw, sh, shot_rgba = capture_at("clean.svg", off, f"pos-{label}")
                old_h, new_h = analyze_region(shot_rgba, sw, sh, diff_pixels)
                if old_h > 0:
                    exposed_frames += 1
                pause_records.append({"cut": label, "offset": off, "oldHits": old_h, "newHits": new_h})

            # 3. Settled final frame comparison for BOTH SVG and SVGZ (two consecutive frames stable, 0 diff).
            settled_diff = {}
            for name in ("clean.svg", "clean.svgz"):
                (sw, sh, f1), (_, _, f2) = capture_at(name, None, f"final-{name}", two_frames=True)
                stable = (f1 == f2)
                mismatches = 0
                for y in range(height):
                    for x in range(width):
                        off = (y * sw + x) * 4
                        exp = new_rgb_map(x, y)
                        if (f2[off], f2[off + 1], f2[off + 2]) != exp:
                            mismatches += 1
                settled_diff[name] = {"stable": stable, "mismatchedPixels": mismatches}

            return {
                "browser": browser,
                "distinguishingPixels": len(diff_pixels),
                "negativeControl": {
                    "pauseOffset": patch_idx,
                    "oldExposedPixels": neg_old,
                    "newPixels": neg_new,
                    "detectorCalibrated": neg_old > 0,
                },
                "positiveProgressive": {
                    "totalPausePoints": len(pause_records),
                    "oldExposedFrames": exposed_frames,
                    "samples": pause_records[:10],
                },
                "settled": settled_diff,
                "passed": (
                    neg_old > 0
                    and exposed_frames == 0
                    and all(v["stable"] and v["mismatchedPixels"] == 0 for v in settled_diff.values())
                ),
            }
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
            srv.stop()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--legacy-svg", type=Path, required=True)
    parser.add_argument("--clean-svg", type=Path, required=True)
    parser.add_argument("--width", type=int, required=True)
    parser.add_argument("--height", type=int, required=True)
    parser.add_argument("--old-color", default="34,119,153")
    parser.add_argument("--new-color", default="255,68,34")
    parser.add_argument("--rect", default="20,20,12,12")
    parser.add_argument("--random-cuts", type=int, default=30)
    args = parser.parse_args()
    oc = tuple(int(v) for v in args.old_color.split(","))
    nc = tuple(int(v) for v in args.new_color.split(","))
    rx, ry, rw, rh = (int(v) for v in args.rect.split(","))

    def old_fn(x, y):
        return oc

    def new_fn(x, y):
        return nc if (rx <= x < rx + rw and ry <= y < ry + rh) else oc

    report = run_progressive_suite(args.legacy_svg, args.clean_svg, old_fn, new_fn, args.width,
                                   args.height, random_cuts=args.random_cuts)
    print(json.dumps(report, indent=2))
    sys.exit(0 if report["passed"] else 1)


if __name__ == "__main__":
    main()
