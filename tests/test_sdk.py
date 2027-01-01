"""Exercise the public Python API against a fragmented USB byte stream."""

import json
import subprocess
import sys
import zlib
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace
from zoneinfo import ZoneInfoNotFoundError

import pytest
import serial
from PIL import Image

from inkpanel import (
    ConnectionError,
    DeviceError,
    InkPanel,
    PanelTimeout,
    ProtocolError,
    display,
    protocol,
    transport,
)

FIXTURES = Path(__file__).parent / "protocol"
SESSION = [
    json.loads(line)
    for line in (FIXTURES / "session.jsonl").read_text(encoding="utf-8").splitlines()
]
# Protocol 1 as later firmware could extend it.
NEWER = json.loads((FIXTURES / "newer.json").read_text(encoding="utf-8"))
HELLO, STATUS, IMAGE = [row["reply"]["result"] for row in SESSION[:3]]
PIXELS = bytes(i % 256 for i in range(30_000))
GRAYS = bytes((0, 170, 237, 255)[(b >> shift) & 3] for b in PIXELS for shift in (6, 4, 2, 0))


def test_offline_schedule_example(tmp_path):
    example = FIXTURES.parents[1] / "examples" / "schedule.py"
    target = tmp_path / "schedule.png"
    subprocess.run([sys.executable, example, "--output", target], cwd=tmp_path, check=True)
    with Image.open(target) as page:
        assert (page.mode, page.size) == ("1", (400, 300))
        assert page.getextrema() == (0, 255)


@pytest.fixture
def usb(monkeypatch):
    replies = {
        "hello": deepcopy(HELLO),
        "status": deepcopy(STATUS),
        "config.get": json.loads((FIXTURES / "config.json").read_text(encoding="utf-8")),
    }
    replies["image.list"] = lambda _: {
        key: replies["config.get"][key] for key in ("revision", "images")
    }
    usb = SimpleNamespace(replies=replies, requests=[], opened=[])

    class Port:
        def __init__(self, **options):
            assert options["baudrate"] == 115200 and options["exclusive"]
            self.buffer = bytearray()

        def open(self):
            assert self.dtr is self.rts is False
            usb.opened.append(self)
            self.closed = False

        def close(self):
            assert self.dtr is self.rts is False
            self.closed = True

        @property
        def in_waiting(self):
            return min(len(self.buffer), 17)

        def read(self, size):
            chunk = self.buffer[:size]
            del self.buffer[:size]
            return bytes(chunk)

        def write(self, data):
            assert not self.closed and data.endswith(b"\n")
            line = data.removeprefix(b"!\n")
            request = json.loads(line)
            assert len(line) <= 3073 and request["v"] == 1 and 1 <= request["id"] <= 2147483647
            assert data.startswith(b"!\n") == (request["op"] == "hello")
            usb.requests.append(request)
            result = replies[request["op"]]
            if callable(result):
                result = result(request)
            if result is None:
                return len(data)  # Write completed, reply lost.
            reply = result if "ok" in result else {"ok": True, "result": result}
            reply = {"v": 1, "id": request["id"], **reply}
            self.buffer.extend(json.dumps(reply, ensure_ascii=False).encode() + b"\r\n")
            return len(data)

    monkeypatch.setattr(serial, "Serial", Port)
    return usb


def test_discovery_only_probes_usb_jtag_and_closes_every_rejected_port(usb, monkeypatch):
    def port(name, vid=0x303A, pid=0x1001):
        return SimpleNamespace(device=name, vid=vid, pid=pid)

    ports = [port("ignored", vid=None), port("other", pid=7)]
    monkeypatch.setattr(transport.list_ports, "comports", lambda: ports)
    with pytest.raises(ConnectionError, match="No InkPanel"):
        InkPanel.auto()
    assert not usb.opened
    ports += [port("B"), port("A"), port("C")]
    usb.replies["hello"] = lambda req: HELLO if usb.opened[-1].port != "C" else {}
    assert InkPanel.ports() == ["A", "B"]
    with pytest.raises(ConnectionError, match="A, B"):
        InkPanel.auto()
    assert all(p.closed for p in usb.opened)
    ports.remove(port("B"))
    with InkPanel.auto() as panel:
        assert panel.port == "A" and not usb.opened[-2].closed
        panel.info()["permissions"].clear()
        assert panel.info() == HELLO
    assert len(usb.opened) == 8 and all(p.closed for p in usb.opened)
    assert all(r["op"] == "hello" for r in usb.requests)


