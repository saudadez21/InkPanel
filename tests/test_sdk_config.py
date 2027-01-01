"""Configurator files, concurrent edits and asynchronous network jobs."""

import json
import subprocess
from pathlib import Path
from unittest.mock import Mock, call

import pytest

from inkpanel import ConfigConflict, DeviceError, PanelTimeout, ProtocolError
from inkpanel.config import Config
from inkpanel.network import Management, Network

PROTOCOL = Path(__file__).parent / "protocol"


@pytest.fixture
def snapshot():
    return json.loads((PROTOCOL / "config.json").read_text(encoding="utf-8"))


@pytest.fixture
def panel(snapshot):
    device = Mock()
    device._request.return_value = snapshot
    device.config = Config(device)
    device.network = Network(device)
    device.management = Management(device)
    return device


def _file(preferences):
    return json.dumps({"format": "inkpanel", "version": 1, "preferences": preferences}).encode()


@pytest.mark.parametrize("include", [False, True])
def test_configurator_round_trip(panel, snapshot, tmp_path, include):
    path = tmp_path / "preferences.json"
    panel.config.export(path, include_location=include, include_name=include)
    fields = json.loads(path.read_bytes())["preferences"]
    assert fields["imageSlot"] == 1
    assert fields["calendarZone"] == "America/New_York"
    assert fields["mondayStart"] is False
    assert fields["calendarEvents"][0]["title"] == 'Launch: "A"'
    assert fields["schedule"] == snapshot["settings"]["schedule"]
    assert not fields.keys() & {"ssid", "open", "lanSetup", "revision", "images"}
    for key in ("deviceName", "latitude", "longitude", "name", "timezone"):
        assert (key in fields) is include

    # Exercise both directions against the actual browser implementation.
    script = """
        import fs from "node:fs";
        import {parsePreferences, exportPreferences} from "./site/src/configure/preferences.ts";
        const draft = parsePreferences(fs.readFileSync(0, "utf8"));
        draft.panel = "calendar";
        draft.imageSlot = 4;
        draft.screenInterval = 60;
        draft.mondayStart = true;
        draft.calendarEvents.push({date: "2029-09-04", title: "School", yearly: false});
        Object.assign(draft.schedule, {
            mode: "schedule",
            entries: [{at: "06:30", target: "calendar"}, {at: "18:00", target: "image4"}],
            rotation: ["builtin", "weather"], quietStart: "23:00", quietEnd: "06:00"
        });
        draft.dark = true;
        draft.lanSetup = true;
        process.stdout.write(exportPreferences(draft, true, true));
    """
    path.write_bytes(
        subprocess.check_output(
            ["node", "--input-type=module", "-e", script],
            input=path.read_bytes(),
            cwd=PROTOCOL.parents[1],
        )
    )
    preview = panel.config.load(path)
    changes = {
        "dark": True,
        "panel": "calendar",
        "imageSlot": 4,
        "screenInterval": 60,
        "mondayStart": True,
        "schedule": {
            **fields["schedule"],
            "mode": "schedule",
            "entries": [{"at": "06:30", "target": "calendar"}, {"at": "18:00", "target": "image4"}],
            "rotation": ["builtin", "weather"],
            "quietStart": "23:00",
            "quietEnd": "06:00",
        },
        "calendarEvents": [
            *fields["calendarEvents"],
            {"date": "2029-09-04", "title": "School", "yearly": False},
        ],
    }
    assert preview["revision"] == 42 and not preview["saved"]
    assert preview["changes"] == changes
    assert isinstance(preview["confirm"], str)
    assert panel._request.call_args_list == [call("config.get")] * 2
    panel._request.side_effect = [snapshot, {"saved": True, "revision": 43}]
    # Two invocations of the CLI use different SDK sessions.
    assert Config(panel).load(path, confirm=preview["confirm"]) == {
        "revision": 43,
        "saved": True,
        "changes": changes,
    }
    panel._request.assert_called_with("config.set", revision=42, patch=changes)


def test_export_rejects_unrestorable_preferences_before_replacing_backup(panel, tmp_path):
    panel._request.return_value = json.loads((PROTOCOL / "newer.json").read_bytes())["config"]
    path = tmp_path / "preferences.json"
    path.write_bytes(b"existing backup")
    with pytest.raises(ValueError, match="Invalid panel setting"):
        panel.config.export(path, replace=True)
    assert path.read_bytes() == b"existing backup"


def test_export_preserves_existing_backup_by_default(panel, tmp_path):
    path = tmp_path / "backup.json"
    original = _file({"interval": 15})
    path.write_bytes(original)
    with pytest.raises(FileExistsError):
        panel.config.export(path)
    assert path.read_bytes() == original
    panel.config.export(path, replace=True)
    assert json.loads(path.read_bytes())["preferences"]["interval"] == 30


