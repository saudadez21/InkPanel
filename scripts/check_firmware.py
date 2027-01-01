"""Check the ESP-IDF build artifacts for USB installation."""

import argparse
import hashlib
import json
import struct
import sys
from functools import reduce
from operator import xor
from pathlib import Path

# Neither USB operation writes NVS, PHY or the final 512 KiB of user content.
SECTOR = 0x1000
FLASH_SIZE = 0x400000
APP_OFFSET = 0x10000
USERDATA_OFFSET = 0x380000
SLOT_SIZE = USERDATA_OFFSET - APP_OFFSET
IMAGES = {
    "bootloader": (0x0000, 0x8000),
    "partition-table": (0x8000, SECTOR),
    "app": (APP_OFFSET, SLOT_SIZE),
}
FILES = {
    "bootloader": "bootloader/bootloader.bin",
    "partition-table": "partition_table/partition-table.bin",
    "app": "inkpanel.bin",
}


def validate_partition_table(data: bytes) -> None:
    """Match IDF's unsigned table or its full erased sector, including the MD5 record."""
    # gen_esp32part.py emits one 32-byte entry per partition. Require the
    # exact labels, types, offsets, lengths and flags with no additional entries.
    entries = b"".join(
        struct.pack("<HBBII16sI", 0x50AA, kind, subtype, start, size, name, 0)
        for kind, subtype, start, size, name in (
            (1, 2, 0x9000, 0x6000, b"nvs"),
            (1, 1, 0xF000, SECTOR, b"phy_init"),
            (0, 0, *IMAGES["app"], b"factory"),
            (1, 6, USERDATA_OFFSET, FLASH_SIZE - USERDATA_OFFSET, b"userdata"),
        )
    )
    digest = hashlib.md5(entries, usedforsecurity=False).digest()
    expected = entries + b"\xeb\xeb" + b"\xff" * 14 + digest
    if len(data) not in (0xC00, SECTOR) or data != expected.ljust(len(data), b"\xff"):
        raise ValueError(
            "partition-table must contain nvs, phy_init, factory and userdata with a valid checksum"
        )


def app_version(data: bytes) -> str:
    """Read esp_app_desc_t from the first image segment after its 24+8 byte headers."""
    if data[32:36] != b"\x32\x54\xcd\xab" or data[80:112].rstrip(b"\0") != b"inkpanel":
        raise ValueError("expected the inkpanel app descriptor")
    version = data[48:80].rstrip(b"\0").decode("ascii")
    if not version or not version.isprintable() or len(version) == 32:
        raise ValueError("invalid app version")
    return version


def _check_executable(name: str, data: bytes) -> None:
    # esp_image_header_t encodes 4 MiB as 2 and ESP32-C6 as chip ID 13.
    if len(data) < 64 or data[0] != 0xE9 or not 1 <= data[1] <= 16:
        raise ValueError(f"invalid {name} image header")
    if data[2:4] != b"\x02\x20" or data[12:14] != b"\x0d\0":
        raise ValueError(f"expected {name} for ESP32-C6 with 4 MiB, DIO, 80 MHz flash")
    if data[23] != 1 or hashlib.sha256(data[:-32]).digest() != data[-32:]:
        raise ValueError(f"invalid {name} SHA-256")

    # Each segment has an 8-byte header. IDF pads the final XOR checksum to
    # the last byte of a 16-byte block immediately preceding the image digest.
    cursor, checksum = 24, 0xEF
    for index in range(data[1]):
        if cursor + 8 > len(data) - 32:
            raise ValueError(f"truncated {name} segment header")
        length = struct.unpack_from("<I", data, cursor + 4)[0]
        cursor += 8
        end = cursor + length
        if length % 4 or end >= len(data) - 32:
            raise ValueError(f"invalid {name} segment length")
        if index == 0 and length < (256 if name == "app" else 80):
            raise ValueError(f"truncated {name} descriptor")
        checksum = reduce(xor, data[cursor:end], checksum)
        cursor = end
    if (cursor | 15) != len(data) - 33 or checksum != data[-33]:
        raise ValueError(f"invalid {name} checksum or length")