def test_handshake_rejects_inconsistent_permissions(usb):
    usb.replies["hello"]["permissions"].remove("display.show")
    with pytest.raises(ProtocolError):
        InkPanel("fake")
    assert usb.opened[0].closed


def test_display_permission_checked_before_upload(usb):
    hello = usb.replies["hello"]
    hello["capabilities"].remove("push")
    hello["permissions"] = [op for op in hello["permissions"] if not op.startswith("display.")]
    with InkPanel("fake") as panel, pytest.raises(DeviceError, match="unavailable"):
        panel.show(Image.new("1", (400, 300)))
    assert [r["op"] for r in usb.requests] == ["hello"]


def test_redacts_invalid_device_responses_and_distinguishes_push_active(usb):
    with InkPanel("fake") as panel:
        usb.replies["display.refresh"] = {"ok": False, "error": "push_active"}
        with pytest.raises(DeviceError, match="push_active"):
            panel.refresh()
        usb.replies["status"]["network"] = "never-print-this"
        with pytest.raises(ProtocolError) as error:
            panel.status()
        assert "never-print-this" not in str(error.value)
        usb.replies["status"] = {"ok": False, "error": "never-print-this"}
        with pytest.raises(ProtocolError) as error:
            panel.status()
        assert "never-print-this" not in str(error.value)


def test_newer_firmware_with_protocol_1(usb, monkeypatch):
    monkeypatch.setattr("inkpanel.network.time.sleep", lambda _: None)
    jobs = iter([NEWER["job"], NEWER["failed"]])
    usb.replies |= {
        "hello": NEWER["hello"],
        "status": NEWER["status"],
        "config.get": NEWER["config"],
        "display.refresh": NEWER["error"],
        "network.scan": NEWER["job"],
        "network.status": lambda _: next(jobs),
        "config.set": {"saved": True, "revision": 43, "restart": False},
    }
    with InkPanel("fake") as panel:
        assert panel.info() == NEWER["hello"] and panel.status() == NEWER["status"]
        assert panel.config.get() == NEWER["config"]
        assert panel.images.list()[3] == {"slot": 4, "state": "archived"}
        with pytest.raises(DeviceError, match="battery_low") as error:
            panel.refresh()
        assert error.value.code == "battery_low" and error.value.retry_after_ms == 500
        assert panel.network.scan() == NEWER["failed"]
        # Send only the edited fields. Never write back values this client does not know.
        assert panel.config.update({"dark": True})["revision"] == 43
        assert usb.requests[-1]["patch"] == {"dark": True}
        with pytest.raises(ValueError, match="dateStyle"):
            panel.config.update({"dateStyle": 3})
        for event in NEWER["events"]:
            usb.opened[0].buffer.extend(json.dumps(event).encode() + b"\n")
        assert next(panel.monitor()) == {"v": 1, "event": "station"}


def test_shared_session(usb, monkeypatch):
    # Replay at the transport boundary. The higher-level SDK reads a fresh
    # snapshot before operations for which the browser already has one.
    monkeypatch.setattr(transport.secrets, "randbelow", lambda _: 0)
    link = transport.Transport("fake", timeout=1)
    try:
        for row in SESSION:
            op = row["request"]["op"]
            fields = {k: v for k, v in row["request"].items() if k not in {"v", "id", "op"}}
            for event in row.get("events", []):
                usb.opened[0].buffer.extend(json.dumps(event).encode() + b"\n")
            reply = usb.replies[op] = row["reply"]
            if reply["ok"]:
                assert link.request(op, **fields) == reply["result"]
            else:
                with pytest.raises(DeviceError) as exc:
                    link.request(op, **fields)
                assert exc.value.code == reply["error"]
            assert usb.requests[-1] == row["request"]
        assert list(link._events) == [event for row in SESSION for event in row.get("events", [])]
    finally:
        link.close()


