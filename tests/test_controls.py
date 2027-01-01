"""Run the BOOT timing and setup screen code without a board."""

import os
import subprocess
from pathlib import Path

from PIL import Image

from scripts.host import compile_c


def test_setup_clock(tmp_path):
    root = Path(__file__).resolve().parents[1]
    parts = root / "firmware/components"
    (tmp_path / "freertos").mkdir()
    for header in ("FreeRTOS.h", "task.h"):
        (tmp_path / "freertos" / header).touch()
    exe = tmp_path / ("clock.exe" if os.name == "nt" else "clock")
    compile_c(
        exe,
        [root / "tests/setup_clock.c"],
        [tmp_path, parts / "board", parts / "board/include", parts / "web", root / "firmware/main"],
    )
    subprocess.run([exe], cwd=tmp_path, check=True)


def test_controls(tmp_path):
    root = Path.cwd()
    main = root / "firmware/main"
    qr = root / "firmware/managed_components/espressif__qrcode"
    graphics = root / "firmware/components/graphics"
    display = root / "firmware/components/display"
    exe = tmp_path / ("controls.exe" if os.name == "nt" else "controls")
    compile_c(
        exe,
        [
            root / "tests/controls.c",
            root / "firmware/components/image_store/crc32.c",
            main / "screen.c",
            graphics / "graphics.c",
            qr / "qrcodegen.c",
        ],
        [
            main,
            graphics / "include",
            display / "include",
            root / "firmware/components/web",
            root / "firmware/components/image_store/include",
            root / "firmware/components/json_fields/include",
            root / "tests/display",
            qr,
        ],
    )
    subprocess.run([exe], cwd=tmp_path, check=True)
    data = (tmp_path / "setup.bin").read_bytes()
    assert len(data) == 15000
    screen = Image.frombytes("1", (400, 300), data)
    # The Wi-Fi code has 33 modules of four pixels, the address 25 of five.
    # Each needs a white border four modules wide.
    for left, top, size, border in ((38, 55, 132, 16), (234, 59, 125, 20)):
        right, bottom = left + size, top + size
        assert screen.crop((left, top, right, bottom)).getextrema() == (0, 255)
        for box in (
            (left - border, top - border, right + border, top),
            (left - border, bottom, right + border, bottom + border),
            (left - border, top, left, bottom),
            (right, top, right + border, bottom),
        ):
            assert screen.crop(box).getextrema() == (255, 255)