def validate_images(images: dict[str, bytes]) -> None:
    """Validate the three binary payloads shared by the install and update plans."""
    if images.keys() != IMAGES.keys():
        raise ValueError("expected three separate flash images")
    for name, (_, limit) in IMAGES.items():
        size = len(images[name])
        sectors = (size + SECTOR - 1) // SECTOR
        if not 0 < sectors * SECTOR <= limit:
            raise ValueError(f"{name} is {size} bytes, expected 1 to {limit}")
    validate_partition_table(images["partition-table"])
    _check_executable("bootloader", images["bootloader"])
    _check_executable("app", images["app"])
    app_version(images["app"])
    boot = images["bootloader"]
    if boot[32] != 0x50 or boot[40:72] != images["app"][144:176]:
        raise ValueError("expected bootloader descriptor matching the app IDF version")


def load_build(build: Path) -> dict[str, bytes]:
    """Validate the IDF write plan and return the checked bytes for packaging."""
    args = json.loads((build / "flasher_args.json").read_text(encoding="utf-8"))
    settings = {"flash_size": "4MB", "flash_mode": "dio", "flash_freq": "80m"}
    if args["extra_esptool_args"]["chip"] != "esp32c6" or args["flash_settings"] != settings:
        raise ValueError("expected ESP32-C6 with 4 MiB, DIO, 80 MHz flash")
    flags = args["write_flash_args"]
    if set(flags) & {"--erase-all", "--erase_all", "-e"}:
        raise ValueError("whole-chip erase would discard saved settings")
    if flags != ["--flash-mode", "dio", "--flash-size", "4MB", "--flash-freq", "80m"]:
        raise ValueError("expected ESP32-C6 flash flags for 4 MiB, DIO, 80 MHz")

    writes = args["flash_files"]
    if (
        not isinstance(writes, dict)
        or len(writes) != len(IMAGES)
        or {"otadata", "userdata"} & args.keys()
    ):
        raise ValueError("expected three separate flash images without otadata or userdata")
    for name, (offset, _) in IMAGES.items():
        image = args[name]
        key = image["offset"]
        if int(key, 0) != offset or image["file"] != FILES[name] or writes.get(key) != FILES[name]:
            raise ValueError(f"expected {name} at {offset:#x}")
        if image.get("encrypted") != "false":
            raise ValueError(f"unexpected encryption setting for {name}")

    images = {name: (build / path).read_bytes() for name, path in FILES.items()}
    validate_images(images)
    app = images["app"]
    project = json.loads((build / "project_description.json").read_text(encoding="utf-8"))
    if (
        project["target"] != "esp32c6"
        or project["project_name"] != "inkpanel"
        or project["project_version"] != app_version(app)
        or project["app_bin"] != FILES["app"]
    ):
        raise ValueError("app does not match the project or version in project_description.json")
    # Repeated local builds can share the same development version string.
    with (build / "inkpanel.elf").open("rb") as elf:
        if hashlib.file_digest(elf, "sha256").digest() != app[176:208]:
            raise ValueError("stale app does not match inkpanel.elf")
    return images


def check_build(build: Path) -> int:
    """Return the checked application size in bytes."""
    return len(load_build(build)["app"])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("build", type=Path, nargs="?", default=Path("firmware/build"))
    build = parser.parse_args().build
    try:
        size = check_build(build)
    except (OSError, KeyError, ValueError, TypeError) as exc:
        parser.error(f"invalid build at {build}: {exc}")

    print(
        f"ESP32-C6, 4 MiB. Factory app {size:,} / {SLOT_SIZE:,} bytes, {SLOT_SIZE - size:,} free."
    )
    if size >= SLOT_SIZE * 0.8:
        print("Warning: app uses at least 80% of the factory partition.", file=sys.stderr)
    print(
        "Install writes three images. App-only updates and installs preserve NVS, PHY and userdata."
    )


if __name__ == "__main__":
    main()