def test_fragmented_and_interleaved_replies(usb, monkeypatch):
    monkeypatch.setattr(transport.secrets, "randbelow", lambda _: 0)
    with InkPanel("fake") as panel:
        port = usb.opened[0]
        event = SESSION[1]["events"][0]
        port.buffer.extend(b'\r\n\xff\n{"v":1,"id":0,"ok":false}\n')
        port.buffer.extend(b'{"v":1,"id":1,"ok":true,"result":{}}\n')
        port.buffer.extend(b'{"v":1,"id":0,"id":2,"ok":true,"result":{}}\n')
        port.buffer.extend(b'{"v":1,"event":"private"}\n')
        port.buffer.extend(b'{"v":1,"id":2,"event":"station"}\n')
        port.buffer.extend(b"x" * 5000 + b'{"v":1,"id":2,"ok":true,"result":{}}\n')
        port.buffer.extend(json.dumps(event).encode().ljust(3072) + b"\r\n")
        assert panel.info() == HELLO and panel.status() == STATUS
        assert next(panel.monitor()) == event
        assert usb.requests == [row["request"] for row in SESSION[:2]]
        usb.replies["config.get"]["settings"]["ssid"] = "test-\u65e5"
        assert panel.config.get()["settings"]["ssid"] == "test-\u65e5"


def test_lost_ack_does_not_repeat_a_write_or_expose_arguments(usb):
    usb.replies["config.set"] = None
    with InkPanel("fake", timeout=0.05) as panel:
        with pytest.raises(PanelTimeout, match="config.set") as error:
            panel.config.update({"password": "never-print-this"})
        assert "never-print-this" not in str(error.value)
        assert [r["op"] for r in usb.requests].count("config.set") == 1
        with pytest.raises(ValueError, match="3072"):
            protocol.encode(1, "config.set", {"patch": {"name": "\u65e5" * 1024}})
        with pytest.raises(ProtocolError, match="unconfirmed"):
            protocol.saved({"saved": 1, "revision": 42, "password": "private"})


def test_live_display_target_and_quiet_hours(usb):
    status = usb.replies["status"]
    with InkPanel("fake") as panel:
        for target in (None, "calendar", "builtin", "image4"):
            status.update(activeTarget=target, quiet=True)
            assert panel.status() == status
        status["quiet"] = 1
        with pytest.raises(ProtocolError):
            panel.status()
        status.update(quiet=False, activeTarget="Image 5")
        with pytest.raises(ProtocolError):
            panel.status()


def test_full_schedule_and_event_list_fit_a_single_usb_message(usb):
    settings = usb.replies["config.get"]["settings"]
    settings.update(
        calendarEvents=[{"date": "2028-02-29", "title": '"' * 24, "yearly": False}] * 8,
        ssid='"' * 32,
        name='"' * 63,
        deviceName="a" * 24,
        timezone="America/Argentina/Buenos_Aires",
        latitude=-32.123456,
        longitude=-56.654321,
    )
    settings["schedule"].update(
        mode="schedule",
        entries=[{"at": f"0{i}:30", "target": "calendar"} for i in range(8)],
        rotation=list(protocol.TARGETS),
        quietStart="23:59",
        quietEnd="06:00",
    )
    with InkPanel("fake") as panel:
        assert panel.config.get()["settings"] == settings
    patch = {**settings, "password": '"' * 63, "panel": "calendar"}
    encoded = protocol.encode(1, "config.set", {"revision": 42, "patch": patch})
    assert 2048 < len(encoded.rstrip(b"\n")) <= 3072


def test_protected_reset_and_recovery(usb):
    usb.replies["config.get"]["revision"] = 43
    for row in SESSION[5:7]:
        usb.replies[row["request"]["op"]] = row["reply"]["result"]
    with InkPanel("fake") as panel:
        ticket = panel.prepare_reset()
        assert ticket == {"revision": 43, "reset_id": 12345, "expires_ms": 60000}
        with pytest.raises(ValueError):
            panel.reset(revision=43, confirm=True)
        with pytest.raises(DeviceError, match="unavailable"):
            panel.recover(confirm=12345)
        assert panel.reset(revision=43, confirm=ticket["reset_id"])["saved"]
        assert usb.requests[-1] == {**SESSION[6]["request"], "id": usb.requests[-1]["id"]}

    usb.replies["hello"].update(
        capabilities=["status", "monitor", "recover"],
        permissions=["hello", "status", "config.recover"],
    )
    status = usb.replies["status"]
    status.update(revision=0, saved_revision=0, config_issue="newer")
    usb.replies["config.recover"] = {"restart": True}
    with InkPanel("fake") as panel:
        with pytest.raises(ValueError):
            panel.recover(confirm=121)
        status.update(config_issue="corrupt", reset_id=121, last_error="config_unavailable")
        with pytest.raises(ValueError):
            panel.recover(confirm=122)
        with pytest.raises(DeviceError, match="unavailable"):
            panel.prepare_reset()
        assert panel.recover(confirm=121) == {"restart": True}
    assert [r["op"] for r in usb.requests].count("config.recover") == 1