@pytest.mark.parametrize("confirm", [42, "42", "9999999999-0123456789abcdef"])
def test_load_rejects_unbound_confirmation(panel, snapshot, tmp_path, confirm):
    path = tmp_path / "draft.json"
    path.write_bytes(_file({"calendarEvents": []}))
    panel._request.side_effect = [snapshot, {"saved": True, "revision": 43}]
    with pytest.raises(ValueError, match="preview"):
        panel.config.load(path, confirm=confirm)
    panel._request.assert_not_called()


def test_edited_file_needs_new_preview_even_for_same_keys(panel, tmp_path):
    path = tmp_path / "draft.json"
    path.write_bytes(_file({"interval": 15}))
    preview = panel.config.load(path)
    path.write_bytes(_file({"interval": 60}))
    with pytest.raises(ValueError, match="preview"):
        Config(panel).load(path, confirm=preview["confirm"])
    panel._request.assert_called_once_with("config.get")
    assert panel.config.load(path)["confirm"] != preview["confirm"]


@pytest.mark.parametrize(
    "data",
    [
        b"\xff",
        b"[]",
        b"{}",
        _file({}),
        _file([]),
        _file({"dark": True}).replace(b'"version": 1', b'"version": true'),
        _file({"dark": True}).replace(b'"version": 1', b'"version": 2'),
        _file({"dark": True}).replace(b'"version"', b'"version":1,"version"'),
        _file({"dark": True}).replace(b'"dark"', b'"\\u0064ark":false,"dark"'),
        _file({"dark": True}).replace(b'"version"', b'"unknown":"hidden","version"'),
        _file({"ssid": "hidden"}),
        _file({"password": "hidden"}),
        _file({"apPassword": "hidden"}),
        _file({"lanSetup": False}),
        _file({"futureOption": "hidden"}),
        _file({"dark": 0}),
        _file({"dateStyle": 3}),
        _file({"imageSlot": 0}),
        _file({"imageSlot": 5}),
        _file({"imageSlot": True}),
        _file({"images": ["ready"] * 4}),
        _file({"interval": 12}),
        _file({"interval": True}),
        _file({"calendarZone": "Europe/Nowhere"}),
        _file({"mondayStart": "Monday"}),
        _file({"mondayStart": 0}),
        _file({"timezone": "Not/AZone"}),
        _file({"calendarEvents": [{"date": "2027-02-29", "title": "", "yearly": False}]}),
        _file({"calendarEvents": [{"date": "2027-02-28", "title": "\u2600", "yearly": True}]}),
        _file({"latitude": float("nan")}),
        _file({"name": " "}),
        _file({"deviceName": "-desk"}),
        _file({"dark": True}).ljust(16383) + "\u20ac".encode(),
    ],
)
def test_untrusted_files_fail_before_usb(panel, tmp_path, data):
    path = tmp_path / "invalid.json"
    path.write_bytes(data)
    with pytest.raises(ValueError) as error:
        panel.config.load(path)
    assert "hidden" not in str(error.value)
    panel._request.assert_not_called()


@pytest.mark.parametrize(
    "change",
    [
        {"password": "hidden"},
        {"mode": "other"},
        {"zone": "Europe/Nowhere"},
        {"mode": "schedule", "entries": []},
        {"entries": [{"at": "9:00", "target": "builtin"}]},
        {"entries": [{"at": "24:00", "target": "weather"}]},
        {"entries": [{"at": "08:60", "target": "weather"}]},
        {"entries": [{"at": "08:30", "target": "image"}]},
        {"entries": [{"at": "08:30", "target": "image2", "password": "hidden"}]},
        {"entries": [{"at": "08:30", "target": "image2"}] * 2},
        {"entries": [{"at": "18:30", "target": "image2"}, {"at": "08:30", "target": "image1"}]},
        {"entries": [{"at": f"0{i}:30", "target": "image2"} for i in range(9)]},
        {"mode": "rotation", "rotation": []},
        {"rotation": ["image1", "image1"]},
        {"rotation": ["image5"]},
        {"rotation": [{}]},
        {"interval": 45},
        {"quietStart": "23:30"},
        {"quietStart": "20:30", "quietEnd": "20:30"},
    ],
)
def test_invalid_schedule_fails_before_usb(panel, snapshot, tmp_path, change):
    schedule = snapshot["settings"]["schedule"] | change
    path = tmp_path / "invalid.json"
    path.write_bytes(_file({"schedule": schedule}))
    with pytest.raises(ValueError, match="schedule"):
        panel.config.load(path)
    with pytest.raises(ValueError, match="schedule"):
        panel.config.update({"schedule": schedule})
    panel._request.assert_not_called()


