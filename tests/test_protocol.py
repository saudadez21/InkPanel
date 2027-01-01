"""Exercise the same byte stream parser that runs on the panel."""

import json
import os
import subprocess
import zlib
from pathlib import Path

import pytest

from scripts.host import compile_c

HELLO = b'{"v":1,"id":1,"op":"hello"}'
STATUS = b'{"v":1,"id":2,"op":"status"}'
PIXELS = bytes(i & 255 for i in range(30_000))
CHECKSUM = f"{zlib.crc32(PIXELS):08x}"


@pytest.fixture(scope="module")
def protocol(tmp_path_factory):
    tests = Path(__file__).resolve().parent
    component = tests.parent / "firmware/components/protocol"
    exe = tmp_path_factory.mktemp("protocol") / ("protocol.exe" if os.name == "nt" else "protocol")
    store = component.parent / "image_store"
    fields = component.parent / "json_fields"
    compile_c(
        exe,
        [
            component / "protocol.c",
            tests / "test_protocol.c",
            store / "crc32.c",
            fields / "json_fields.c",
        ],
        [component / "include", store / "include", fields / "include"],
    )

    def feed(data, *args):
        lines = subprocess.check_output([exe, *args], input=data).splitlines()
        assert all(0 < len(line) <= 3072 for line in lines)
        return [json.loads(line) for line in lines]

    return feed


def error(code, request_id=0):
    return {"v": 1, "id": request_id, "ok": False, "error": code}


def session():
    path = Path(__file__).parent / "protocol/session.jsonl"
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


def test_shared_session(protocol):
    examples = session()
    stream = b"".join(
        json.dumps(row["request"], separators=(",", ":")).encode() + b"\n" for row in examples
    )
    expected = [line for row in examples for line in [*row.get("events", []), row["reply"]]]
    assert protocol(stream, "session") == expected


def test_stream_and_handshake(protocol):
    # Send one byte at a time, two complete frames followed by a partial frame.
    hello, status = protocol(b"\r\n" + HELLO + b"\r\n\n" + STATUS + b"\n" + HELLO[:-1])
    assert [hello, status] == [row["reply"] for row in session()[:2]]


def test_status_measurements(protocol):
    (reply,) = protocol(b' {"op" : "status", "id":\t2147483647, "v": 1} \r\n', "weather_failed")
    assert reply["id"] == 2147483647
    assert reply["result"] == {
        "uptime_ms": 12345678901,
        "mode": "normal",
        "activeTarget": None,
        "quiet": False,
        "network": "online",
        "ip": "192.0.2.10",
        "has_ip": True,
        "time_synced": True,
        "weather": "failed",
        "weather_age_s": 5000000000,
        "weather_last_s": 1798502400,
        "weather_error": "weather_http",
        "display": "ready",
        "refresh": "partial",
        "push": {"frame": 0, "active": False, "state": "idle"},
        "busy_ms": 487,
        "last_error": "weather_failed",
        "min_heap": 32000,
        "largest_block": 16000,
        "usb_stack": 2560,
        "main_stack": 3200,
        "forecast_stack": 1200,
        "revision": 41,
        "saved_revision": 42,
        "apply": "shown",
        "config_issue": None,
        "reset_id": 0,
        "tx_dropped": 0,
    }
    assert protocol(STATUS + b"\n", '"injected"') == [error("internal_error", 2)]


def test_reset_requires_corruption_and_current_confirmation(protocol):
    reset = b'{"v":1,"id":3,"op":"config.recover","confirm":121}\n'
    assert protocol(reset) == [error("unavailable", 3)]
    assert protocol(reset, "newer") == [error("unavailable", 3)]
    assert protocol(reset.replace(b"121", b"122"), "corrupt") == [error("unavailable", 3)]
    for malformed in [
        reset.replace(b',"confirm":121', b""),
        reset.replace(b"121", b"0"),
        reset.replace(b"config.recover", b"config.set"),
        reset.replace(b"121", b'121,"confirm":121'),
    ]:
        assert protocol(malformed, "corrupt") == [error("invalid_request")]
    before, ack, after, repeat = protocol(
        STATUS + b"\n" + reset + STATUS + b"\n" + reset, "corrupt"
    )
    assert before["result"]["reset_id"] == 121 and before["result"]["config_issue"] == "corrupt"
    assert ack["result"] == {"restart": True}
    assert after["result"]["reset_id"] == 0 and after["result"]["config_issue"] == "restart"
    assert repeat == error("unavailable", 3)


