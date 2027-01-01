"""Check civil dates, time zones, countdown behavior and calendar grid bounds."""

import os
import subprocess
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from scripts import zones
from scripts.host import compile_c


@pytest.fixture(scope="module")
def calendar(tmp_path_factory):
    tests = Path(__file__).resolve().parent
    parts = tests.parent / "firmware/components"
    exe = tmp_path_factory.mktemp("calendar") / ("calendar.exe" if os.name == "nt" else "calendar")
    compile_c(
        exe,
        [
            tests / "test_calendar.c",
            parts / "calendar/calendar.c",
            parts / "calendar/render.c",
            parts / "graphics/gray.c",
        ],
        [tests / "display", *(parts / p / "include" for p in ("calendar", "display", "graphics"))],
    )
    return exe


def test_calendar(calendar, tmp_path):
    subprocess.run([calendar], cwd=tmp_path, check=True)


def local_times(exe, samples):
    text = "".join(f"{zone} {int(at.timestamp())}\n" for zone, at in samples)
    lines = subprocess.check_output([exe, "--zones"], input=text, text=True).splitlines()
    return [tuple(map(int, line.split())) for line in lines]


def changes(zone, start, end):
    """Find the first second of each new offset."""
    while start < end:
        after = start + timedelta(days=1)
        if start.astimezone(zone).utcoffset() != after.astimezone(zone).utcoffset():
            low, high = 0, 86400
            while high - low > 1:
                middle = (low + high) // 2
                same = (start + timedelta(seconds=middle)).astimezone(zone).utcoffset()
                if same == start.astimezone(zone).utcoffset():
                    low = middle
                else:
                    high = middle
            yield start + timedelta(seconds=high)
        start = after


def test_every_zone_matches_tzdata(calendar):
    start, end = datetime(2026, 1, 1, tzinfo=UTC), datetime(2030, 1, 1, tzinfo=UTC)
    samples, expected, known = [], [], {}
    for name in zones.names():
        data = zones.zone_file(name).read_bytes()
        if data not in known:
            with zones.zone_file(name).open("rb") as file:
                zone = ZoneInfo.from_file(file)
            instants = [start + timedelta(days=61 * i, hours=i) for i in range(48)]
            for change in changes(zone, start, end):
                instants += [change + timedelta(seconds=s) for s in (-1, 0, 3599, 3600, 7200)]
            known[data] = zone, instants
        zone, instants = known[data]
        for at in instants:
            local = at.astimezone(zone)
            samples.append((name, at))
            day = (local.date() - date(1999, 12, 31)).days
            # The dedicated cases below cover minutes repeated in the fall.
            minute = None if local.fold else local.hour * 60 + local.minute
            expected.append((int(local.utcoffset().total_seconds()), day, minute))
    actual = local_times(calendar, samples)
    assert len(actual) == len(expected) and len(zones.names()) > 550
    wrong = [
        (*sample, want, got)
        for sample, want, got in zip(samples, expected, actual, strict=True)
        if want[:2] != got[:2] or want[2] not in (None, got[2])
    ]
    assert not wrong


def test_havana_keeps_daylight_time_over_winter(calendar):
    instants = ["2026-11-01T04:59", "2026-11-01T05:00", "2027-01-01T06:00"]
    samples = [
        ("America/Havana", datetime.fromisoformat(at).replace(tzinfo=UTC)) for at in instants
    ]
    assert [(offset, minute) for offset, _, minute in local_times(calendar, samples)] == [
        (-4 * 3600, 59),
        (-4 * 3600, 60),
        (-4 * 3600, 120),
    ]


@pytest.mark.parametrize(
    ("zone", "change", "held", "minutes"),
    [
        # The last minute before the clocks go back, and for how long it lasts.
        ("America/New_York", "2026-11-01T06:00", "01:59", 60),
        ("America/Havana", "2027-11-07T05:00", "00:59", 60),
        ("Europe/London", "2026-10-25T01:00", "01:59", 60),
        ("Europe/Berlin", "2026-10-25T01:00", "02:59", 60),
        ("Europe/Dublin", "2026-10-25T01:00", "01:59", 60),
        ("Australia/Sydney", "2027-04-03T16:00", "02:59", 60),
        ("Australia/Lord_Howe", "2027-04-03T15:00", "01:59", 30),
        ("America/Nuuk", "2026-10-25T01:00", "23:59", 60),
        ("Antarctica/Troll", "2026-10-25T01:00", "02:59", 120),
    ],
)
def test_repeated_times_occur_once(calendar, zone, change, held, minutes):
    at = datetime.fromisoformat(change).replace(tzinfo=UTC)
    steps = [timedelta(seconds=s) for s in (-60, 0, minutes * 60 - 1, minutes * 60)]
    result = [row[2] for row in local_times(calendar, [(zone, at + step) for step in steps])]
    hour, minute = map(int, held.split(":"))
    last = hour * 60 + minute
    assert result == [last, last, last, (last + 1) % 1440]


@pytest.mark.parametrize(
    "rule", ["", "EST5EDT", "EST5EDT,J60,J300", "EST5EDT,M3.2.0,M11.1.0/2:00:30"]
)
def test_reject_unsupported_rules(rule):
    with pytest.raises(ValueError, match="Unsupported"):
        zones.parse(rule)