def test_schedule_edit_merges_with_device_settings(panel, snapshot):
    snapshot["panel"] = "image"
    snapshot["settings"]["ssid"] = ""
    schedule = snapshot["settings"]["schedule"]
    for patch in (
        {"panel": "weather"},
        {"panel": "calendar"},
        {
            "schedule": {
                **schedule,
                "mode": "schedule",
                "entries": [{"at": "00:00", "target": "builtin"}],
            }
        },
        {"schedule": {**schedule, "mode": "rotation", "rotation": ["calendar", "weather"]}},
        {"schedule": {**schedule, "quietStart": "22:00", "quietEnd": "06:00"}},
    ):
        with pytest.raises(ValueError, match="Wi-Fi"):
            panel.config.update(patch)
    with pytest.raises(ValueError, match="schedule"):
        panel.config.update({"schedule": {"mode": "rotation"}})
    rotation = {**schedule, "mode": "rotation", "rotation": ["image1", "weather", "builtin"]}
    patch = {"schedule": rotation, "imageSource": "custom"}
    panel._request.side_effect = [snapshot, {"revision": 43, "saved": True}]
    panel.config.update(patch, revision=42)
    panel._request.assert_called_with("config.set", revision=42, patch=patch)


def test_panel_preferences_leave_rotation_active(panel, snapshot):
    snapshot["settings"]["schedule"].update(mode="rotation", rotation=["image1", "builtin"])
    panel._request.side_effect = [snapshot, {"revision": 43, "saved": True}]
    panel.config.update({"panel": "image"})
    panel._request.assert_called_with("config.set", revision=42, patch={"panel": "image"})


def test_calendar_uses_its_own_zone_in_rotation(panel, snapshot):
    assert snapshot["settings"]["timezone"] != snapshot["settings"]["calendarZone"]
    rotation = {
        **snapshot["settings"]["schedule"],
        "mode": "rotation",
        "rotation": ["weather", "calendar"],
    }
    patch = {"schedule": rotation, "calendarZone": "Asia/Tokyo"}
    panel._request.side_effect = [snapshot, {"revision": 43, "saved": True}]
    assert panel.config.update(patch)["saved"]
    panel._request.assert_called_with("config.set", revision=42, patch=patch)


def test_preview_must_match_live_revision(panel, snapshot, tmp_path):
    path = tmp_path / "file.json"
    path.write_bytes(_file({"dark": True}).ljust(16384))
    preview = panel.config.load(path)
    snapshot["revision"] += 1
    with pytest.raises(ValueError):
        panel.config.load(path, confirm=True)
    with pytest.raises(ConfigConflict) as conflict:
        panel.config.load(path, confirm=preview["confirm"])
    assert conflict.value.revision == 43 and conflict.value.changes == ("dark",)
    assert panel._request.call_args_list == [call("config.get")] * 2


def test_config_load_requires_the_target_slot_to_be_ready(panel, snapshot, tmp_path):
    path = tmp_path / "photo.json"
    patch = {"panel": "image", "imageSource": "custom", "imageSlot": 4}
    path.write_bytes(_file(patch))
    snapshot["images"][0] = "ready"
    with pytest.raises(ValueError, match="slot"):
        panel.config.load(path)
    snapshot["images"][3] = "ready"
    assert panel.config.load(path)["changes"] == patch
    snapshot["settings"]["imageSlot"] = 4
    panel._request.side_effect = [snapshot, {"revision": 43, "saved": True}]
    panel.config.update({"panel": "image", "imageSource": "custom"})
    panel._request.assert_called_with(
        "config.set", revision=42, patch={"panel": "image", "imageSource": "custom"}
    )


def test_conflict_during_write_refreshes_without_retry(panel, snapshot):
    panel._request.side_effect = [
        snapshot,
        DeviceError("stale_revision"),
        {**snapshot, "revision": 43},
    ]
    with pytest.raises(ConfigConflict) as conflict:
        panel.config.update({"password": "demo-only", "interval": 30}, revision=42)
    assert conflict.value.changes == ("password",)
    assert "demo-only" not in str(conflict.value)
    assert panel._request.call_args_list == [
        call("config.get"),
        call("config.set", revision=42, patch={"password": "demo-only"}),
        call("config.get"),
    ]


def test_no_op_and_lost_ack_never_replayed(panel, snapshot):
    assert panel.config.update({"dark": False, "password": ""}) == {"saved": False, "revision": 42}
    panel._request.assert_called_once_with("config.get")
    panel._request.side_effect = [snapshot, PanelTimeout()]
    with pytest.raises(PanelTimeout):
        panel.config.update({"dark": True})
    assert panel._request.call_count == 3


