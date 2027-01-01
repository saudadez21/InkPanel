"""Temporary Wi-Fi checks and the local management address."""

import time

from .config import check_wifi, device_name, wifi_text
from .exceptions import PanelTimeout, ProtocolError
from .protocol import address, code, positive

# Any other stage is still in progress.
_FINISHED = ("done", "failed", "cancelled")
_FIELDS = {"job", "stage", "elapsed_ms", "ip", "rssi", "error"}


def _job(result, expected=None):
    stage = result.get("stage")
    elapsed, rssi = result.get("elapsed_ms"), result.get("rssi")
    if (
        not result.keys() >= _FIELDS
        or not positive(result["job"])
        or (expected is not None and result["job"] != expected)
        or not code(stage)
        or type(elapsed) is not int
        or not 0 <= elapsed <= 0xFFFFFFFF
        or not address(result["ip"])
        or (rssi is not None and (type(rssi) is not int or not -128 <= rssi <= 0))
        or (not code(result["error"]) if stage == "failed" else result["error"] is not None)
        or (stage == "done" and "ssids" not in result and result["ip"] is None)
    ):
        raise ProtocolError("Invalid network job response.")
    if "ssids" in result and (
        stage != "done"
        or result["ip"] is not None
        or not isinstance(result["ssids"], list)
        or len(result["ssids"]) > 8
        or not all(wifi_text(name, 1, 32) for name in result["ssids"])
    ):
        raise ProtocolError("Invalid Wi-Fi scan result.")
    return result


class Network:
    def __init__(self, panel):
        self._panel = panel

    def scan(self, *, wait=True) -> dict:
        """Scan nearby networks. A completed scan contains up to eight SSIDs."""
        return self._run("network.scan", wait)

    def check(self, ssid=None, *, password=None, open=False, wait=True) -> dict:
        """Check Wi-Fi through time sync without saving. Omit arguments to reuse stored Wi-Fi."""
        snapshot = self._panel.config.get()
        patch = {}
        if ssid is not None:
            patch["ssid"] = ssid
        if password is not None:
            patch["password"] = password
        if open is not False:
            patch["open"] = open
        check_wifi(snapshot["settings"], patch)
        return self._run("network.test", wait, revision=snapshot["revision"], patch=patch)

    def status(self, job: int) -> dict:
        """Poll an asynchronous network job by its returned identifier."""
        if not positive(job):
            raise ValueError("Invalid network job ID.")
        return _job(self._panel._request("network.status", job=job), job)

    def cancel(self, job: int, *, wait=True) -> dict:
        """Request cancellation and normally wait for network restoration."""
        if not positive(job):
            raise ValueError("Invalid network job ID.")
        return self._run("network.cancel", wait, job=job)

    def _run(self, op, wait, **fields):
        deadline = time.monotonic() + 95
        result = _job(self._panel._request(op, **fields), fields.get("job"))
        while wait and result["stage"] not in _FINISHED:
            if time.monotonic() >= deadline:
                raise PanelTimeout("Network job did not finish in time.")
            time.sleep(0.5)
            result = self.status(result["job"])
        if (
            result["stage"] == "done"
            and op != "network.cancel"
            and ("ssids" in result) != (op == "network.scan")
        ):
            raise ProtocolError("Unexpected network job result.")
        return result


class Management:
    def __init__(self, panel):
        self._panel = panel

    def status(self) -> dict:
        """Read LAN access, IPv4 address, hostname and mDNS availability."""
        result = self._panel._request("management.status")
        hostname = result.get("hostname")
        if (
            not result.keys() >= {"enabled", "active", "ip", "mdns"}
            or not all(isinstance(result[key], bool) for key in ("enabled", "active", "mdns"))
            or not address(result["ip"])
            or not isinstance(hostname, str)
            or not hostname.endswith(".local")
            or not device_name(hostname[:-6])
            or (result["active"] and (not result["enabled"] or result["ip"] is None))
        ):
            raise ProtocolError("Invalid local management status.")
        return result
