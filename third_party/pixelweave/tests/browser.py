"""Create an offline native-size SVG/PNG comparison page for a real browser."""
import argparse
import base64
import json
from pathlib import Path
import subprocess

from studio import png
from workdir import workspace


PAGE = """<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; script-src 'unsafe-inline'">
<title>Pixelweave 浏览器回读</title>
<h1>Pixelweave 浏览器回读</h1><pre id="report">正在逐像素比较…</pre>
<script>
const samples = __SAMPLES__;
const output = document.querySelector('#report');
const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
async function decode(url) {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}
function draw(image, background) {
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext('2d', {willReadFrequently:true, colorSpace:'srgb'});
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, 0, 0);
  return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
}
function compare(ref, actual) {
  const counts = new Uint32Array(256);
  for (let i=0; i<ref.length; i+=4) {
    let worst = 0;
    for (let j=0; j<3; ++j) worst = Math.max(worst, Math.abs(ref[i+j]-actual[i+j]));
    ++counts[worst];
  }
  const pixels = ref.length/4;
  let p99 = 0, cumulative = counts[0];
  while (cumulative < Math.ceil(pixels*.99)) cumulative += counts[++p99];
  let max = 255;
  while (!counts[max]) --max;
  return {pixels, changed:pixels-counts[0], p99, max};
}
async function run() {
  const results = [];
  for (const sample of samples) {
    const [png, svg] = await Promise.all([decode(sample.png), decode(sample.svg)]);
    if (!png.naturalWidth || png.naturalWidth !== svg.naturalWidth || png.naturalHeight !== svg.naturalHeight)
      throw Error('尺寸不一致');
    await nextFrame();
    for (const bg of ['black','white']) {
      const expected = draw(png, bg);
      const first = draw(svg, bg);
      await nextFrame();
      const second = draw(svg, bg);
      const diff = compare(expected, second);
      const stable = compare(first, second).changed === 0;
      const passed = stable && (sample.alpha ? diff.p99 <= 1 && diff.max <= 2 : diff.max === 0);
      results.push({sample:sample.name, bg, ...diff, stable, passed});
    }
  }
  return {status:results.every(r=>r.passed)?'passed':'failed',
          browser:navigator.userAgent,dpr:devicePixelRatio,results};
}
run().catch(error=>({status:'failed',error:String(error)})).then(report=>{
  output.textContent=JSON.stringify(report,null,2);
  document.body.dataset.status=report.status;
});
</script></html>"""


def sample(exe, name, alpha):
    dest = name + ".svg"
    result = subprocess.run([exe, "export", name + ".png", "--output", dest],
                            stdout=subprocess.PIPE, timeout=120, check=True)
    report = json.loads(result.stdout)["deliveryAudit"]
    assert report["changedPixels"] == 0 and report["status"] == "passed"

    def url(path, kind):
        return "data:image/" + kind + ";base64," + base64.b64encode(Path(path).read_bytes()).decode()
    return dict(name=name, alpha=alpha, png=url(name+".png", "png"), svg=url(dest, "svg+xml"))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    parser.add_argument("page", type=Path)
    parser.add_argument("--opaque", type=Path, help="optional private opaque RGB8 reference")
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    reference = args.opaque.read_bytes() if args.opaque else None
    with workspace():
        if reference:
            Path("opaque.png").write_bytes(reference)
        else:
            png("opaque.png", 257, 127, lambda x, y: (x % 256, y, (x+y) % 256, 255), depth=8)
        png("alpha.png", 256, 16, lambda x, y: (17*y, 255-17*y, (y*47) % 256, x), depth=8)
        samples = [sample(exe, "opaque", False), sample(exe, "alpha", True)]
    with args.page.open("x", encoding="utf-8") as page:
        page.write(PAGE.replace("__SAMPLES__", json.dumps(samples)))


if __name__ == "__main__":
    main()