@pytest.mark.parametrize(
    "patch",
    [
        {"panel": "calendar", "unknown": True},
        {"panel": "image", "imageSource": "custom"},
        {"calendarEvents": [{}]},
        {"calendarEvents": [{"date": "2028-02-29", "title": "Leap", "yearly": 1}]},
        {"calendarEvents": [{"date": "2028-02-29", "title": "", "yearly": True}] * 9},
        {"calendarEvents": [{"date": "", "title": "", "yearly": True}]},
        {"calendarEvents": [{"date": "2028-02-29", "title": "", "yearly": True, "tag": 2}]},
        {"mondayStart": 1},
        {"screenInterval": 20},
        {"screenInterval": False},
        {"ssid": "Other"},
        {"ssid": "\u2600" * 11, "open": True},
        {"password": "short"},
        {"open": True, "password": "demo-only"},
        {"open": True, "lanSetup": True},
        {"lanSetup": True},
    ],
)
def test_validate_merged_settings_before_write(panel, patch):
    with pytest.raises(ValueError):
        panel.config.update(patch)
    assert not any(args[0][0] == "config.set" for args in panel._request.call_args_list)


def test_lan_opt_in_and_wifi_change(panel, snapshot):
    panel._request.side_effect = [snapshot, {"saved": True, "revision": 43}]
    panel.config.update({"lanSetup": True, "deviceName": "kitchen"}, confirm_lan=True)
    panel._request.assert_called_with(
        "config.set", revision=42, patch={"lanSetup": True, "deviceName": "kitchen"}
    )
    snapshot["settings"]["lanSetup"] = True
    panel._request.side_effect = [snapshot, {"saved": True, "revision": 43}]
    panel.config.update({"ssid": "Other", "open": True})
    panel._request.assert_called_with(
        "config.set", revision=42, patch={"ssid": "Other", "open": True}
    )
    panel._request.side_effect = [snapshot, {"saved": True, "revision": 43}]
    panel.config.update({"password": "test-password"})
    panel._request.assert_called_with(
        "config.set", revision=42, patch={"password": "test-password"}
    )


def test_unsafe_snapshot_cannot_escape(panel, snapshot):
    snapshot["settings"]["password"] = "hidden"
    with pytest.raises(ProtocolError) as error:
        panel.config.get()
    assert "hidden" not in str(error.value)


def test_snapshot_checks_timezone_characters_without_a_local_lookup(panel, snapshot):
    snapshot["settings"]["timezone"] = snapshot["settings"]["calendarZone"] = "Unknown/Zone"
    assert panel.config.get() == snapshot
    for key in ("timezone", "calendarZone"):
        with pytest.raises(ValueError, match=key):
            panel.config.update({key: "Unknown/Zone"})
    snapshot["settings"]["timezone"] = "America/New York"
    with pytest.raises(ProtocolError):
        panel.config.get()


def test_network_session(panel, snapshot, monkeypatch):
    rows = [json.loads(line) for line in (PROTOCOL / "session.jsonl").read_text().splitlines()]
    results = {
        row["request"]["op"]: row["reply"]["result"]
        for row in rows
        if row["reply"]["ok"] and row["request"]["op"].startswith("network.")
    }
    scan, done = results["network.scan"], results["network.status"]
    check, cancel = results["network.test"], results["network.cancel"]
    snapshot["settings"]["ssid"] = "Other"
    panel._request.side_effect = [scan, done, snapshot, check, check, cancel]
    monkeypatch.setattr("inkpanel.network.time.sleep", lambda _: None)
    assert panel.network.scan() == done
    job = panel.network.check("Example", open=True, wait=False)["job"]
    assert panel.network.cancel(job) == cancel
    assert panel._request.call_args_list == [
        call("network.scan"),
        call("network.status", job=1),
        call("config.get"),
        call("network.test", revision=42, patch={"ssid": "Example", "open": True}),
        call("network.cancel", job=2),
        call("network.status", job=2),
    ]


def test_check_saved_wifi_and_bad_job(panel, snapshot):
    done = {
        "job": 3,
        "stage": "done",
        "ip": "192.0.2.1",
        "rssi": -50,
        "elapsed_ms": 24,
        "error": None,
    }
    panel._request.side_effect = [snapshot, done, done, {**done, "ssids": []}]
    assert panel.network.check() == done
    panel._request.assert_called_with("network.test", revision=42, patch={})
    with pytest.raises(ProtocolError):
        panel.network.status(4)
    with pytest.raises(ProtocolError):
        panel.network.status(3)


def test_management_validates_address(panel):
    result = {
        "enabled": True,
        "active": True,
        "ip": "192.0.2.1",
        "hostname": "desk.local",
        "mdns": False,
    }
    panel._request.side_effect = [result, {**result, "ip": None}]
    assert panel.management.status() == result
    panel._request.assert_called_once_with("management.status")
    with pytest.raises(ProtocolError):
        panel.management.status()
