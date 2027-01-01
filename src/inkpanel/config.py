"""Device settings and Configurator's version 1 preference files."""

import hashlib
import json
import re
from datetime import date
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .exceptions import DeviceError, ProtocolError
from .protocol import TARGETS, code, image_slot, image_states, positive, saved, unique_fields

_MAX_BYTES = 16 * 1024
_LOCATION = {"name", "latitude", "longitude", "timezone"}
_SECRETS = {"password", "apPassword"}
_INTERVALS = (15, 30, 60, 120, 180)


def device_name(value):
    return isinstance(value, str) and re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?", value)


def wifi_text(value, low, high):
    return (
        isinstance(value, str)
        and not re.search(r"[\x00-\x1f\x7f\ud800-\udfff]", value)
        and low <= len(value.encode("utf-8")) <= high
    )


def _zone_text(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_+/-]{1,47}", value)


def _zone(value):
    if not _zone_text(value):
        return False
    try:
        ZoneInfo(value)
    except (ValueError, ZoneInfoNotFoundError):
        return False
    return True


def _event_date(value):
    if not isinstance(value, str) or not re.fullmatch(r"20[0-9]{2}-[0-9]{2}-[0-9]{2}", value):
        return False
    try:
        date.fromisoformat(value)
    except ValueError:
        return False
    return True


def _events(values):
    return (
        isinstance(values, list)
        and len(values) <= 8
        and all(
            isinstance(event, dict)
            and event.keys() == {"date", "title", "yearly"}
            and _event_date(event["date"])
            and isinstance(event["title"], str)
            and re.fullmatch(r"[ -~]{0,24}", event["title"])
            and isinstance(event["yearly"], bool)
            for event in values
        )
    )


def _time(value):
    return isinstance(value, str) and re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", value)


def _schedule(value, known=True):
    """Check a schedule. Saved ones can hold choices from newer firmware."""
    if not isinstance(value, dict) or value.keys() != {
        "mode",
        "zone",
        "entries",
        "rotation",
        "interval",
        "quietStart",
        "quietEnd",
    }:
        return False
    mode = value["mode"]
    entries, rotation = value["entries"], value["rotation"]
    start, end = value["quietStart"], value["quietEnd"]

    def target(item):
        return item in TARGETS if known else code(item)

    if (
        not (mode in ("manual", "schedule", "rotation") if known else code(mode))
        or not (_zone if known else _zone_text)(value["zone"])
        or not (value["interval"] in _INTERVALS if known else _integer(1, 1440)(value["interval"]))
        or not isinstance(entries, list)
        or len(entries) > 8
        or (mode == "schedule" and not entries)
        or not isinstance(rotation, list)
        or (mode == "rotation" and not rotation)
        or not all(target(item) for item in rotation)
        or len(rotation) != len(set(rotation))
        or not (start == end == "" or (_time(start) and _time(end) and start != end))
    ):
        return False
    previous = ""
    for row in entries:
        if (
            not isinstance(row, dict)
            or row.keys() != {"at", "target"}
            or not target(row["target"])
            or not _time(row["at"])
            or row["at"] <= previous
        ):
            return False
        previous = row["at"]
    return True


def _integer(low, high):
    return lambda x: type(x) in (int, float) and low <= x <= high and int(x) == x


def _flag(value):
    return isinstance(value, bool)


