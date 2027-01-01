"""Small IDF-format images for the USB check and packaging tests."""

import hashlib
import json
import struct
from functools import reduce
from operator import xor

import pytest


def _image(address, segment):
    # Single segment, ESP32-C6 chip ID, 4 MiB flash, appended SHA-256.
    header = struct.pack("<4BI4xH9xB", 0xE9, 1, 2, 0x20, address, 13, 1)
    data = header + struct.pack("<II", address, len(segment)) + segment
    data += bytes(15 - len(data) % 16) + bytes([reduce(xor, segment, 0xEF)])
    return data + hashlib.sha256(data).digest()


def _table():
    # Literal little-endian records, independent of the checker's constants.
    entries = bytes.fromhex(
        "aa500102 00900000 00600000 6e767300 00000000 00000000 00000000 00000000 "
        "aa500101 00f00000 00100000 7068795f 696e6974 00000000 00000000 00000000 "
        "aa500000 00000100 00003700 66616374 6f727900 00000000 00000000 00000000 "
        "aa500106 00003800 00000800 75736572 64617461 00000000 00000000 00000000"
    )
    digest = hashlib.md5(entries, usedforsecurity=False).digest()
    return (entries + b"\xeb\xeb" + b"\xff" * 14 + digest).ljust(0xC00, b"\xff")


@pytest.fixture
def make_build(tmp_path):
    def build_factory(version="0.1.0-dev", *, app_size=None):
        build = tmp_path / "firmware" / "build"
        build.mkdir(parents=True, exist_ok=True)
        elf = f"Fixture for InkPanel {version}".encode()
        (build / "inkpanel.elf").write_bytes(elf)
        # For a 16-byte-aligned segment the headers, checksum block and digest add 80 bytes.
        app = bytearray(256 if app_size is None else app_size - 80)
        struct.pack_into("<I12x32s32s", app, 0, 0xABCD5432, version.encode(), b"inkpanel")
        app[112:144] = b"v6.1.1".ljust(32, b"\0")
        app[144:176] = hashlib.sha256(elf).digest()
        boot = struct.pack("<B7x32s40x", 0x50, b"v6.1.1")

        args = {
            "extra_esptool_args": {"chip": "esp32c6"},
            "flash_settings": {"flash_size": "4MB", "flash_mode": "dio", "flash_freq": "80m"},
            "write_flash_args": [
                "--flash-mode",
                "dio",
                "--flash-size",
                "4MB",
                "--flash-freq",
                "80m",
            ],
            "flash_files": {},
        }
        for name, offset, filename, data in (
            ("bootloader", "0x0", "bootloader/bootloader.bin", _image(0x40875730, boot)),
            ("partition-table", "0x8000", "partition_table/partition-table.bin", _table()),
            ("app", "0x10000", "inkpanel.bin", _image(0x42000020, app)),
        ):
            args[name] = {"offset": offset, "file": filename, "encrypted": "false"}
            args["flash_files"][offset] = filename
            (build / filename).parent.mkdir(exist_ok=True)
            (build / filename).write_bytes(data)
        (build / "flasher_args.json").write_text(json.dumps(args), encoding="utf-8")
        project = {
            "project_name": "inkpanel",
            "project_version": version,
            "app_bin": "inkpanel.bin",
            "target": "esp32c6",
        }
        (build / "project_description.json").write_text(json.dumps(project), encoding="utf-8")
        return build

    return build_factory