def test_limits_and_resynchronization(protocol):
    exact = HELLO.ljust(3072)
    data = b"\r\n".join([exact, exact + b" ", b"x" * 70000 + STATUS, HELLO, b""])
    first, too_long, flood, recovered = protocol(data)
    assert first["ok"] and first == recovered
    assert too_long == flood == error("line_too_long")


def test_version_and_operation(protocol):
    messages = [
        b'{"id":9,"v":2,"op":"hello"}',
        b'{"op":"set_password","v":1,"id":10}',
        b'{"op":"Hello","id":11,"v":1}',
    ]
    assert protocol(b"\n".join([*messages, b""])) == [
        error("unsupported_version", 9),
        error("unknown_operation", 10),
        error("unknown_operation", 11),
    ]


def test_bad_requests_and_recovery(protocol):
    invalid = [
        b"inkpanel: connected",
        b"{}",
        b"[" + HELLO + b"]",
        HELLO + b"\0" + STATUS,
        HELLO + HELLO,
        HELLO[:-1],
        HELLO[:-1] + b',"password":"private"}',
        HELLO.replace(b"hello", b"hello\\u0000"),
        HELLO.replace(b"hello", b"\xff"),
        HELLO.replace(b"hello", b""),
        b'{"id":1,"v":1,"op":"hello",}',
        b'{"id":1,"v":1,"op":"hello","id":2}',
        b'{"v":1,"v":2,"op":"hello"}',
        b'{"v":1,"id":1,"x":"status"}',
        b'{"v":1,"id":1,"op":{"op":"hello"}}',
        b'{"v":1,"id":1,"op":"status}',
    ]
    for number in ("0", "-1", "+1", "01", "1.0", "1e0", "2147483648", "9" * 150, "null", '"1"'):
        invalid.append(HELLO.replace(b'"id":1', b'"id":' + number.encode()))
    replies = protocol(b"\n".join([*invalid, STATUS, b""]))
    assert replies[:-1] == [error("invalid_request")] * len(invalid)
    assert replies[-1]["ok"] and replies[-1]["id"] == 2


def request(op, **kwargs):
    return json.dumps({"v": 1, "id": 7, "op": op, **kwargs}, separators=(",", ":")).encode() + b"\n"


def test_management_status(protocol):
    status = request("management.status")
    assert protocol(status) == [error("unavailable", 7)]
    hello, reply = protocol(HELLO + b"\n" + status, "management")
    assert "management" in hello["result"]["capabilities"]
    permissions = hello["result"]["permissions"]
    assert [op for op in permissions if op.startswith("management.")] == ["management.status"]
    assert reply["result"] == {
        "enabled": True,
        "active": True,
        "ip": "192.0.2.10",
        "hostname": "inkpanel.local",
        "mdns": True,
    }
    invalid = [request("management.status", revision=42), request("management.status", patch={})]
    assert protocol(b"".join(invalid), "management") == [error("invalid_request")] * len(invalid)


def test_config_and_compare_before_save(protocol):
    read = request("config.get")
    patch = {"dateStyle": 0, "password": "not-for-logging"}
    save = request("config.set", patch=patch, revision=42)
    original, failed, unchanged, saved, conflict, new = protocol(
        read
        + request("config.set", revision=42, patch={"dateStyle": 99})
        + read
        + save
        + save
        + read
    )
    assert original == unchanged
    assert original["result"] == {"settings": {"dateStyle": 0}, "panel": "weather", "revision": 42}
    assert failed == error("invalid_config", 7)
    assert saved["result"] == {"revision": 43, "saved": True}
    assert conflict == error("stale_revision", 7)
    assert new["result"] == {**original["result"], "revision": 43}
    # On reconnect the client invalidates a previous command without its LF.
    aborted, hello, current = protocol(save.rstrip() + b"!\n" + HELLO + b"\n" + read)
    assert aborted == error("invalid_request")
    assert hello["ok"] and current == original


