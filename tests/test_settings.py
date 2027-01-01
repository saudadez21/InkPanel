"""Run the shared settings service and USB parser with a simulated NVS writer."""

import os
import subprocess
from pathlib import Path

from scripts.host import compile_c


def test_settings(tmp_path):
    tests = Path(__file__).resolve().parent
    firmware = tests.parent / "firmware"
    parser = firmware / "managed_components/espressif__cjson/cJSON"
    parts = firmware / "components"
    for name in ("freertos/FreeRTOS", "freertos/semphr", "esp_random", "mbedtls/platform_util"):
        header = tmp_path / f"{name}.h"
        header.parent.mkdir(exist_ok=True)
        header.touch()
    exe = tmp_path / ("settings.exe" if os.name == "nt" else "settings")
    sources = [
        "calendar/calendar.c",
        "calendar/render.c",
        "config/config.c",
        "config/schedule_config.c",
        "settings/scheduler.c",
        "json_fields/json_fields.c",
        "weather/presets.c",
        "weather/weather.c",
        "weather/format.c",
        "graphics/gray.c",
        "dashboard/dashboard.c",
        "protocol/protocol.c",
        "image_store/crc32.c",
    ]
    modules = (
        "settings",
        "config",
        "json_fields",
        "weather",
        "display",
        "graphics",
        "dashboard",
        "protocol",
        "calendar",
        "network",
        "image_store",
    )
    compile_c(
        exe,
        [tests / "test_settings.c", parser / "cJSON.c", *(parts / src for src in sources)],
        [
            tmp_path,
            parser,
            parts / "settings",
            tests / "display",
            *(parts / name / "include" for name in modules),
        ],
    )
    subprocess.run([exe], check=True, cwd=tmp_path)
