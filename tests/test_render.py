"""Check four-level output from the firmware renderer on the host."""

import base64
import json
import subprocess
import sys
from pathlib import Path
from zlib import crc32

import pytest
from PIL import Image

from inkpanel import images, protocol
from scripts import gray, preview

# Reference rasters before display rotation.
LIGHT = {"weather": 0xF1491569, "calendar": 0x333F6A30, "alpine": 0xE72DE0C0}

CASES = {
    "weather-limits": 0x5A106F41,
    "weather-hot": 0x2AD0FA3E,
    "weather-rain": 0x6300C2A8,
    "weather-night": 0x703D262E,
    "calendar-month": 0x63DA4E54,
    "calendar-break": 0xC82028BA,
    "calendar-multi": 0x9ACCCA84,
    "calendar-monday": 0xA2C4052F,
    "calendar-today": 0x94E9527A,
}


@pytest.fixture(scope="module")
def frames():
    return preview.render()


@pytest.fixture(scope="module")
def browser_frames():
    root = Path(__file__).resolve().parents[1]
    with Image.open(root / "shared/alpine.png") as image:
        assert image.size == preview.SIZE
        rgba = image.convert("RGBA").tobytes()
    node = ["node", root / "tests/render/browser.mjs"]
    return json.loads(subprocess.check_output(node, input=rgba))


@pytest.mark.parametrize("panel", ["weather", "calendar", "alpine"])
@pytest.mark.parametrize("theme", ["light", "dark"])
def test_browser_matches_display(frames, browser_frames, panel, theme):
    name = f"{panel}-{theme}"
    actual = base64.b64decode(browser_frames[name], validate=True)
    assert len(actual) == 30_000
    assert actual == frames[name]


@pytest.mark.parametrize(
    ("panel", "reference"),
    [
        ("weather", "site/src/assets/home/screens/weather.png"),
        ("calendar", "site/src/assets/home/screens/calendar.png"),
        ("alpine", "shared/alpine.png"),
    ],
)
def test_home_image_matches_display(frames, panel, reference):
    # Only light PNGs ship. The Configure page renders both themes at runtime.
    path = Path(__file__).resolve().parents[1] / reference
    with Image.open(path) as image:
        assert image.mode == "L" and image.size == preview.SIZE
        assert image.tobytes() == preview.gray_image(frames[f"{panel}-light"]).tobytes()


def test_builtin_matches_usb_frame(frames):
    source = Path(__file__).resolve().parents[1] / "shared/alpine.png"
    assert protocol.SHADES == gray.SHADES
    assert images._pixels(source) == frames["alpine-light"]
    with Image.open(source) as image:
        assert images.unpack_frame(frames["alpine-light"]).tobytes() == image.tobytes()


def test_glyph_coverage():
    black = gray.ink_table("BLACK")
    dark = gray.ink_table("DARK")
    white = gray.ink_table("WHITE")
    assert black[0] == dark[0] == white[0] == 0
    assert (black[256], dark[256], white[256]) == (3, 2, 3)
    # Half coverage on white paper gives dark gray for black ink and light gray for gray ink.
    assert (3 - black[128], 3 - dark[128], white[128]) == (1, 2, 1)


@pytest.mark.parametrize(
    "name", ["calendar-month", "calendar-multi", "calendar-monday", "calendar-today"]
)
def test_event_list_matches_browser(frames, browser_frames, name):
    assert base64.b64decode(browser_frames[name + "-light"], validate=True) == frames[name]
    assert base64.b64decode(browser_frames[name + "-dark"], validate=True) == bytes(
        b ^ 255 for b in frames[name]
    )


@pytest.mark.parametrize("panel", LIGHT)
def test_panel(frames, panel):
    light = frames[f"{panel}-light"]
    dark = frames[f"{panel}-dark"]
    assert len(light) == 30_000
    assert crc32(light) == LIGHT[panel]
    assert dark == bytes(b ^ 0xFF for b in light)


@pytest.mark.parametrize("name", CASES)
def test_edge_frame(frames, name):
    assert len(frames[name]) == 30_000
    assert crc32(frames[name]) == CASES[name]