def test_config_unavailable(protocol):
    hello, read, image, save = protocol(
        HELLO
        + b"\n"
        + request("config.get")
        + request("image.read", revision=42, slot=1)
        + request("config.set", revision=42, patch={}),
        "unavailable",
    )
    assert hello["result"]["capabilities"] == ["status", "monitor"]
    assert read == image == save == error("config_unavailable", 7)


def test_network_envelopes(protocol):
    check = request("network.test", patch={}, revision=42)
    poll = request("network.status", job=1)
    invalid = [
        request("network.scan", patch={}),
        request("network.scan", job=1),
        request("network.test", revision=42),
        request("network.test", patch={}),
        request("network.test", revision=42, patch={}, job=1),
        request("network.test", revision=42, patch={"invalid": []}),
        request("network.status"),
        request("network.status", revision=42),
        request("network.cancel"),
        request("network.cancel", job=1, patch={}),
        request("config.set", revision=42, patch={}, job=1),
        poll.replace(b'"job":1', b'"job":1,"job":1'),
    ]
    for job in (0, -1, "1", 1.1, 2147483648):
        invalid.append(request("network.status", job=job))
    assert protocol(b"".join(invalid)) == [error("invalid_request")] * len(invalid)
    assert protocol(check + poll, "corrupt") == [error("config_unavailable", 7)] * 2
    assert protocol(request("network.test", revision=41, patch={})) == [error("stale_revision", 7)]


def test_network_jobs_do_not_commit(protocol):
    read = request("config.get")
    check = request("network.test", revision=42, patch={"ssid": "private", "password": "secret"})
    before, ack, polled, stale, after = protocol(
        read + check + request("network.status", job=1) + request("network.cancel", job=2) + read
    )
    assert before == after
    assert ack["result"]["job"] == 1 and polled["result"]["stage"] == "done"
    assert stale == error("stale_job", 7)
    assert all(word not in str([ack, polled]) for word in ("private", "secret"))


def test_network_conflicts_keep_reads_available(protocol):
    starts = request("network.scan") + request("network.test", revision=42, patch={})
    for mode in ("ap", "lan"):
        scan, check, status = protocol(starts + STATUS + b"\n", mode)
        assert scan == check == error("busy", 7)
        assert status["result"]["network"] == "setup"
        assert status["result"]["ip"] == (None if mode == "ap" else "192.0.2.10")
    writes = [
        request("config.set", revision=42, patch={}),
        request("transfer.write", revision=42, offset=0, data="aa" * 400),
        request("image.save", revision=42, slot=4, frame=1, crc32="00000000"),
        request("image.delete", slot=4, revision=42),
        request("system.reset.prepare", revision=42),
        request("system.reset", revision=42, confirm=1),
    ]
    *blocked, status, snapshot, poll, cancel = protocol(
        starts
        + b"".join(writes)
        + STATUS
        + b"\n"
        + request("config.get")
        + request("network.status", job=3)
        + request("network.cancel", job=3),
        "checking",
    )
    assert blocked == [error("busy", 7)] * (len(writes) + 2)
    assert status["result"]["network"] == "checking"
    assert snapshot["result"]["revision"] == 42
    assert poll == cancel == error("stale_job", 7)


def test_network_envelope_capacity(protocol):
    max_id = 2147483647
    test = request("network.test", revision=42, patch={"ssid": "x"})
    full = test.rstrip().ljust(3072)
    hello, too_long, ack, reply, truncated = protocol(
        HELLO.replace(b'"id":1', b'"id":2147483647')
        + b"\n"
        + full
        + b" \n"
        + full
        + b"\r\n"
        + request("network.status", id=max_id, job=max_id)
        + request("network.status", job=max_id - 1)
    )
    assert hello["id"] == max_id and "network" in hello["result"]["capabilities"]
    assert too_long == error("line_too_long")
    assert ack["result"]["job"] == 1
    assert reply == {"v": 1, "id": max_id, "ok": True, "result": {}}
    assert truncated == error("internal_error", 7)


