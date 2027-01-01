import json
import warnings
from unittest.mock import MagicMock

import pytest
from PIL import Image

from inkpanel import DeviceError, cli


@pytest.fixture
def usb(monkeypatch):
    api = MagicMock()
    monkeypatch.setattr(cli, "InkPanel", api)
    api.auto.return_value = api.return_value
    return api, api.return_value.__enter__.return_value


def test_list_and_auto(usb, capsys):
    api, panel = usb
    api.ports.return_value = ["COM5", "COM6"]
    assert cli.main(["list"]) == 0
    assert json.loads(capsys.readouterr().out) == ["COM5", "COM6"]
    api.auto.assert_not_called()
    panel.status.return_value = {"revision": 42, "activeTarget": "image4", "quiet": True}
    assert cli.main(["status"]) == 0
    api.auto.assert_called_once_with()
    assert json.loads(capsys.readouterr().out) == panel.status.return_value
    api.return_value.__exit__.assert_called_once()


def test_explicit_port_show_and_resume(usb):
    api, panel = usb
    panel.show.return_value = panel.resume.return_value = {"frame": 2}
    assert cli.main(["show", "demo.png", "--ttl", "30", "--port", "COM5"]) == 0
    api.assert_called_once_with("COM5")
    panel.show.assert_called_once_with("demo.png", ttl_s=30)
    assert cli.main(["--port", "COM5", "resume"]) == 0
    api.assert_called_with("COM5")
    panel.resume.assert_called_once_with()
    api.auto.assert_not_called()


def test_refresh_reports_when_to_try_again(usb, capsys):
    _, panel = usb
    panel.refresh.return_value = {}
    assert cli.main(["refresh"]) == 0
    panel.refresh.assert_called_once_with()
    assert json.loads(capsys.readouterr().out) == {}
    panel.refresh.side_effect = DeviceError("busy", 125000)
    assert cli.main(["refresh"]) == 1
    assert "125000 ms" in capsys.readouterr().err


def test_saved_images(usb, capsys, tmp_path):
    api, panel = usb
    images = panel.images
    images.list.return_value = [{"slot": 2, "state": "ready"}]
    assert cli.main(["images", "list", "--port", "COM5"]) == 0
    api.assert_called_once_with("COM5")
    assert json.loads(capsys.readouterr().out) == images.list.return_value
    images.save.return_value = images.show.return_value = images.delete.return_value = {
        "saved": True,
        "revision": 42,
    }
    assert cli.main(["images", "save", "2", "photo.jpg", "--show", "--replace"]) == 0
    images.save.assert_called_once_with("photo.jpg", slot=2, show=True, replace=True)
    assert cli.main(["images", "show", "4"]) == 0
    images.show.assert_called_once_with(4)
    images.read.return_value = Image.new("L", (400, 300), 170)
    output = tmp_path / "copy.png"
    assert cli.main(["images", "read", "1", str(output)]) == 0
    images.read.assert_called_once_with(1)
    with Image.open(output) as copy:
        assert copy.format == "PNG" and copy.mode == "L"
        assert copy.getextrema() == (170, 170)
    assert cli.main(["images", "read", "1", str(output)]) == 1
    assert cli.main(["images", "delete", "3", "--confirm"]) == 0
    images.delete.assert_called_once_with(3, confirm=True)


def test_image_cli_requires_confirmation_and_valid_slot_before_usb(usb):
    api, _ = usb
    for args in (["delete", "1"], ["show", "0"], ["read", "5", "file.png"]):
        with pytest.raises(SystemExit) as error:
            cli.main(["images", *args])
        assert error.value.code == 2
    api.auto.assert_not_called()


def test_monitor_and_interrupt_release_usb(usb, capsys):
    api, panel = usb

    def events():
        yield {"v": 1, "event": "station"}
        raise KeyboardInterrupt

    panel.monitor.return_value = events()
    assert cli.main(["monitor"]) == 130
    assert json.loads(capsys.readouterr().out) == {"v": 1, "event": "station"}
    api.return_value.__exit__.assert_called_once()


def test_config_cli(usb, capsys):
    api, panel = usb
    panel.config.export.return_value = None
    assert cli.main(["config", "export", "draft.json", "--include-name"]) == 0
    panel.config.export.assert_called_with(
        "draft.json", include_location=False, include_name=True, replace=False
    )
    assert cli.main(["config", "export", "draft.json", "--replace"]) == 0
    assert panel.config.export.call_args.kwargs["replace"] is True
    panel.config.export.side_effect = FileExistsError
    assert cli.main(["config", "export", "draft.json"]) == 1
    assert "--replace" in capsys.readouterr().err
    token = "42-" + "a" * 16
    panel.config.load.return_value = {
        "revision": 42,
        "saved": False,
        "confirm": token,
        "changes": {
            "calendarEvents": [{"title": "hidden", "date": "2029-01-01", "yearly": False}],
            "schedule": {"mode": "rotation", "rotation": ["image2", "builtin"]},
        },
    }
    assert cli.main(["config", "load", "draft.json", "--port", "COM5"]) == 0
    api.assert_called_with("COM5")
    panel.config.load.assert_called_with("draft.json", confirm=None)
    assert json.loads(capsys.readouterr().out) == {
        "revision": 42,
        "saved": False,
        "confirm": token,
        "changes": ["calendarEvents", "schedule"],
    }
    assert cli.main(["config", "load", "draft.json", "--confirm", token]) == 0
    panel.config.load.assert_called_with("draft.json", confirm=token)


@pytest.mark.parametrize("operation", ["check", "save"])
def test_interactive_wifi_does_not_log_credentials(usb, monkeypatch, capsys, operation):
    _, panel = usb
    monkeypatch.setattr("builtins.input", lambda: "Example")
    monkeypatch.setattr(cli.getpass, "getpass", lambda _: "demo-only")
    patch = {"ssid": "Example", "open": False, "password": "demo-only"}
    panel.config.get.return_value = {"revision": 42}
    panel.config.update.side_effect = DeviceError("invalid_config")
    panel.network.check.return_value = {"stage": "failed", "error": "wifi"}
    if operation == "save":
        assert cli.main(["wifi", "save"]) == 1
        panel.config.update.assert_called_once_with(patch, revision=42)
    else:
        assert cli.main(["wifi", "check", "--new"]) == 1
        panel.network.check.assert_called_once_with(**patch)
        panel.config.update.assert_not_called()
    captured = capsys.readouterr()
    if operation == "check":
        assert json.loads(captured.out)["error"] == "wifi"
    for text in (captured.out, captured.err):
        assert "demo-only" not in text and "Example" not in text


def test_wifi_refuses_visible_input_and_command_line_passwords(usb, monkeypatch, capsys):
    _, panel = usb

    def no_terminal(prompt):
        warnings.warn("No terminal", cli.getpass.GetPassWarning, stacklevel=2)

    monkeypatch.setattr("builtins.input", lambda: "Example")
    monkeypatch.setattr(cli.getpass, "getpass", no_terminal)
    assert cli.main(["wifi", "save"]) == 1
    with pytest.raises(SystemExit) as error:
        cli.main(["wifi", "save", "--password", "demo-only"])
    assert error.value.code == 2
    assert "demo-only" not in capsys.readouterr().err
    panel.config.update.assert_not_called()