@pytest.fixture
def upload(usb):
    pixels = bytearray()

    def write(req):
        offset = req["offset"]
        assert req["revision"] == 42 and offset == len(pixels)
        assert req["frame"] == 7 if offset else "frame" not in req
        assert len(req["data"]) == 2 * min(400, 30_000 - offset)
        pixels.extend(bytes.fromhex(req["data"]))
        ack = {"frame": 7, "offset": len(pixels)}
        if len(pixels) == 30_000:
            ack["crc32"] = f"{zlib.crc32(pixels):08x}"
        return ack

    usb.replies["transfer.write"] = write
    usb.replies["display.show"] = {"frame": 7}
    return pixels


@pytest.mark.parametrize("state", ["shown", "skipped", "failed"])
def test_show_waits_for_the_exact_frame_and_never_saves(usb, upload, monkeypatch, state):
    monkeypatch.setattr(display.time, "sleep", lambda _: None)
    states = iter([(0, "idle"), (6, "shown"), (7, "queued"), (7, "refreshing"), (7, state)])

    def status(req):
        frame, stage = next(states)
        return {**STATUS, "push": {"frame": frame, "active": False, "state": stage}}

    usb.replies["status"] = status
    image = Image.frombytes("L", (400, 300), GRAYS)
    with InkPanel("fake") as panel:
        if state == "failed":
            with pytest.raises(DeviceError, match="display_failed"):
                panel.show(image, ttl_s=900)
        else:
            assert panel.show(image, ttl_s=900)["state"] == state
    assert upload == PIXELS
    assert [r["op"] for r in usb.requests] == (
        ["hello", "status"] + ["transfer.write"] * 75 + ["display.show"] + ["status"] * 4
    )
    ack = usb.requests[-5]
    assert ack["frame"] == 7 and ack["revision"] == 42 and ack["ttl_s"] == 900
    assert ack["crc32"] == IMAGE["crc32"]


def test_mono_expands_to_solid_endpoints(usb, upload):
    image = Image.frombytes("1", (400, 300), b"\xa5" * 15_000)
    with InkPanel("fake") as panel:
        panel.show(image, wait=False)
    assert upload == b"\xcc\x33" * 15_000


def test_show_works_without_a_local_timezone_database(usb, upload, monkeypatch):
    def missing_zone(name):
        raise ZoneInfoNotFoundError(name)

    monkeypatch.setattr("inkpanel.config.ZoneInfo", missing_zone)
    usb.replies["config.get"]["settings"]["timezone"] = "America/New_York"
    with InkPanel("fake") as panel:
        assert panel.show(Image.new("1", (400, 300)), wait=False) == {"frame": 7}
    assert len(upload) == 30_000


