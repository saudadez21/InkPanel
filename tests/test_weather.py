"""Feed synthetic Open-Meteo responses to the firmware without using a network."""

import base64
import json
import os
import subprocess
import sys
from datetime import datetime
from io import BytesIO
from pathlib import Path
from unittest.mock import patch
from urllib.error import URLError

import pytest
from PIL import Image

from scripts import weather as preview
from scripts.weather import compile_weather


@pytest.fixture(scope="module")
def weather(tmp_path_factory):
    exe = tmp_path_factory.mktemp("weather") / ("weather.exe" if os.name == "nt" else "weather")
    compile_weather(exe, Path(__file__).resolve().with_name("weather") / "test_weather.c")
    return exe


@pytest.fixture(scope="module")
def weather_preview(tmp_path_factory):
    exe = tmp_path_factory.mktemp("forecast") / ("preview.exe" if os.name == "nt" else "preview")
    compile_weather(exe, Path(__file__).resolve().with_name("weather") / "preview.c")
    return exe


NEW_YORK = (40.7128, -74.006)
PAPERHAVEN = (37.1235, -77.7654)


def response(received, *, coordinates=NEW_YORK, zone=None):
    offset = int(received.utcoffset().total_seconds())
    epoch = int(received.timestamp())
    first = (epoch + offset) // 3600 * 3600 - offset
    midnight = first - received.hour * 3600
    return {
        "latitude": coordinates[0],
        "longitude": coordinates[1],
        "timezone": zone or ("GMT" if not offset else "America/New_York"),
        "utc_offset_seconds": offset,
        "current_units": {"time": "unixtime", "temperature_2m": "\xb0C"},
        "hourly_units": {
            "time": "unixtime",
            "temperature_2m": "\xb0C",
            "precipitation_probability": "%",
        },
        "daily_units": {
            "time": "unixtime",
            "temperature_2m_max": "\xb0C",
            "temperature_2m_min": "\xb0C",
        },
        "current": {
            "time": epoch // 900 * 900,
            "interval": 900,
            "temperature_2m": 20.5,
            "weather_code": 2,
            "is_day": 1,
        },
        "hourly": {
            "time": [first + i * 3600 for i in range(16)],
            "temperature_2m": [i - 3.5 for i in range(16)],
            "weather_code": [0, 2, 63] * 5 + [0],
            "is_day": [1] * 9 + [0] * 7,
            "precipitation_probability": [i * 4 for i in range(16)],
        },
        "daily": {
            "time": [midnight],
            "temperature_2m_max": [28.5],
            "temperature_2m_min": [17.5],
        },
    }


def run(exe, case, received, *extra, data=None):
    if data is None:
        data = response(received)
    lines = [json.dumps(data), *extra]
    return subprocess.check_output(
        [exe, case, str(int(received.timestamp())), data["timezone"]],
        input="\n".join(lines) + "\n",
        text=True,
    ).strip()


JULY = datetime.fromisoformat("2026-07-06T11:59-04:00")


@pytest.mark.parametrize(
    ("timestamp", "fahrenheit", "clock12", "date_style"),
    [
        ("2026-03-08T01:59-05:00", False, False, 0),
        ("2026-11-01T01:59-04:00", True, True, 1),
        ("2040-02-28T23:59-05:00", False, True, 2),
    ],
)
def test_forecast_frames_match_wasm(
    weather_preview, tmp_path, timestamp, fahrenheit, clock12, date_style
):
    # Send the same Open-Meteo response and receipt time through both builds.
    received = datetime.fromisoformat(timestamp)
    epoch = int(received.timestamp())
    data = response(received)
    # The display skips the two hours between each pair of forecasts.
    for field in ("temperature_2m", "weather_code", "is_day", "precipitation_probability"):
        data["hourly"][field][2:4] = [None, None]
    data["hourly"]["precipitation_probability"][1:10:3] = [None, 100, 0]
    payload = json.dumps(data)
    record = f"new-york {epoch} {int(fahrenheit)} {int(clock12)} {date_style}\n{payload}"
    subprocess.run([weather_preview], input=record.encode(), cwd=tmp_path, check=True)

    options = {
        "json": payload,
        "received": epoch,
        "fahrenheit": fahrenheit,
        "clock12": clock12,
        "dateStyle": date_style,
    }
    browser = Path(__file__).resolve().parent / "render/browser.mjs"
    result = subprocess.check_output(
        ["node", browser, "--weather"], input=json.dumps(options).encode()
    )
    frames = json.loads(result)
    assert set(frames) == {"weather"}
    native = (tmp_path / "weather.bin").read_bytes()
    assert len(native) == 400 * 300 // 4
    assert base64.b64decode(frames["weather"], validate=True) == native


