"""Run the main loop's panel selection and forecast timing on a simulated board."""

import os
import subprocess
from pathlib import Path

from scripts.host import compile_c


def test_schedule(tmp_path):
    tests = Path(__file__).resolve().parent
    firmware = tests.parent / "firmware"
    parts = firmware / "components"
    for name in (
        "esp_log",
        "freertos/FreeRTOS",
        "freertos/semphr",
        "freertos/task",
        "mbedtls/platform_util",
    ):
        header = tmp_path / f"{name}.h"
        header.parent.mkdir(exist_ok=True)
        header.touch()
    exe = tmp_path / ("schedule.exe" if os.name == "nt" else "schedule")
    parser = firmware / "managed_components/espressif__cjson/cJSON"
    compile_c(
        exe,
        [
            tests / "schedule.c",
            firmware / "main/content.c",
            parts / "weather/presets.c",
            parts / "calendar/calendar.c",
            parts / "settings/scheduler.c",
            parts / "config/schedule_config.c",
            parser / "cJSON.c",
        ],
        [tmp_path, parser, tests / "display", firmware / "main", *parts.glob("*/include")],
    )
    subprocess.run([exe], cwd=tmp_path, check=True)
