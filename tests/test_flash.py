import csv
import hashlib
import json
import struct
import sys
from pathlib import Path

import pytest

from scripts.check_firmware import (
    FILES,
    IMAGES,
    SLOT_SIZE,
    app_version,
    check_build,
    load_build,
    main,
    validate_images,
    validate_partition_table,
)


def test_partition_contract():
    source = Path(__file__).parents[1] / "firmware" / "partitions.csv"
    with source.open(encoding="utf-8", newline="") as table:
        lines = (line for line in table if line.strip() and not line.lstrip().startswith("#"))
        parts = [
            (label, kind, subtype, int(start, 0), int(size, 0), flags)
            for label, kind, subtype, start, size, flags in csv.reader(lines, skipinitialspace=True)
        ]
    assert parts == [
        ("nvs", "data", "nvs", 0x9000, 0x6000, ""),
        ("phy_init", "data", "phy", 0xF000, 0x1000, ""),
        ("factory", "app", "factory", 0x10000, 0x370000, ""),
        ("userdata", "data", "undefined", 0x380000, 0x80000, ""),
    ]
    assert IMAGES == {
        "bootloader": (0, 0x8000),
        "partition-table": (0x8000, 0x1000),
        "app": (0x10000, SLOT_SIZE),
    }
    assert 0x10000 + SLOT_SIZE == 0x380000


@pytest.fixture
def build(make_build):
    return make_build()


def test_segmented_install(build):
    images = load_build(build)
    assert images.keys() == {"bootloader", "partition-table", "app"}
    assert app_version(images["app"]) == "0.1.0-dev"
    assert check_build(build) == len(images["app"])
    validate_partition_table(images["partition-table"].ljust(0x1000, b"\xff"))


@pytest.mark.parametrize(
    ("size", "warn"), [(2816 * 1024 - 16, False), (2816 * 1024, True), (0x370000, True)]
)
def test_app_capacity(make_build, monkeypatch, capsys, size, warn):
    build = make_build(app_size=size)
    assert (build / FILES["app"]).stat().st_size == size
    monkeypatch.setattr(sys, "argv", ["check_firmware.py", str(build)])
    main()
    assert ("80%" in capsys.readouterr().err) is warn


@pytest.mark.parametrize(
    ("image", "size"),
    [("partition-table", 4097), ("app", SLOT_SIZE + 1), ("bootloader", 0), ("bootloader", 0x8001)],
)
def test_invalid_erase_range(build, image, size):
    (build / FILES[image]).write_bytes(bytes(size))
    with pytest.raises(ValueError, match=image):
        check_build(build)


@pytest.mark.parametrize("name", FILES)
def test_missing_image(build, name):
    (build / FILES[name]).unlink()
    with pytest.raises(FileNotFoundError):
        check_build(build)


@pytest.mark.parametrize(
    ("key", "value", "error"),
    [
        ("extra_esptool_args", {"chip": "esp32"}, "ESP32-C6"),
        ("flash_settings", {"flash_size": "8MB"}, "4 MiB"),
        ("write_flash_args", ["--erase-all"], "erase"),
        ("write_flash_args", ["--flash-size", "8MB"], "4 MiB"),
        ("flash_files", {"0x0": "merged.bin"}, "three separate"),
        ("flash_files", [0, 0x8000, 0x10000], "three separate"),
        ("otadata", {"offset": "0x3d0000", "file": "ota_data_initial.bin"}, "otadata"),
        ("userdata", {"offset": "0x380000", "file": "userdata.bin"}, "userdata"),
    ],
)
def test_incompatible_install(build, key, value, error):
    manifest = build / "flasher_args.json"
    args = json.loads(manifest.read_text(encoding="utf-8"))
    args[key] = value
    manifest.write_text(json.dumps(args), encoding="utf-8")
    with pytest.raises(ValueError, match=error):
        check_build(build)


@pytest.mark.parametrize("address", ["0x8001", "0x9000", "0xf000", "0x10000", "0x380000"])
def test_moved_or_overlapping_write(build, address):
    manifest = build / "flasher_args.json"
    args = json.loads(manifest.read_text(encoding="utf-8"))
    args["flash_files"][address] = args["flash_files"].pop("0x8000")
    args["partition-table"]["offset"] = address
    manifest.write_text(json.dumps(args), encoding="utf-8")
    with pytest.raises(ValueError, match="partition-table|three separate"):
        check_build(build)


