"""Build or verify an InkPanel USB package without connecting to a device."""

import argparse
import hashlib
import json
import re
import zipfile
import zlib
from io import BytesIO
from pathlib import Path

from .check_firmware import FILES, FLASH_SIZE, IMAGES, app_version, load_build, validate_images

NAMES = {key: Path(path).name for key, path in FILES.items()}
ROOT = Path(__file__).resolve().parents[1]
MANIFEST = "manifest.json"
LICENSES = "licenses.txt"
CHECKSUMS = "SHA256SUMS.txt"
VERSION = r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"


def _version(images: dict[str, bytes], tag: str | None) -> str:
    version = app_version(images["app"])
    if not re.fullmatch(VERSION + r"(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?", version):
        raise ValueError("expected a numeric X.Y.Z firmware version with an optional prerelease")
    if tag is not None and (tag != f"v{version}" or not re.fullmatch(VERSION, version)):
        raise ValueError(f"release tag must be vX.Y.Z and match the compiled version {version}")
    return version


def _contents(images: dict[str, bytes], version: str) -> dict[str, bytes]:
    files = {NAMES[key]: images[key] for key in IMAGES}
    manifest = {
        "schema": 1,
        "board": "seeed-xiao-esp32c6",
        "chip": "esp32c6",
        "flash_bytes": FLASH_SIZE,
        "layout": "inkpanel-4m-factory-512k",
        "version": version,
        "images": {
            key: {
                "file": NAMES[key],
                "offset": offset,
                "size": len(images[key]),
                "sha256": hashlib.sha256(images[key]).hexdigest(),
            }
            for key, (offset, _) in IMAGES.items()
        },
        # A compatible device must match both installed files before updating.
        "install": {"write": list(IMAGES)},
        "update": {"require_match": ["bootloader", "partition-table"], "write": ["app"]},
    }
    files[MANIFEST] = (json.dumps(manifest, indent=2) + "\n").encode("ascii")
    files[LICENSES] = "\n".join(
        (ROOT / name).read_text(encoding="utf-8")
        for name in (
            "LICENSE",
            "firmware/NOTICE.txt",
            "shared/fonts/newsreader-license.txt",
            "shared/fonts/panel-serif-license.txt",
            "shared/fonts/panel-sans-license.txt",
        )
    ).encode("utf-8")
    files[CHECKSUMS] = "".join(
        f"{hashlib.sha256(data).hexdigest()}  {name}\n" for name, data in files.items()
    ).encode("ascii")
    return files


def verify_release(path: Path, tag: str | None = None) -> str:
    """Rebuild both write plans from the enclosed images, without extracting the ZIP."""
    limits = {NAMES[key]: limit for key, (_, limit) in IMAGES.items()}
    limits.update({MANIFEST: 16384, LICENSES: 512 * 1024, CHECKSUMS: 1024})
    with zipfile.ZipFile(path) as archive:
        if sorted(archive.namelist()) != sorted(limits):
            raise ValueError("USB package has missing, duplicate or unexpected files")
        for info in archive.infolist():
            if info.file_size > limits[info.filename]:
                raise ValueError(f"oversized file in USB package: {info.filename}")
        images = {key: archive.read(name) for key, name in NAMES.items()}
        validate_images(images)
        version = _version(images, tag)
        expected = _contents(images, version)
        for name in (MANIFEST, LICENSES, CHECKSUMS):
            if archive.read(name) != expected[name]:
                raise ValueError(f"{name} does not match the packaged images")
    return version


def build_release(build: Path, output: Path, tag: str | None = None) -> Path:
    """Package the verified images, write plans and licenses for USB installation."""
    images = load_build(build)
    version = _version(images, tag)
    files = _contents(images, version)
    folder = output / f"InkPanel-v{version}-USB"
    archive_path = output / f"{folder.name}.zip"
    # Fixed member timestamps make repeated packaging of the same binaries reproducible.
    buffer = BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, data in files.items():
            info = zipfile.ZipInfo(name)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED)

    folder.mkdir(parents=True, exist_ok=True)
    if folder.is_symlink() or any(
        file.name not in files or file.is_symlink() or not file.is_file()
        for file in folder.iterdir()
    ):
        raise ValueError(f"unexpected files in {folder}, choose a clean output directory")
    for name, data in files.items():
        (folder / name).write_bytes(data)
    archive_path.write_bytes(buffer.getvalue())
    return archive_path


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "build", type=Path, nargs="?", help="IDF build directory (default: firmware/build)"
    )
    parser.add_argument("--output", type=Path, help="output directory (default: dist)")
    parser.add_argument("--tag", help="require a matching stable release tag vX.Y.Z")
    parser.add_argument(
        "--verify", type=Path, metavar="ZIP", help="check an existing USB archive offline"
    )
    args = parser.parse_args()
    if args.verify and (args.build or args.output):
        parser.error("--verify cannot be combined with a build or output directory")
    try:
        path = args.verify or build_release(
            args.build or Path("firmware/build"), args.output or Path("dist"), args.tag
        )
        version = verify_release(path, args.tag)
    except (
        OSError,
        KeyError,
        TypeError,
        ValueError,
        RuntimeError,
        zipfile.BadZipFile,
        zlib.error,
    ) as exc:
        parser.error(f"invalid USB package or build: {exc}")
    print(f"Verified InkPanel {version} for ESP32-C6, 4 MiB: {path}")


if __name__ == "__main__":
    main()