# Only these fields can cross the file boundary. Settings come from the device.
_PORTABLE = {
    "deviceName": device_name,
    "panel": lambda x: x in ("weather", "calendar", "image"),
    "schedule": _schedule,
    "imageSource": lambda x: x in ("builtin", "custom"),
    "imageSlot": image_slot,
    "dark": _flag,
    "rotate180": _flag,
    "interval": _integer(15, 180),
    "screenInterval": lambda x: type(x) in (int, float) and x in (0, *_INTERVALS),
    "dateStyle": _integer(0, 2),
    "fahrenheit": _flag,
    "clock12": _flag,
    "name": lambda x: isinstance(x, str) and re.fullmatch(r"[ -~]{1,63}", x) and x.strip(),
    "latitude": lambda x: type(x) in (int, float) and -90 <= x <= 90,
    "longitude": lambda x: type(x) in (int, float) and -180 <= x <= 180,
    "timezone": _zone,
    "calendarZone": _zone,
    "mondayStart": _flag,
    "calendarEvents": _events,
}
_WIFI = {
    "ssid": lambda x: wifi_text(x, 0, 32),
    "open": _flag,
    "password": lambda x: x == "" or wifi_text(x, 8, 63),
}
_SETTINGS = {
    **_PORTABLE,
    **_WIFI,
    "lanSetup": _flag,
    "apPassword": lambda x: (
        isinstance(x, str) and (not x or re.fullmatch(r"[a-zA-Z0-9]{10,12}", x))
    ),
}
# Newer firmware can offer more choices, and zones missing from the host's
# database. Check for supported values on input only.
_SNAPSHOT = {
    **{key: check for key, check in _SETTINGS.items() if key not in _SECRETS},
    "panel": code,
    "schedule": lambda x: _schedule(x, known=False),
    "imageSource": code,
    "interval": _integer(1, 1440),
    "screenInterval": _integer(0, 1440),
    "dateStyle": _integer(0, 255),
    "timezone": _zone_text,
    "calendarZone": _zone_text,
}


def _validate(values, fields):
    if not isinstance(values, dict) or not values or values.keys() - fields.keys():
        raise ValueError("Missing or unsupported settings.")
    for key, value in values.items():
        if not fields[key](value):
            raise ValueError(f"Invalid {key} setting.")


def _check_panel_network(values):
    schedule = values["schedule"]
    if schedule["mode"] == "schedule":
        needs_wifi = True
    elif schedule["mode"] == "rotation":
        needs_wifi = all(target in ("weather", "calendar") for target in schedule["rotation"])
    else:
        needs_wifi = values["panel"] != "image"
    if not values["ssid"] and (needs_wifi or schedule["quietStart"]):
        raise ValueError("Save a Wi-Fi network for weather or time sync.")


def check_wifi(stored, patch):
    if patch:
        _validate(patch, _WIFI)
    ssid = patch.get("ssid", stored["ssid"])
    if not ssid:
        raise ValueError("Enter a Wi-Fi network name.")
    if patch.get("password"):
        if patch.get("open"):
            raise ValueError("An open network cannot use a password.")
    elif not patch.get("open") and (ssid != stored["ssid"] or (stored["open"] and "open" in patch)):
        raise ValueError("Enter a Wi-Fi password or explicitly select an open network.")


def _read_file(path):
    with Path(path).open("rb") as stream:
        data = stream.read(_MAX_BYTES + 1)
    if len(data) > _MAX_BYTES:
        raise ValueError("Choose a preferences file up to 16 KiB.")
    try:
        file = json.loads(data.decode("utf-8-sig"), object_pairs_hook=unique_fields)
    except (UnicodeError, json.JSONDecodeError, RecursionError):
        raise ValueError("Invalid UTF-8 JSON file.") from None
    if (
        not isinstance(file, dict)
        or file.keys() != {"format", "version", "preferences"}
        or file["format"] != "inkpanel"
        or not _integer(1, 1)(file["version"])
    ):
        raise ValueError("Choose an InkPanel preferences file (version 1).")
    _validate(file["preferences"], _PORTABLE)
    return file["preferences"], data


def _confirmation(revision, data):
    # Bind a preview to the exact bytes parsed, even across separate CLI invocations.
    digest = hashlib.sha256(revision.to_bytes(4, "big") + data).hexdigest()
    return f"{revision}-{digest[:16]}"


def _values(snapshot):
    return {**snapshot["settings"], "panel": snapshot["panel"]}


def _diff(snapshot, patch):
    current = _values(snapshot)
    return {
        key: value
        for key, value in patch.items()
        if value != current.get(key) and not (key in _SECRETS and value == "")
    }


class ConfigConflict(DeviceError):
    """Review the differing keys against the latest revision before saving."""

    def __init__(self, snapshot, patch):
        super().__init__("stale_revision")
        self.revision = snapshot["revision"]
        self.changes = tuple(_diff(snapshot, patch))