def test_image_chunks(protocol):
    offsets = range(0, len(PIXELS), 400)
    chunks = b"".join(request("transfer.read", offset=i, frame=1) for i in offsets)
    image, *frames, current = protocol(
        request("image.read", revision=42, slot=1) + chunks + request("config.get")
    )
    assert image["result"] == {"frame": 1, "bytes": len(PIXELS), "crc32": CHECKSUM}
    assert current["result"]["revision"] == 42
    for offset, reply in zip(offsets, frames, strict=True):
        expected = PIXELS[offset : offset + 400]
        assert reply["result"] == {"frame": 1, "offset": offset, "data": expected.hex()}


def test_image_lifetime(protocol):
    image = request("image.read", revision=42, slot=1)
    first = request("transfer.read", frame=1, offset=0)
    expired = error("stale_frame", 7)
    assert protocol(first) == [expired]
    assert protocol(image + first, "expire")[-1] == expired
    assert protocol(image + first, "external_save")[-1] == expired
    assert protocol(image + request("transfer.read", frame=1, offset=len(PIXELS)))[-1] == error(
        "invalid_chunk", 7
    )
    for operation in (HELLO + b"\n", image, request("config.set", revision=42, patch={})):
        assert protocol(image + operation + first)[-1] == expired
    assert protocol(image + request("config.set", revision=42, patch={"dateStyle": 99}) + first)[
        1:
    ] == [error("invalid_config", 7), expired]


def test_patch_syntax_and_utf8(protocol):
    def message(body):
        return b'{"patch":' + body + b',"v":1,"id":7,"revision":42,"op":"network.test"}' + b"\n"

    valid = [
        b'{"ssid":"caf\xc3\xa9\\" \\\\u0000 }","latitude":-7.93e-06,"dark":true}',
        b'{"ssid":"\\ud83d\\ude00","longitude":-0.0,"open":false}',
        b'{"ssid":"\xf0\x9f\x98\x80 \xe6\x97\xa5","dateStyle":0}',
    ]
    invalid = [
        b"[]",
        b"null",
        b'{"a":[]}',
        b'{"a":{}}',
        b'{"a":true,"a":false}',
        b'{"a":true,}',
        b'{"a":true "b":true}',
        b'{"\\u0061":true}',
        b'{"dateStyle":01}',
        b'{"latitude":+7}',
        b'{"latitude":-}',
        b'{"latitude":.9}',
        b'{"latitude":1.}',
        b'{"latitude":1e-}',
    ]
    for text in (
        b"\x00",
        b"\\u0000",
        b"\\u123",
        b"\\udd00",
        b"\\ud800\\ud800",
        b"\\x67",
        b"\x80",
        b"\xc0\x80",
        b"\xc3",
        b"\xe0\x80\x80",
        b"\xed\xa0\x80",
        b"\xf4\x90\x80\x80",
        b"\xf5\x80\x80\x80",
    ):
        invalid.append(b'{"ssid":"' + text + b'"}')
    lines = [message(body) for body in valid + invalid]
    replies = protocol(b"".join(lines))
    assert all(reply["ok"] for reply in replies[: len(valid)])
    assert replies[len(valid) :] == [error("invalid_request")] * len(invalid)


def test_config_envelopes(protocol):
    invalid = [
        request("config.set", patch={}),
        request("config.set", revision=42),
        request("config.set", patch={}, revision=0),
        request("config.get", revision=42),
        request("transfer.read", frame=1),
        request("transfer.read", frame=1, offset=-1),
        request("config.set", patch={}, revision=42, frame=1, offset=0),
        request("config.set", patch={}, revision=42).replace(b'"patch":', b'"patch":{},"patch":'),
        request("config.set", patch={}, revision=42).replace(
            b'"revision":', b'"revision":42,"revision":'
        ),
    ]
    *errors, current = protocol(b"".join(invalid) + request("config.get"))
    assert errors == [error("invalid_request")] * len(invalid)
    assert current["result"]["revision"] == 42


def upload_chunks(pixels=PIXELS):
    return [
        request(
            "transfer.write",
            revision=42,
            offset=i,
            data=pixels[i : i + 400].hex(),
            **({"frame": 1} if i else {}),
        )
        for i in range(0, len(pixels), 400)
    ]