@pytest.mark.parametrize(("offset", "name"), [("0x9000", "nvs"), ("0x380000", "userdata")])
def test_reject_additional_write(build, offset, name):
    manifest = build / "flasher_args.json"
    args = json.loads(manifest.read_text(encoding="utf-8"))
    args["flash_files"][offset] = f"{name}.bin"
    manifest.write_text(json.dumps(args), encoding="utf-8")
    with pytest.raises(ValueError, match="three separate"):
        check_build(build)


def test_mismatched_app_path(build):
    manifest = build / "flasher_args.json"
    args = json.loads(manifest.read_text(encoding="utf-8"))
    args["flash_files"]["0x10000"] = "other.bin"
    manifest.write_text(json.dumps(args), encoding="utf-8")
    with pytest.raises(ValueError, match="expected app"):
        check_build(build)


@pytest.mark.parametrize(
    "parts",
    [
        [(0, 0, 0x10000, 0x3F0000, b"factory")],
        [
            (0, 16, 0x10000, 0x1E0000, b"ota_0"),
            (0, 17, 0x1F0000, 0x1E0000, b"ota_1"),
            (1, 0, 0x3D0000, 0x2000, b"otadata"),
        ],
    ],
    ids=["missing-userdata", "dual-ota"],
)
def test_incompatible_partition_tables(build, parts):
    path = build / FILES["partition-table"]
    entries = path.read_bytes()[:64]  # Keep the NVS and PHY entries.
    for part in parts:
        entries += struct.pack("<HBBII16sI", 0x50AA, *part, 0)
    checksum = hashlib.md5(entries, usedforsecurity=False).digest()
    path.write_bytes((entries + b"\xeb\xeb" + b"\xff" * 14 + checksum).ljust(0xC00, b"\xff"))
    with pytest.raises(ValueError, match="partition-table"):
        check_build(build)


@pytest.mark.parametrize("index", [4, 40, 67, 72, 99, 100, 104, 108, 124, 144, 160])
def test_wrong_binary_table(build, index):
    # Mutate entries, checksum record or erased tail.
    path = build / FILES["partition-table"]
    data = bytearray(path.read_bytes())
    data[index] ^= 0x10
    if index < 128:
        data[144:160] = hashlib.md5(data[:128], usedforsecurity=False).digest()
    path.write_bytes(data)
    with pytest.raises(ValueError, match="partition-table"):
        check_build(build)


@pytest.mark.parametrize(
    ("name", "index", "error"),
    [
        ("bootloader", 0, "header"),
        ("bootloader", 3, "4 MiB"),
        ("app", 12, "ESP32-C6"),
        ("app", 28, "segment"),
        ("app", -33, "checksum"),
        ("bootloader", -1, "SHA-256"),
        ("app", -1, "SHA-256"),
    ],
)
def test_wrong_executable(build, name, index, error):
    images = load_build(build)
    data = bytearray(images[name])
    data[index] ^= 0x10
    if index != -1:
        data[-32:] = hashlib.sha256(data[:-32]).digest()
    images[name] = bytes(data)
    with pytest.raises(ValueError, match=error):
        validate_images(images)


@pytest.mark.parametrize(
    ("name", "index", "error"),
    [
        ("app", 32, "descriptor"),
        ("app", 80, "descriptor"),
        ("app", 48, "version"),
        ("bootloader", 40, "IDF version"),
    ],
)
def test_mixed_build(build, name, index, error):
    path = build / FILES[name]
    data = bytearray(path.read_bytes())
    data[index] ^= 1
    data[-33] ^= 1  # Keep this single segment's XOR checksum valid.
    data[-32:] = hashlib.sha256(data[:-32]).digest()
    path.write_bytes(data)
    with pytest.raises(ValueError, match=error):
        check_build(build)


def test_wrong_elf_with_same_version(build):
    (build / "inkpanel.elf").write_bytes(b"another build of the same version")
    with pytest.raises(ValueError, match="inkpanel.elf"):
        check_build(build)
