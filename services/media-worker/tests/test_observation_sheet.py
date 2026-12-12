import json

from PIL import Image, ImageChops, ImageDraw

from observation_sheet import label_observation_sheet


def test_labels_identify_the_exact_sources_below_each_unchanged_tile(tmp_path):
    # 64 px tiles with the daemon's two-pixel FFmpeg padding.
    sheet = Image.new("RGB", (130, 48), "black")
    draw = ImageDraw.Draw(sheet)
    draw.rectangle((0, 0, 63, 47), fill="red")
    draw.rectangle((66, 0, 129, 47), fill="blue")
    sheet.save(tmp_path / "frames.jpg", quality=95)
    layout = {"columns": 2, "rows": 1, "padding": 2, "frames": [
        {"sourceTime": {"num": "3", "den": "4"}}, {"sourceTime": {"num": "1", "den": "1"}},
    ]}
    (tmp_path / "layout.json").write_text(json.dumps(layout))
    label_observation_sheet(tmp_path)
    with Image.open(tmp_path / "labeled.jpg") as result:
        assert result.size == (130, 82)
        assert result.getpixel((32, 12))[0] > 240
        assert result.getpixel((98, 12))[2] > 240
        labels = result.crop((0, 48, 130, 82)).convert("L")
        # Compare the visible strokes with each expected time label; thresholding
        # tolerates the JPEG conversion while detecting swapped or missing times.
        expected = Image.new("L", labels.size)
        draw = ImageDraw.Draw(expected)
        draw.text((2, 2), "1: 0.75s", fill=255)
        draw.text((68, 2), "2: 1s", fill=255)
        white = lambda value: 255 if value > 128 else 0
        diff = ImageChops.difference(labels.point(white), expected.point(white))
        assert expected.point(white).histogram()[255] > 30
        assert diff.histogram()[255] < 20
