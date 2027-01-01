"""Preview the same Open-Meteo request, parser and renderer as the XIAO."""

import argparse
import os
import subprocess
import time
import zlib
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import urlopen

from .host import compile_c
from .preview import gray_image, read_frame


def compile_weather(exe: Path, main: Path) -> None:
    firmware = Path.cwd() / "firmware"
    parts = firmware / "components"
    parser = firmware / "managed_components/espressif__cjson/cJSON"
    if not (parser / "cJSON.c").is_file():
        raise FileNotFoundError("Run idf.py -C firmware reconfigure to install the locked cJSON")
    compile_c(
        exe,
        [
            main,
            parser / "cJSON.c",
            parts / "weather/weather.c",
            parts / "weather/presets.c",
            parts / "weather/format.c",
            parts / "calendar/calendar.c",
            parts / "dashboard/dashboard.c",
            parts / "graphics/gray.c",
        ],
        [
            parser,
            Path.cwd() / "tests/display",
            Path.cwd() / "tests/render",
            *(
                parts / name / "include"
                for name in ("weather", "calendar", "dashboard", "graphics", "display")
            ),
        ],
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("city", choices=("new-york",))
    parser.add_argument("--fahrenheit", action="store_true")
    parser.add_argument("--12h", dest="twelve", action="store_true")
    dates = ("day-month", "month-day", "iso")
    parser.add_argument("--date", choices=dates, default=dates[0])
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    out = args.output or Path("build/weather") / args.city
    with TemporaryDirectory() as directory:
        work = Path(directory)
        exe = work / ("weather.exe" if os.name == "nt" else "weather")
        compile_weather(exe, Path("tests/weather/preview.c").resolve())
        url = subprocess.check_output([exe, args.city], text=True).strip()
        try:
            with urlopen(url, timeout=25) as response:
                body = response.read(8192)
        except OSError as exc:
            parser.error(f"Open-Meteo request failed. Previous preview retained. {exc}")
        settings = f"{int(args.fahrenheit)} {int(args.twelve)} {dates.index(args.date)}"
        record = f"{args.city} {int(time.time())} {settings}\n".encode() + body
        result = subprocess.run([exe], input=record, cwd=work)
        if result.returncode:
            parser.error("Forecast rejected. Previous preview retained.")
        frame = read_frame(work / "weather.bin")
        out.mkdir(parents=True, exist_ok=True)
        (out / "snapshot.txt").write_bytes(record)
        gray_image(frame).save(out / "weather-light.png")
        gray_image(bytes(b ^ 0xFF for b in frame)).save(out / "weather-dark.png")
        print(f"weather {zlib.crc32(frame):08x}")
        print(f"Weather data by Open-Meteo (https://open-meteo.com/). See {out}")


if __name__ == "__main__":
    main()