@pytest.mark.parametrize("length", [15_000, 29_999, 30_001])
def test_bad_frame_size(tmp_path, length):
    path = tmp_path / "weather.bin"
    path.write_bytes(bytes(length))
    with pytest.raises(ValueError, match="Invalid frame length"):
        preview.read_frame(path)


def test_cli_writes_only_flat_pngs(frames, tmp_path, monkeypatch):
    output = tmp_path / "preview"
    monkeypatch.setattr(sys, "argv", ["preview.py", "--output", str(output)])
    monkeypatch.setattr(preview, "render", lambda: frames)
    preview.main()
    expected = {f"{key}-{theme}.png" for key in LIGHT for theme in ("light", "dark")}
    assert {p.name for p in output.iterdir()} == expected
    for path in output.iterdir():
        with Image.open(path) as image:
            assert image.size == (400, 300)
            assert image.mode == "L"
            palette = (0, 170, 237, 255)
            assert set(image.tobytes()) == set(palette)
            assert image.tobytes() == bytes(
                palette[(b >> shift) & 3] for b in frames[path.stem] for shift in (6, 4, 2, 0)
            )


def test_long_city_wraps(frames):
    with preview.gray_image(frames["weather-limits"]) as image:
        for top, bottom in ((10, 26), (27, 44), (47, 60)):
            assert image.crop((180, top, 279, bottom)).getextrema() == (0, 255)
        assert image.crop((180, 44, 384, 47)).getextrema() == (255, 255)


@pytest.mark.parametrize(
    ("name", "gap"),
    [
        ("weather-wide", (175, 67, 180, 90)),  # 208.0 F beside the first forecast time
        ("calendar-distant", (250, 275, 255, 289)),  # Event date beside 20000 days
    ],
)
def test_wide_numbers_leave_space(frames, name, gap):
    with preview.gray_image(frames[name]) as image:
        left, top, right, bottom = gap
        assert image.crop(gap).getextrema() == (255, 255)
        for start, end in ((left - 30, left), (right, right + 30)):
            assert image.crop((start, top, end, bottom)).getextrema() == (0, 255)


def test_weather_numeric_columns(frames):
    with preview.gray_image(frames["weather-limits"]) as image:
        rows = [image.crop((0, y - 9, 400, y + 9)) for y in range(89, 300, 44)]

        # 12:00 AM, 3:00 AM, 10:00 AM, 1:00 PM and 10:00 PM share the same minutes.
        def column(row, left, right):
            return row.crop((left, 0, right, row.height)).tobytes()

        for left, right in ((204, 222), (319, 324)):
            cells = [column(row, left, right) for row in rows]
            assert 0 in cells[0] and len(set(cells)) == 1
        assert column(rows[0], 204, 213) == column(rows[0], 213, 222)
        assert column(rows[2], 225, 234) != column(rows[4], 225, 234)
        # Every % ends at the edge.
        assert column(rows[2], 373, 384) == column(rows[3], 373, 384)


@pytest.mark.parametrize(
    "name", ["weather-light", "weather-limits", "weather-hot", "weather-rain", "weather-night"]
)
def test_weather_spacing(frames, name):
    with preview.gray_image(frames[name]) as image:
        # No bleed between the mountain landscape and the five forecast rows.
        assert image.crop((168, 0, 180, 300)).getextrema() == (255, 255)
        assert image.crop((180, 66, 384, 67)).getextrema() == (0, 0)
        for i in range(5):
            y = 89 + 44 * i
            for x0, x1 in ((180, 242), (246, 276), (276, 324), (350, 384)):
                assert image.crop((x0, y - 13, x1, y + 13)).getextrema() == (0, 255)
            for gap in (244, 276, 330, 349, 384):
                assert image.crop((gap, y - 16, gap + 1, y + 16)).getextrema() == (255, 255)
            if i < 4:
                assert image.crop((180, y + 22, 384, y + 24)).getextrema() == (237, 237)
        for top, bottom in ((91, 96), (147, 148)):
            assert image.crop((0, top, 165, bottom)).getextrema() == (255, 255)