def test_valid_hex_corruption_cannot_commit(protocol):
    changed = bytearray(PIXELS)
    changed[-1] ^= 1
    upload = b"".join(upload_chunks(changed))
    save = request("image.save", revision=42, slot=4, frame=1, crc32=CHECKSUM)
    ack, rejected, retry, snapshot = protocol(upload + save + save + request("config.get"))[-4:]
    assert ack["result"]["crc32"] == f"{zlib.crc32(changed):08x}" != CHECKSUM
    assert rejected == error("image_corrupt", 7)
    assert retry == error("stale_frame", 7)
    assert snapshot["result"]["revision"] == 42


def test_image_upload(protocol):
    chunks = upload_chunks()
    upload = b"".join(chunks)
    save = request(
        "image.save",
        revision=42,
        slot=4,
        frame=1,
        patch={"panel": "image", "imageSource": "custom", "imageSlot": 4},
        crc32=CHECKSUM,
    )
    clear = request("image.delete", slot=4, revision=43)
    *acks, saved, deleted, repeated = protocol(upload + save + clear + clear)
    assert len(acks) == len(chunks) == 75
    for index, reply in enumerate(acks, 1):
        expected = {"frame": 1, "offset": 400 * index}
        if index == len(chunks):
            expected["crc32"] = CHECKSUM
        assert reply["result"] == expected
    assert saved["result"] == {"revision": 43, "saved": True}
    assert deleted["result"] == {"revision": 44, "saved": True}
    assert repeated == error("stale_revision", 7)

    bad_crc = save.replace(CHECKSUM.encode(), b"00000000")
    assert protocol(upload + bad_crc + save)[-2:] == [
        error("image_corrupt", 7),
        error("stale_frame", 7),
    ]
    assert protocol(upload + HELLO + b"\n" + save)[-1] == error("stale_frame", 7)
    assert protocol(upload + request("transfer.read", frame=1, offset=0))[-1] == error(
        "stale_frame", 7
    )
    assert protocol(chunks[0] + save)[-1] == error("stale_frame", 7)
    assert protocol(request("image.read", revision=42, slot=1) + save)[-1] == error(
        "stale_frame", 7
    )
    assert protocol(chunks[0] + chunks[1], "expire")[-1] == error("stale_frame", 7)
    assert protocol(chunks[0] + chunks[1], "external_save")[-1] == error("stale_revision", 7)
    for bad in [
        chunks[2],
        request("transfer.write", revision=42, frame=1, offset=400, data="zz" * 400),
        request("transfer.write", revision=42, frame=1, offset=400, data="aa" * 399),
        request("transfer.write", revision=42, frame=1, offset=400, data="ff" * 401),
    ]:
        assert protocol(chunks[0] + bad + chunks[1])[-2:] == [
            error("invalid_chunk", 7),
            error("stale_frame", 7),
        ]


def test_display_permissions_and_reply_capacity(protocol):
    maximum = 2147483647
    hello, status = protocol(
        request("hello", id=maximum) + request("status", id=maximum), "maximum"
    )
    assert "push" in hello["result"]["capabilities"]
    assert "management.status" in hello["result"]["permissions"]
    assert status["result"]["push"] == {"frame": maximum, "active": False, "state": "refreshing"}
    assert status["result"]["tx_dropped"] == 4294967295
    commands = (
        request("display.show", revision=42, frame=1, crc32=CHECKSUM)
        + request("display.resume", frame=1)
        + request("display.refresh")
    )
    for mode, code in (("no_push", "unavailable"), ("corrupt", "config_unavailable")):
        greeting, *denied = protocol(HELLO + b"\n" + commands, mode)
        assert "push" not in greeting["result"]["capabilities"]
        assert not any(op.startswith("display.") for op in greeting["result"]["permissions"])
        assert denied == [error(code, 7)] * 3
    for mode in ("checking", "ap", "lan", "refreshing"):
        assert protocol(commands, mode) == [{**error("busy", 7), "retry_after_ms": 1000}] * 3


def test_display_envelopes(protocol):
    fields = {"revision": 42, "frame": 1, "crc32": CHECKSUM}
    invalid = [
        request("display.show", **{k: v for k, v in fields.items() if k != missing})
        for missing in fields
    ]
    invalid += [
        request("display.show", **fields, patch={}),
        request("display.show", **fields, ttl_s=1).replace(b'"ttl_s":1', b'"ttl_s":1,"ttl_s":2'),
        request("display.resume"),
        request("display.resume", frame=1, revision=42),
        request("display.resume", frame=1, ttl_s=1),
        request("display.refresh", frame=1),
        request("display.refresh", revision=42),
        request("image.save", slot=1, **fields, ttl_s=3),
    ]
    for ttl in (0, -1, True, None, "1", 1.1, 2147483648):
        invalid.append(request("display.show", **fields, ttl_s=ttl))
    assert protocol(b"".join(invalid)) == [error("invalid_request")] * len(invalid)


