"""Compile the firmware's frame handling code against a recording panel."""

import os
import subprocess
from pathlib import Path

from scripts.host import compile_c


def test_display(tmp_path):
    tests = Path(__file__).resolve().parent
    driver = tests.parent / "firmware/components/display"
    includes = [tests / "display", tests / "panel", driver / "include", driver]
    sources = [driver / "display.c", tests / "panel/pattern.c", tests / "display/test_display.c"]
    exe = tmp_path / ("test_display.exe" if os.name == "nt" else "test_display")
    compile_c(exe, sources, includes)
    subprocess.run([exe], cwd=tmp_path, check=True)


def test_display_history(tmp_path):
    tests = Path(__file__).resolve().parent
    firmware = tests.parent / "firmware"
    parts = firmware / "components"
    for header in ("esp_app_desc.h", "esp_log.h"):
        (tmp_path / header).touch()
    exe = tmp_path / ("history.exe" if os.name == "nt" else "history")
    compile_c(
        exe,
        [tests / "display/test_history.c", parts / "image_store/crc32.c"],
        [
            tmp_path,
            tests / "config",
            tests / "display",
            firmware / "main",
            parts / "display/include",
            parts / "image_store/include",
        ],
    )
    subprocess.run([exe], cwd=tmp_path, check=True)