def test_location_and_preferences(weather):
    run(weather, "preferences", JULY, json.dumps(response(JULY, coordinates=PAPERHAVEN)))


@pytest.mark.parametrize("invalid", [-1, 101, 1.5, None, "10"])
def test_precipitation_is_optional_per_slot(weather, invalid):
    data = response(JULY)
    data["hourly"]["precipitation_probability"][1:14:3] = [0, 100, invalid, 20, 80]
    assert run(weather, "precipitation", JULY, data=data) == "0 100 -1 20 80"


def test_missing_precipitation(weather):
    data = response(JULY)
    data["hourly"]["precipitation_probability"] = [0, 5]
    assert run(weather, "precipitation", JULY, data=data) == "5 -1 -1 -1 -1"
    del data["hourly"]["precipitation_probability"]
    assert run(weather, "precipitation", JULY, data=data) == "-1 -1 -1 -1 -1"


def test_precipitation_units(weather):
    data = response(JULY)
    data["hourly_units"]["precipitation_probability"] = "fraction"
    assert run(weather, "precipitation", JULY, data=data) == "-1 -1 -1 -1 -1"
    del data["hourly_units"]
    assert run(weather, "precipitation", JULY, data=data) == "4 16 28 40 52"


def test_request_crossing_hour(weather):
    # The response begins in the previous hour. Start at the next whole hour after receipt.
    received = datetime.fromisoformat("2026-07-06T12:00-04:00")
    data = response(JULY)
    assert run(weather, "precipitation", received, data=data) == "8 20 32 44 56"


def test_request_crossing_midnight(weather):
    # Hourly readings are still valid, but the previous day's high and low are not.
    received = datetime.fromisoformat("2027-01-01T00:00-05:00")
    yesterday = datetime.fromisoformat("2026-12-31T23:59-05:00")
    run(weather, "reject", received, json.dumps(response(yesterday, coordinates=PAPERHAVEN)))


@pytest.mark.parametrize(
    "failure",
    [
        "truncated",
        "missing",
        "null",
        "short",
        "gap",
        "error",
        "stale",
        "future",
        "unit",
        "high",
        "low",
        "range",
    ],
)
def test_keep_last_success(weather, failure):
    data = response(JULY, coordinates=PAPERHAVEN)
    if failure == "missing":
        del data["current"]["temperature_2m"]
    elif failure == "null":
        data["hourly"]["temperature_2m"][13] = None
    elif failure == "short":
        del data["hourly"]["time"][13:]
    elif failure == "high":
        data["daily"]["temperature_2m_max"] = []
    elif failure == "low":
        data["daily"]["temperature_2m_min"] = [None]
    elif failure == "range":
        data["daily"]["temperature_2m_min"] = [35]
    elif failure == "gap":
        data["hourly"]["time"][4] += 3600
    elif failure == "stale":
        data["current"]["time"] -= 7200
    elif failure == "future":
        data["current"]["time"] += 7200
    elif failure == "unit":
        data["current_units"]["temperature_2m"] = "\xb0F"
    elif failure == "error":
        data = {"error": True, "reason": "Unknown timezone"}
    raw = json.dumps(data)
    run(weather, "reject", JULY, raw[:-1] if failure == "truncated" else raw)