def test_display_show_reuses_only_a_verified_upload(protocol):
    chunks = upload_chunks()
    upload = b"".join(chunks)
    show = request("display.show", revision=42, frame=1, crc32=CHECKSUM)
    stale = error("stale_frame", 7)
    for prefix in (chunks[0], request("image.read", revision=42, slot=1), upload + HELLO + b"\n"):
        assert protocol(prefix + show)[-1] == stale
    assert protocol(upload + show.replace(b'"frame":1', b'"frame":2'))[-1] == stale
    assert protocol(upload + show.replace(b"42", b"41"))[-1] == error("stale_revision", 7)
    for checksum in (CHECKSUM.upper(), "00000000", CHECKSUM[:-1]):
        bad = show.replace(CHECKSUM.encode(), checksum.encode())
        assert protocol(upload + bad + show)[-2:] == [error("image_corrupt", 7), stale]
    save = request("image.save", revision=42, slot=4, frame=1, crc32=CHECKSUM)
    assert protocol(upload + show + show + save)[-2:] == [stale, stale]


@pytest.mark.parametrize("ttl", [None, 1, 900, 2147483647])
def test_push_survives_hello_and_resume_targets_the_matching_frame(protocol, ttl):
    show = request(
        "display.show", revision=42, frame=1, crc32=CHECKSUM, **({"ttl_s": ttl} if ttl else {})
    )
    resume = request("display.resume", frame=1)
    status = request("status")
    read = request("config.get")
    stream = (
        read
        + b"".join(upload_chunks())
        + show
        + HELLO
        + b"\n"
        + request("display.resume", frame=2)
        + status
        + resume
        + status
        + request("display.refresh")
        + read
        + upload_chunks()[0]
    )
    before, *_, ack, hello, wrong, active, resumed, inactive, refreshed, after, next_chunk = (
        protocol(stream, "ttl", str(ttl or 0))
    )
    assert before == after
    assert ack["result"] == resumed["result"] == {"frame": 1}
    assert hello["ok"] and wrong == error("stale_frame", 7)
    assert active["result"]["push"] == {"frame": 1, "active": True, "state": "shown"}
    assert inactive["result"]["push"] == {"frame": 1, "active": False, "state": "shown"}
    assert refreshed["result"] == {}
    assert next_chunk["result"]["frame"] == 2


def test_display_busy_retains_upload_and_queued_pixels_belong_to_display(protocol):
    upload = b"".join(upload_chunks())
    show = request("display.show", revision=42, frame=1, crc32=CHECKSUM)
    busy = {**error("busy", 7), "retry_after_ms": 725}
    rejected, accepted = protocol(upload + show + show, "display_busy")[-2:]
    assert rejected == busy and accepted["result"] == {"frame": 1}
    ack, hello, status, refresh, resume = protocol(
        upload
        + show
        + HELLO
        + b"\n"
        + request("status")
        + request("display.refresh")
        + request("display.resume", frame=1),
        "queued",
    )[-5:]
    assert ack["result"] == {"frame": 1} and hello["ok"]
    assert status["result"]["push"] == {"frame": 1, "active": False, "state": "queued"}
    assert refresh == resume == busy
    first, second = protocol(upload_chunks()[0] * 2, "disconnect")
    assert first["result"]["frame"] == 1 and second["result"]["frame"] == 2


def test_image_envelopes(protocol):
    malformed = [
        request("transfer.write", offset=0, data=""),
        request("image.save", revision=42, slot=4, frame=1, patch={}),
        request("image.save", revision=42, slot=4, crc32="00000000", patch={}),
        request("image.read", revision=42),
        request("image.save", revision=42, frame=1, crc32=CHECKSUM),
        request("image.list", slot=1),
        request("image.delete", revision=42),
        *(
            request("image.delete", revision=42, slot=slot)
            for slot in [0, -1, 5, 257, 2.5, True, "1"]
        ),
        request("image.delete", slot=4, revision=42, patch={}),
        request("config.set", revision=42, patch={}, data="ff"),
        request("hello", data="abcd"),
    ]
    assert protocol(b"".join(malformed)) == [error("invalid_request")] * len(malformed)


