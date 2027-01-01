import hashlib
import json
import sys
from zipfile import ZipFile

import pytest

from scripts.release import build_release, main, verify_release


def test_usb_package(make_build, tmp_path):
    build = make_build(version="1.2.3")
    (build / "nvs.bin").write_bytes(b"must stay private")
    (build / "userdata.bin").write_bytes(b"personal image")
    output = tmp_path / "dist"
    path = build_release(build, output, "v1.2.3")
    assert path.name == "InkPanel-v1.2.3-USB.zip"
    assert verify_release(path, "v1.2.3") == "1.2.3"
    files = {file.name: file.read_bytes() for file in path.with_suffix("").iterdir()}
    with ZipFile(path) as archive:
        assert files == {name: archive.read(name) for name in archive.namelist()}
    assert set(files) == {
        "bootloader.bin",
        "partition-table.bin",
        "inkpanel.bin",
        "manifest.json",
        "licenses.txt",
        "SHA256SUMS.txt",
    }
    notices = files["licenses.txt"].decode("utf-8")
    for text in ("saudadez21", "Apache License", "cJSON", "Project Nayuki", "FreeRTOS"):
        assert text in notices
    plan = json.loads(files["manifest.json"])
    assert plan["version"] == "1.2.3"
    assert plan["chip"] == "esp32c6"
    assert plan["flash_bytes"] == 0x400000
    assert plan["layout"] == "inkpanel-4m-factory-512k"
    assert plan["install"]["write"] == ["bootloader", "partition-table", "app"]
    assert plan["update"] == {"require_match": ["bootloader", "partition-table"], "write": ["app"]}
    for key, offset in (("bootloader", 0), ("partition-table", 0x8000), ("app", 0x10000)):
        image = plan["images"][key]
        data = files[image["file"]]
        assert image["offset"] == offset
        assert image["size"] == len(data)
        assert image["sha256"] == hashlib.sha256(data).hexdigest()
    sums = files.pop("SHA256SUMS.txt").decode("ascii").splitlines()
    assert sorted(sums) == sorted(
        f"{hashlib.sha256(data).hexdigest()}  {name}" for name, data in files.items()
    )
    original = path.read_bytes()
    assert build_release(build, output).read_bytes() == original


@pytest.mark.parametrize(
    ("version", "tag"),
    [("0.1.0-dev", "v0.1.0-dev"), ("1.2.3", "v1.2.4"), ("1.2.3", "1.2.3"), ("../1.0.0", None)],
)
def test_invalid_version(make_build, tmp_path, version, tag):
    output = tmp_path / "dist"
    with pytest.raises(ValueError, match="version"):
        build_release(make_build(version), output, tag)
    assert not output.exists()


@pytest.mark.parametrize(
    "which",
    [
        "manifest.json",
        "licenses.txt",
        "SHA256SUMS.txt",
        "inkpanel.bin",
        "extra.bin",
        "userdata.bin",
    ],
)
def test_reject_mixed_or_unexpected_files(make_build, tmp_path, which):
    path = build_release(make_build(), tmp_path)
    with ZipFile(path) as archive:
        files = {name: archive.read(name) for name in archive.namelist()}
    files[which] = files.get(which, b"") + b"!"
    with ZipFile(path, "w") as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    with pytest.raises(ValueError):
        verify_release(path)


def test_reject_stale_site_files(make_build, tmp_path):
    build = make_build()
    path = build_release(build, tmp_path)
    stale = path.with_suffix("") / "unexpected.bin"
    stale.write_bytes(b"stale")
    with pytest.raises(ValueError, match="unexpected files"):
        build_release(build, tmp_path)
    assert stale.read_bytes() == b"stale"


def test_corrupt_deflate_stream(make_build, tmp_path, monkeypatch, capsys):
    path = build_release(make_build(), tmp_path)
    data = bytearray(path.read_bytes())
    # The first local ZIP header has no extra fields. Set an invalid DEFLATE block type.
    data[30 + len("bootloader.bin")] |= 0x06
    path.write_bytes(data)
    monkeypatch.setattr(sys, "argv", ["release.py", "--verify", str(path)])
    with pytest.raises(SystemExit) as exc:
        main()
    assert exc.value.code == 2
    assert "invalid USB package" in capsys.readouterr().err


def test_cli(make_build, monkeypatch, tmp_path):
    make_build("0.1.0-dev.3")
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(sys, "argv", ["release.py"])
    main()
    path = tmp_path / "dist" / "InkPanel-v0.1.0-dev.3-USB.zip"
    monkeypatch.setattr(sys, "argv", ["release.py", "--verify", str(path)])
    main()
    monkeypatch.setattr(sys, "argv", [*sys.argv, "--tag", "v1.0.0"])
    with pytest.raises(SystemExit) as exc:
        main()
    assert exc.value.code == 2