@pytest.mark.parametrize(
    ("received", "expected"),
    [
        ("2026-03-08T01:00-05:00", "Sun 8 March 01:00 03:00 06:00 09:00 12:00 15:00"),
        ("2026-11-01T01:00-04:00", "Sun 1 November 01:00 01:00 04:00 07:00 10:00 13:00"),
        ("2026-12-31T23:59-05:00", "Thu 31 December 23:59 00:00 03:00 06:00 09:00 12:00"),
        ("2040-02-28T23:59-05:00", "Tue 28 February 23:59 00:00 03:00 06:00 09:00 12:00"),
        ("2026-07-06T00:07Z", "Mon 6 July 00:07 01:00 04:00 07:00 10:00 13:00"),
    ],
)
def test_local_hours(weather, received, expected):
    assert run(weather, "clock", datetime.fromisoformat(received)) == expected


@pytest.mark.parametrize(
    ("zone", "west"),
    [
        ("America/New_York", 5),
        ("America/Chicago", 6),
        ("America/Denver", 7),
        ("America/Los_Angeles", 8),
        ("America/Anchorage", 9),
        ("America/Adak", 10),
        ("America/Detroit", 5),
        ("America/Indiana/Knox", 6),
        ("America/Boise", 7),
        ("America/Juneau", 9),
    ],
)
def test_us_transition_hours(weather, zone, west):
    spring = datetime.fromisoformat(f"2026-03-08T01:59-{west:02d}:00")
    fall = datetime.fromisoformat(f"2026-11-01T01:59-{west - 1:02d}:00")
    for received, start in (
        (spring, "Sun 8 March 01:59 03:00 06:00"),
        (fall, "Sun 1 November 01:59 01:00 04:00"),
    ):
        data = response(received, zone=zone)
        assert run(weather, "clock", received, data=data).startswith(start)


@pytest.mark.parametrize(
    ("zone", "offset"),
    [
        ("America/Phoenix", "-07:00"),
        ("Pacific/Honolulu", "-10:00"),
        ("Asia/Kathmandu", "+05:45"),
        ("GMT", "Z"),
    ],
)
def test_fixed_offsets(weather, zone, offset):
    received = datetime.fromisoformat(f"2026-03-08T01:59{offset}")
    data = response(received, zone=zone)
    assert run(weather, "clock", received, data=data) == (
        "Sun 8 March 01:59 02:00 05:00 08:00 11:00 14:00"
    )


def test_europe_and_changed_rules(weather):
    received = datetime.fromisoformat("2026-10-25T01:59+01:00")
    data = response(received, zone="Europe/London")
    assert run(weather, "clock", received, data=data).startswith("Sun 25 October 01:59 01:00 04:00")
    # An offset unlike the built-in one means that the rules have changed since the build.
    data = response(received, zone="America/New_York")
    assert run(weather, "clock", received, data=data).startswith("Sun 25 October 01:59 02:00 05:00")


def test_offline_keeps_preview(tmp_path, monkeypatch):
    out = tmp_path / "frames"
    monkeypatch.setattr(sys, "argv", ["weather.py", "new-york", "--output", str(out)])
    payload = json.dumps(response(JULY)).encode()
    with (
        patch.object(preview, "urlopen", return_value=BytesIO(payload)),
        patch.object(preview.time, "time", return_value=JULY.timestamp()),
    ):
        preview.main()
    saved = {p.name: p.read_bytes() for p in out.iterdir()}
    assert set(saved) == {"weather-light.png", "weather-dark.png", "snapshot.txt"}
    assert saved["snapshot.txt"].endswith(payload)
    with (
        Image.open(out / "weather-light.png") as light,
        Image.open(out / "weather-dark.png") as dark,
    ):
        assert light.size == dark.size == (400, 300)
        assert light.mode == dark.mode == "L"
        levels = bytes((0, 170, 237, 255))
        assert set(light.tobytes()) == set(levels)
        assert light.tobytes().translate(bytes.maketrans(levels, levels[::-1])) == dark.tobytes()
    with (
        patch.object(preview, "urlopen", side_effect=URLError("offline")) as fetch,
        pytest.raises(SystemExit),
    ):
        preview.main()
    fetch.assert_called_once()
    assert saved == {p.name: p.read_bytes() for p in out.iterdir()}