def test_factory_reset_challenge(protocol):
    start = request("system.reset.prepare", revision=42)
    reset = request("system.reset", revision=42, confirm=12345)
    wrong = request("system.reset", revision=42, confirm=121)
    stale = request("system.reset", revision=41, confirm=12345)
    expired = error("confirmation_expired", 7)
    assert protocol(reset) == [expired]
    assert protocol(start + wrong + reset)[1:] == [expired, expired]
    assert protocol(start + stale + reset)[1:] == [error("stale_revision", 7), expired]
    assert protocol(start + reset + reset, "reset_busy")[1:] == [error("busy", 7), expired]
    assert protocol(start + start + reset)[-1] == expired
    assert protocol(start + reset, "reset_expiry")[-1] == expired
    assert protocol(start + reset, "disconnect")[-1] == expired
    assert protocol(start + HELLO + b"\n" + reset)[-1] == expired
    assert protocol(start + reset, "external_save")[-1] == error("stale_revision", 7)
    assert protocol(start + reset, "newer") == [error("config_unavailable", 7)] * 2
    assert protocol(start + reset, "corrupt") == [error("config_unavailable", 7)] * 2
    # If the ACK was lost, reconnect and inspect the committed revision.
    _, _, info, snapshot, retry = protocol(
        start + reset + HELLO + b"\n" + request("config.get") + reset
    )
    assert info["ok"] and snapshot["result"]["revision"] == 43
    assert retry == error("stale_revision", 7)


def test_only_explicit_operations_can_save(protocol):
    for op in ("save", "delete", "config", "config.set.extra", "config.save"):
        unknown, snapshot = protocol(request(op, revision=42, patch={}) + request("config.get"))
        assert unknown == error("unknown_operation", 7)
        assert snapshot["result"]["revision"] == 42
    assert protocol(request("system.reset", revision=42)) == [error("invalid_request")]
    assert protocol(request("system.reset.prepare", revision=42, confirm=1)) == [
        error("invalid_request")
    ]


def test_saved_image_and_order(protocol):
    read = request("image.read", revision=42, slot=1)
    chunk = request("transfer.read", offset=0, frame=1)
    info, first, duplicate = protocol(read + chunk + chunk)
    assert info["result"] == {"frame": 1, "bytes": len(PIXELS), "crc32": CHECKSUM}
    assert first["result"] == {
        "frame": 1,
        "offset": 0,
        "data": bytes(i & 255 for i in range(400)).hex(),
    }
    assert duplicate == error("invalid_chunk", 7)
    assert protocol(read + chunk, "disconnect")[-1] == error("stale_frame", 7)
    assert protocol(read + chunk, "external_save")[-1] == error("stale_frame", 7)
    block = "aa" * 400
    begin = request("transfer.write", revision=42, offset=0, data=block)
    more = request("transfer.write", revision=42, offset=400, frame=1, data=block)
    assert protocol(begin + begin + more)[-1] == error("stale_frame", 7)
    assert protocol(begin + more, "disconnect")[-1] == error("stale_frame", 7)
    assert protocol(request("transfer.write", revision=42, offset=400, data=block)) == [
        error("invalid_request")
    ]


def test_field_and_byte_limits(protocol):
    patch = {f"k{i}": True for i in range(32)}
    assert protocol(request("config.set", revision=42, patch=patch))[0]["ok"]
    patch["extra"] = False
    assert protocol(request("config.set", revision=42, patch=patch)) == [error("invalid_request")]
    prefix = b'{"v":1,"id":7,"op":"config.set","revision":42,"patch":{"name":"'
    suffix = b'"}}'
    room = 3072 - len(prefix) - len(suffix)
    text = "\u65e5".encode() * (room // 3) + b"a" * (room % 3)
    full = prefix + text + suffix
    assert protocol(full + b"\r\n")[0]["ok"]
    assert protocol(full + b" \n") == [error("line_too_long")]
