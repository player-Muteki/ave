"""Label a private FFmpeg frame sheet with its manifest's tile and source time.

Layout adapted from VIVID's _contact_sheet in src/vivid/media.py at commit
d0dcc42a085ec2452fc3f40894fa0d5f0d5b601f (https://github.com/yuwenhan07/VIVID).

MIT License
Copyright (c) 2026 VIVID contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
"""
from fractions import Fraction
import json
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


def label_observation_sheet(directory: Path) -> None:
    manifest = json.loads((directory / "layout.json").read_bytes())
    frames, columns, rows = manifest["frames"], manifest["columns"], manifest["rows"]
    if not (2 <= len(frames) <= 8 and 1 <= columns <= 3 and rows == (len(frames) + columns - 1) // columns):
        raise ValueError("Invalid observation grid")
    padding = manifest["padding"]
    if padding != 2:
        raise ValueError("Invalid observation tile padding")
    with Image.open(directory / "frames.jpg") as raw:
        if raw.width > columns * 384 + (columns - 1) * padding or raw.height > rows * 384 + (rows - 1) * padding:
            raise ValueError("Observation exceeds tile bounds")
        source = raw.convert("RGB")
    width, rem_x = divmod(source.width - (columns - 1) * padding, columns)
    height, rem_y = divmod(source.height - (rows - 1) * padding, rows)
    if rem_x or rem_y or min(width, height) <= 0:
        raise ValueError("Observation tile dimensions do not match the frame sheet")
    # Preserve every source pixel. Labels sit in a new band under each tile.
    font = ImageFont.load_default()
    if width >= 160:
        try:
            font = ImageFont.load_default(size=18)
        except TypeError:  # Pillow 10.0's built-in bitmap font has a fixed size.
            pass
    times = []
    for frame in frames:
        time = frame["sourceTime"]
        seconds = Fraction(int(time["num"]), int(time["den"]))
        # The exact rational time and PTS stay in the accompanying manifest.
        times.append(f"{float(seconds):.6f}".rstrip("0").rstrip(".") + "s")
    measure = ImageDraw.Draw(source)
    cell_width = max(width, 64, 5 + int(max(measure.textlength(t, font=font) for t in times)))
    label_height = 44 if width >= 160 else 34
    sheet = Image.new("RGB", (columns * (cell_width + padding) - padding,
                               rows * (height + label_height + padding) - padding), "#171a20")
    draw = ImageDraw.Draw(sheet)
    for index, timestamp in enumerate(times):
        row, column = divmod(index, columns)
        x = column * (width + padding)
        y = row * (height + padding)
        tile = source.crop((x, y, x + width, y + height))
        x = column * (cell_width + padding)
        y = row * (height + label_height + padding)
        sheet.paste(tile, (x + (cell_width - width) // 2, y))
        label = f"{index + 1}: {timestamp}"
        if draw.textlength(label, font=font) > cell_width - 4:
            label = f"{index + 1}:\n{timestamp}"
        draw.multiline_text((x + 2, y + height + 2), label, fill="white", spacing=0, font=font)
    sheet.save(directory / "labeled.jpg", format="JPEG", quality=85)