class Config:
    def __init__(self, panel):
        self._panel = panel

    def get(self) -> dict:
        """Read the revision, panel, image slot states and redacted settings."""
        snapshot = self._panel._request("config.get")
        try:
            values = _values(snapshot)
            if (
                not positive(snapshot["revision"])
                or not image_states(snapshot["images"])
                or values.keys() & _SECRETS
            ):
                raise ValueError
            _validate({key: values[key] for key in _SNAPSHOT}, _SNAPSHOT)
        except (ValueError, KeyError, TypeError):
            raise ProtocolError("Invalid configuration snapshot.") from None
        return snapshot

    def export(self, path, *, include_location=False, include_name=False, replace=False) -> None:
        """Write portable preferences. Use replace=True to overwrite an existing file."""
        current = _values(self.get())
        preferences = {
            key: current[key]
            for key in _PORTABLE
            if (key != "deviceName" or include_name is True)
            and (key not in _LOCATION or include_location is True)
        }
        _validate(preferences, _PORTABLE)
        file = {"format": "inkpanel", "version": 1, "preferences": preferences}
        mode = "w" if replace is True else "x"
        with Path(path).open(mode, encoding="utf-8", newline="\n") as out:
            out.write(json.dumps(file, indent=2) + "\n")

    def load(self, path, *, confirm: str | None = None) -> dict:
        """Preview changes. Pass confirm=preview["confirm"] to apply the reviewed file."""
        patch, data = _read_file(path)
        expected = None
        if confirm is not None:
            match = isinstance(confirm, str) and re.match(r"([1-9][0-9]{0,9})-", confirm)
            expected = int(match[1]) if match else None
            if not positive(expected) or confirm != _confirmation(expected, data):
                raise ValueError("Run a fresh preview and use its confirm value.")
        snapshot = self._review(patch, expected)
        result, changes = self._apply(snapshot, patch, write=confirm is not None)
        if confirm is None and changes:
            result["confirm"] = _confirmation(snapshot["revision"], data)
        return {**result, "changes": changes}

    def update(self, patch: dict, *, revision: int | None = None, confirm_lan=False) -> dict:
        """Save changed fields, optionally requiring a previously read revision."""
        _validate(patch, _SETTINGS)
        snapshot = self._review(patch, revision)
        result, _ = self._apply(snapshot, patch, write=True, confirm_lan=confirm_lan)
        return result

    def _review(self, patch, expected):
        if expected is not None and not positive(expected):
            raise ValueError("Use the revision from the latest preview or read.")
        snapshot = self.get()
        if expected is not None and expected != snapshot["revision"]:
            raise ConfigConflict(snapshot, patch)
        return snapshot

    def _apply(self, snapshot, patch, *, write, confirm_lan=False):
        revision = snapshot["revision"]
        current = _values(snapshot)
        merged = current | patch
        _check_panel_network(merged)
        if (
            merged["schedule"]["mode"] == "manual"
            and merged["panel"] == "image"
            and merged["imageSource"] == "custom"
            and snapshot["images"][merged["imageSlot"] - 1] != "ready"
        ):
            raise ValueError("Choose a slot with a saved image or use the built-in landscape.")
        changes = _diff(snapshot, patch)
        if patch.keys() & _WIFI.keys():
            check_wifi(current, {key: patch[key] for key in patch.keys() & _WIFI.keys()})
        if changes.keys() & _WIFI.keys():
            if patch.get("lanSetup"):
                raise ValueError("Save Wi-Fi changes before enabling local management.")
            if "ssid" in changes and patch.get("open"):
                changes["open"] = True
        if changes.get("lanSetup"):
            if not current["ssid"] or current["open"]:
                raise ValueError("Local management needs a password-protected network.")
            if confirm_lan is not True:
                raise ValueError(
                    "Anyone on this network can change display settings, preview saved pictures "
                    "and add photos to empty slots. "
                    "Use confirm_lan=True on a trusted network."
                )
        if not changes or not write:
            return {"revision": revision, "saved": False}, changes
        try:
            result = self._panel._request("config.set", revision=revision, patch=changes)
        except DeviceError as error:
            if error.code != "stale_revision":
                raise
            raise ConfigConflict(self.get(), patch) from error
        return saved(result), changes
