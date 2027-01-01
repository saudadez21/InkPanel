"""Build the browser renderer and its static fallbacks from the same C sources."""

import argparse
import os
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

from PIL import Image

from .preview import SIZE, gray_image

ROOT = Path(__file__).resolve().parents[1]
RENDER = ROOT / "site/render"
SITE_SRC = ROOT / "site/src"
PARTS = ROOT / "firmware/components"
PANELS = ("weather", "calendar")
FRAME_SIZE = SIZE[0] * SIZE[1] // 4


def compile_wasm(output: Path) -> None:
    parser = ROOT / "firmware/managed_components/espressif__cjson/cJSON"
    if not (parser / "cJSON.c").is_file():
        raise FileNotFoundError("Run idf.py -C firmware reconfigure to install the locked cJSON")
    includes = [
        parser,
        ROOT / "tests/display",
        ROOT / "tests/render",
        *(
            PARTS / n / "include"
            for n in (
                "calendar",
                "weather",
                "dashboard",
                "graphics",
                "display",
                "config",
                "image_store",
                "json_fields",
            )
        ),
    ]
    sources = [
        RENDER / "bridge.c",
        parser / "cJSON.c",
        PARTS / "config/config.c",
        PARTS / "config/schedule_config.c",
        PARTS / "json_fields/json_fields.c",
        PARTS / "weather/weather.c",
        PARTS / "weather/presets.c",
        PARTS / "weather/format.c",
        PARTS / "graphics/gray.c",
        PARTS / "dashboard/dashboard.c",
        PARTS / "calendar/calendar.c",
        PARTS / "calendar/render.c",
    ]
    subprocess.run(
        [
            os.environ.get("ZIG") or "zig",
            "cc",
            "-target",
            "wasm32-wasi",
            "-mexec-model=reactor",
            "-std=c11",
            "-Oz",
            "-ffp-contract=off",
            "-DCJSON_NESTING_LIMIT=16",
            "-Wl,--strip-all",
            "-Wl,--export=city",
            "-Wl,--export=zone",
            "-Wl,--export=body",
            "-Wl,--export=default_config",
            "-Wl,--export=forecast_url",
            "-Wl,--export=render_weather",
            "-Wl,--export=render_calendar",
            "-Wl,-z,stack-size=65536",
            "-Wl,--max-memory=1048576",
            *(f"-I{path}" for path in includes),
            *sources,
            "-o",
            output,
        ],
        cwd=output.parent,
        check=True,
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check", action="store_true", help="Verify the checked-in renderer and PNGs"
    )
    args = parser.parse_args()
    with TemporaryDirectory() as directory:
        wasm = Path(directory) / "inkpanel.wasm"
        compile_wasm(wasm)
        pixels = subprocess.check_output(["node", RENDER / "frames.js", wasm, *PANELS])
        if len(pixels) != FRAME_SIZE * len(PANELS):
            raise ValueError("Unexpected preview size")

        target = SITE_SRC / "panel" / wasm.name
        if args.check:
            if target.read_bytes() != wasm.read_bytes():
                parser.error("Renderer differs. Check the Zig version and rebuild.")
        else:
            target.write_bytes(wasm.read_bytes())
        for i, name in enumerate(PANELS):
            expected = gray_image(pixels[i * FRAME_SIZE : (i + 1) * FRAME_SIZE])
            path = SITE_SRC / "assets/home/screens" / f"{name}.png"
            if args.check:
                with Image.open(path) as image:
                    if (
                        image.mode != expected.mode
                        or image.size != expected.size
                        or image.tobytes() != expected.tobytes()
                    ):
                        parser.error(f"Preview differs: {path.name}")
            else:
                path.parent.mkdir(parents=True, exist_ok=True)
                expected.save(path)
        print(f"{wasm.name} ({wasm.stat().st_size:,} bytes), {len(PANELS)} previews")


if __name__ == "__main__":
    main()
