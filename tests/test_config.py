"""Exercise the settings API and versioned NVS record without touching a device."""

import json
import os
import subprocess
from pathlib import Path

from scripts.host import compile_c


def test_config(tmp_path):
    root = Path(__file__).resolve().parents[1]
    parts = root / "firmware/components"
    config = parts / "config"
    parser = root / "firmware/managed_components/espressif__cjson/cJSON"
    mock = root / "tests/config"
    exe = tmp_path / ("config.exe" if os.name == "nt" else "config")
    compile_c(
        exe,
        [
            mock / "test_config.c",
            config / "config.c",
            config / "schedule_config.c",
            config / "storage.c",
            parts / "json_fields/json_fields.c",
            parts / "calendar/calendar.c",
            parts / "weather/weather.c",
            parts / "weather/presets.c",
            parser / "cJSON.c",
        ],
        [
            mock,
            parser,
            root / "tests/display",
            parts / "json_fields/include",
            parts / "image_store/include",
            *(
                parts / p / "include"
                for p in ("config", "calendar", "weather", "display", "graphics", "dashboard")
            ),
        ],
    )
    provisioned, reset = subprocess.check_output([exe], cwd=tmp_path).splitlines()
    browser = subprocess.check_output(["node", root / "tests/render/browser.mjs", "--defaults"])
    assert json.loads(provisioned) == json.loads(reset) == json.loads(browser)
