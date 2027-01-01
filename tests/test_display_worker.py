"""Drive the display task with the real frame policy and a recording panel."""

import os
import subprocess
from pathlib import Path

from scripts.host import compile_c


def test_display_worker(tmp_path):
    tests = Path(__file__).resolve().parent
    firmware = tests.parent / "firmware"
    driver = firmware / "components/display"
    (tmp_path / "freertos").mkdir()
    for name in ("esp_log", "freertos/FreeRTOS", "freertos/queue", "freertos/task"):
        (tmp_path / f"{name}.h").touch()
    exe = tmp_path / ("display_worker.exe" if os.name == "nt" else "display_worker")
    compile_c(
        exe,
        [tests / "display_worker.c", driver / "display.c"],
        [
            tmp_path,
            tests / "display",
            firmware / "main",
            driver / "include",
            driver,
            firmware / "components/board/include",
        ],
    )
    subprocess.run([exe], cwd=tmp_path, check=True)