def test_default_photo_matches_configurator(usb, upload):
    # Full-size opaque input removes differences between resize and alpha-compositing engines.
    rgb = bytes((i * 37 + i // 53) % 256 for i in range(400 * 300 * 3))
    image = Image.frombytes("RGB", (400, 300), rgb)
    image.paste(0, (0, 0, 18, 300))
    image.paste("white", (216, 0, 242, 300))
    script = """
        import fs from "node:fs";
        import {packImage} from "./shared/image-filters.js";
        process.stdout.write(packImage(fs.readFileSync(0), "dither", 128));
    """
    expected = subprocess.check_output(
        ["node", "--input-type=module", "-e", script],
        input=image.convert("RGBA").tobytes(),
        cwd=FIXTURES.parents[1],
    )
    with InkPanel("fake") as panel:
        panel.show(image, wait=False)
    assert upload == expected


def test_path_alpha_fit_no_wait_and_resume(usb, upload, tmp_path):
    path = tmp_path / "square.png"
    picture = Image.new("RGBA", (300, 300), "black")
    picture.putpixel((0, 0), (0, 0, 0, 0))
    picture.save(path)
    usb.replies["display.resume"] = {"frame": 7}
    usb.replies["display.refresh"] = {}
    with InkPanel("fake") as panel:
        for ttl in (True, 0, -1, 1.0, 2147483648):
            with pytest.raises(ValueError, match="ttl_s"):
                panel.show(path, ttl_s=ttl)
        assert panel.show(path, wait=False) == {"frame": 7}
        assert "ttl_s" not in usb.requests[-1]
        assert upload[:13] == b"\xff" * 12 + b"\xfc"
        assert panel.resume() == {}
        usb.replies["status"]["push"] = {"frame": 7, "active": True, "state": "shown"}
        assert panel.resume() == {"frame": 7}
        assert usb.requests[-1]["frame"] == 7
        assert panel.refresh() == {}
        usb.replies["display.refresh"] = {"ok": False, "error": "busy", "retry_after_ms": 500}
        with pytest.raises(DeviceError, match="busy") as error:
            panel.refresh()
        assert error.value.retry_after_ms == 500


@pytest.mark.parametrize("fault", ["frame", "offset", "crc32"])
def test_bad_upload_never_reaches_display_or_flash(usb, upload, fault):
    write = usb.replies["transfer.write"]

    def corrupt(req):
        result = write(req)
        if result["offset"] == 30_000:
            result[fault] = 0
        return result

    usb.replies["transfer.write"] = corrupt
    with InkPanel("fake") as panel, pytest.raises(ProtocolError):
        panel.show(Image.new("1", (400, 300)))
    assert len(upload) == 30_000 and usb.requests[-1]["op"] == "transfer.write"


@pytest.mark.parametrize("show", [True, False])
def test_saved_picture_requires_confirmation_and_keeps_selection_by_default(usb, upload, show):
    config = usb.replies["config.get"]
    image = Image.frombytes("L", (400, 300), GRAYS)
    for op in ("image.save", "image.delete", "config.set"):
        usb.replies[op] = {"revision": 43, "saved": True}
    with InkPanel("fake") as panel:
        assert panel.images.list() == [{"slot": i, "state": "empty"} for i in range(1, 5)]
        config["images"] = ["ready", "empty", "corrupt", "ready"]
        assert panel.images.list() == [
            {"slot": 1, "state": "ready"},
            {"slot": 2, "state": "empty"},
            {"slot": 3, "state": "corrupt"},
            {"slot": 4, "state": "ready"},
        ]
        assert usb.requests[-1]["op"] == "image.list"
        with pytest.raises(ValueError, match="replace"):
            panel.images.save(image, slot=4)
        with pytest.raises(ValueError, match="confirm"):
            panel.images.delete(4, confirm=1)
        assert panel.images.save(image, slot=4, replace=True, show=show)["saved"]
        request = usb.requests[-1]
        assert upload == PIXELS and request["crc32"] == IMAGE["crc32"]
        assert request["op"] == "image.save" and ("patch" in request) == show
        assert request["slot"] == 4 and request["revision"] == 42
        assert panel.images.show(4)["saved"]
        expected = {"panel": "image", "imageSource": "custom", "imageSlot": 4}
        assert usb.requests[-1]["patch"] == expected
        if show:
            assert request["patch"] == usb.requests[-1]["patch"]
        assert panel.images.delete(3, confirm=True)["saved"]
        assert usb.requests[-1]["slot"] == 3 and usb.requests[-1]["revision"] == 42


@pytest.mark.parametrize("action", ["show", "save", "save_show"])
def test_select_picture_stops_rotation_in_the_same_write(usb, upload, action):
    snapshot = usb.replies["config.get"]
    schedule = snapshot["settings"]["schedule"]
    schedule.update(
        mode="rotation", rotation=["image2", "calendar"], quietStart="22:00", quietEnd="06:00"
    )
    expected = {**schedule, "mode": "manual"}
    usb.replies["image.save"] = usb.replies["config.set"] = {"revision": 43, "saved": True}
    with InkPanel("fake") as panel:
        if action == "show":
            snapshot["images"][1] = "ready"
            panel.images.show(2)
        else:
            panel.images.save(Image.new("1", (400, 300)), slot=2, show=action == "save_show")
    writes = [r for r in usb.requests if r["op"] in ("config.set", "image.save")]
    assert len(writes) == 1 and writes[0]["revision"] == 42
    assert sum(r["op"] == "config.get" for r in usb.requests) == (action != "save")
    if action == "save":
        assert "patch" not in writes[0]
    else:
        assert writes[0]["patch"] == {
            "panel": "image",
            "imageSource": "custom",
            "imageSlot": 2,
            "schedule": expected,
        }


def test_selected_picture_resumes_only_the_observed_push_at_the_same_revision(usb):
    snapshot = usb.replies["config.get"]
    snapshot["panel"] = "image"
    snapshot["images"][0] = "ready"
    snapshot["settings"]["imageSource"] = "custom"
    status = usb.replies["status"]
    status["push"] = {"frame": 9, "active": True, "state": "shown"}
    usb.replies["display.resume"] = {"frame": 9}
    with InkPanel("fake") as panel:
        assert panel.images.show(1) == {"saved": False, "revision": 42}
        assert usb.requests[-1]["op"] == "display.resume" and usb.requests[-1]["frame"] == 9
        usb.replies["display.resume"] = {"ok": False, "error": "stale_frame"}
        with pytest.raises(DeviceError, match="stale_frame"):
            panel.images.show(1)
        status["saved_revision"] += 1
        with pytest.raises(DeviceError, match="stale_revision"):
            panel.images.show(1)
        assert usb.requests[-1]["op"] == "status"


@pytest.mark.parametrize("fault", [None, "offset", "frame", "length", "crc", "valid_hex"])
def test_original_picture_download_validates_every_chunk(usb, fault):
    def read(req):
        offset = req["offset"]
        assert req["frame"] == 1
        data = PIXELS[offset : offset + 400].hex()
        chunk = {"frame": 1, "offset": offset, "data": data}
        if fault == "valid_hex" and offset == 7600:
            chunk["data"] = "ff" + data[2:]
        if fault == "length":
            chunk["data"] = data[:-2]
        elif fault in ("offset", "frame"):
            chunk[fault] += 1
        return chunk

    usb.replies["config.get"]["settings"].update(dark=True, rotate180=True)
    usb.replies["config.get"]["images"][2] = "ready"
    usb.replies["image.read"] = dict(IMAGE)
    if fault == "crc":
        usb.replies["image.read"]["crc32"] = "ffffffff"
    usb.replies["transfer.read"] = read
    with InkPanel("fake") as panel:
        if fault:
            with pytest.raises(ProtocolError):
                panel.images.read(3)
        else:
            image = panel.images.read(3)
            assert image.mode == "L" and image.size == (400, 300)
            assert image.tobytes() == GRAYS and usb.requests[-1]["offset"] == 29_600
        request = next(r for r in usb.requests if r["op"] == "image.read")
        assert request["slot"] == 3 and request["revision"] == 42


def test_image_slot_checks_precede_transfer(usb):
    with InkPanel("fake") as panel:
        for invalid in (0, 5, True, 2.0, "1", None):
            with pytest.raises(ValueError):
                panel.images.show(invalid)
            with pytest.raises(ValueError):
                panel.images.read(invalid)
            with pytest.raises(ValueError):
                panel.images.delete(invalid, confirm=True)
            with pytest.raises(ValueError):
                panel.images.save("missing-file", slot=invalid)
    assert [r["op"] for r in usb.requests] == ["hello"]


def test_image_list_validation(usb):
    with InkPanel("fake") as panel:
        for states in ("ready", ["empty"] * 3, ["empty"] * 5, ["Not empty"] * 4):
            usb.replies["config.get"]["images"] = states
            with pytest.raises(ProtocolError):
                panel.config.get()
            with pytest.raises(ProtocolError):
                panel.images.list()
        usb.replies["image.list"] = {"revision": True, "images": ["ready"] * 4}
        with pytest.raises(ProtocolError):
            panel.images.list()


def test_competing_image_write_never_retries_or_changes_selection(usb, upload):
    usb.replies["config.get"]["images"][0] = "ready"
    usb.replies["image.save"] = {"ok": False, "error": "stale_revision"}
    with InkPanel("fake") as panel, pytest.raises(DeviceError, match="stale_revision"):
        panel.images.save(Image.new("1", (400, 300)), slot=2, show=True)
    assert len(upload) == 30_000
    assert [r["op"] for r in usb.requests] == (
        ["hello", "config.get"] + ["transfer.write"] * 75 + ["image.save"]
    )
    request = usb.requests[-1]
    assert request["slot"] == request["patch"]["imageSlot"] == 2
    assert request["revision"] == 42


def test_slot_count_and_list_permission_are_required(usb):
    usb.replies["hello"]["limits"]["slots"] = 1
    with pytest.raises(ProtocolError):
        InkPanel("fake")
    usb.replies["hello"]["limits"]["slots"] = 4
    usb.replies["hello"]["permissions"].remove("image.list")
    with pytest.raises(ProtocolError):
        InkPanel("fake")
