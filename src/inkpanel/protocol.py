"""USB Protocol 1 envelopes and common reply checks.

Newer firmware can add fields, states and error codes to protocol 1. Check what
this client relies on and pass the rest through.
"""

import json
import re
from ipaddress import IPv4Address

from .exceptions import DeviceError, ProtocolError

MAX_ID = 2**31 - 1
MAX_REQUEST = 3072
MAX_RESPONSE = 3072
SIZE = (400, 300)
# How bright the V2 shades look next to white, as sRGB values in order of their two-bit codes.
SHADES = (0, 170, 237, 255)
FRAME_BYTES = SIZE[0] * SIZE[1] // 4
CHUNK_BYTES = 400
IMAGE_SLOTS = 4
TARGETS = ("weather", "calendar", "builtin", *(f"image{i}" for i in range(1, IMAGE_SLOTS + 1)))
LIMITS = {
    "request": MAX_REQUEST,
    "response": MAX_RESPONSE,
    "frame": FRAME_BYTES,
    "chunk": CHUNK_BYTES,
    "encoding": "hex",
    "slots": IMAGE_SLOTS,
}
ACCESS = {
    "config": ("config.get", "config.set"),
    "image": ("image.list", "image.save", "image.delete", "transfer.read", "transfer.write"),
    "network": ("network.scan", "network.test", "network.status", "network.cancel"),
    "management": ("management.status",),
    "push": ("display.show", "display.resume", "display.refresh"),
    "reset": ("system.reset.prepare", "system.reset"),
    "recover": ("config.recover",),
}
EVENTS = {
    "station",
    "setup_ap",
    "weather_fetching",
    "weather_ready",
    "weather_failed",
    "display_refreshing",
    "display_full",
    "display_fast",
    "display_partial",
    "display_failed",
}
INFO_KEYS = {
    "device",
    "board",
    "firmware",
    "width",
    "height",
    "limits",
    "panels",
    "capabilities",
    "permissions",
}
COUNTS = {
    "uptime_ms",
    "min_heap",
    "largest_block",
    "main_stack",
    "usb_stack",
    "forecast_stack",
    "tx_dropped",
}
MEASUREMENTS = {"weather_age_s", "weather_last_s", "busy_ms"}
LABELS = {
    "network",
    "weather",
    "display",
    "refresh",
    "last_error",
    "weather_error",
    "apply",
    "config_issue",
}
FLAGS = {"has_ip", "time_synced"}
IDENTIFIERS = {"revision", "saved_revision", "reset_id"}
STATUS_KEYS = COUNTS | MEASUREMENTS | LABELS | FLAGS | IDENTIFIERS | {"mode", "ip"}


def unique_fields(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("Duplicate JSON field.")
    return obj


def positive(value) -> bool:
    return type(value) is int and 1 <= value <= MAX_ID


def code(value) -> bool:
    """Accept any state or error name, but no free text."""
    return isinstance(value, str) and re.fullmatch(r"[a-z][a-z0-9_]{0,39}", value) is not None


def image_slot(value) -> bool:
    return type(value) is int and 1 <= value <= IMAGE_SLOTS


def image_states(values) -> bool:
    return (
        isinstance(values, list)
        and len(values) == IMAGE_SLOTS
        and all(code(state) for state in values)
    )


def address(value) -> bool:
    if value is None:
        return True
    try:
        return isinstance(value, str) and str(IPv4Address(value)) == value
    except ValueError:
        return False


def encode(request_id: int, operation: str, fields: dict) -> bytes:
    request = {"v": 1, "id": request_id, "op": operation, **fields}
    data = json.dumps(request, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
    if len(data) > MAX_REQUEST:
        raise ValueError(f"USB request exceeds {MAX_REQUEST} bytes.")
    # Terminate a partial request on reconnect without letting it take effect.
    return (b"!\n" if operation == "hello" else b"") + data + b"\n"


def result(reply: dict) -> dict:
    if type(reply.get("v")) is not int or reply["v"] != 1:
        raise ProtocolError("Expected InkPanel USB protocol 1.")
    if reply.get("ok") is True and isinstance(reply.get("result"), dict):
        return reply["result"]
    error = reply.get("error")
    retry = reply.get("retry_after_ms")
    if (
        reply.get("ok") is False
        and code(error)
        and ("retry_after_ms" not in reply or positive(retry))
    ):
        raise DeviceError(error, retry)
    raise ProtocolError("Invalid InkPanel response.")


def saved(reply: dict) -> dict:
    if reply.get("saved") is not True or not positive(reply.get("revision")):
        raise ProtocolError("Save unconfirmed. Check the current settings before retrying.")
    return reply


def check_info(info: dict) -> None:
    for field in ("capabilities", "permissions", "panels"):
        if not isinstance(info.get(field), list) or not all(
            isinstance(s, str) for s in info[field]
        ):
            raise ProtocolError("Missing InkPanel device information.")
    caps, allowed = set(info["capabilities"]), set(info["permissions"])
    editable = "config" in caps
    if (
        not info.keys() >= INFO_KEYS
        or info["device"] != "InkPanel"
        or info["board"] != "Seeed Studio XIAO ESP32-C6"
        or not isinstance(info["firmware"], str)
        or len(info["firmware"]) > 31
        or not re.fullmatch(r"\d+\.\d+\.\d+(?:-[\w.-]+)?", info["firmware"], re.ASCII)
        or (info["width"], info["height"]) != SIZE
        or not isinstance(info["limits"], dict)
        or not info["limits"].items() >= LIMITS.items()
        or not {"weather", "calendar", "image"}.issubset(info["panels"])
        or not {"status", "monitor"} <= caps
        or not {"hello", "status"} <= allowed
        or ("image" in caps) != editable
        or (editable and "recover" in caps)
        or (
            not editable
            and (caps & {"management", "network", "reset", "push"} or "image.read" in allowed)
        )
        or any((op in allowed) != (cap in caps) for cap, ops in ACCESS.items() for op in ops)
    ):
        raise ProtocolError("Incompatible InkPanel device, firmware or USB capabilities.")


def check_status(status: dict, *, push: bool) -> None:
    if not status.keys() >= STATUS_KEYS:
        raise ProtocolError("Missing status fields.")
    for key in COUNTS | MEASUREMENTS | IDENTIFIERS:
        value = status[key]
        if value is None and key in MEASUREMENTS:
            continue
        if type(value) is not int or value < 0 or (key in IDENTIFIERS and value > MAX_ID):
            raise ProtocolError("Invalid status measurement or identifier.")
    if (
        not code(status["mode"])
        or not (status.get("activeTarget") is None or code(status["activeTarget"]))
        or type(status.get("quiet", False)) is not bool
        or any(type(status[k]) is not bool for k in FLAGS)
        or any(status[k] is not None and not code(status[k]) for k in LABELS)
        or not address(status["ip"])
        or (
            status["reset_id"]
            and (
                status["config_issue"] != "corrupt"
                or status["last_error"] != "config_unavailable"
                or status["saved_revision"]
            )
        )
    ):
        raise ProtocolError("Invalid device status.")
    if push or "push" in status:
        report = status.get("push")
        if (
            not isinstance(report, dict)
            or type(report.get("active")) is not bool
            or type(report.get("frame")) is not int
            or not 0 <= report["frame"] <= MAX_ID
            or not code(report.get("state"))
            or (report["state"] == "idle") != (report["frame"] == 0)
            or (report["active"] and report["state"] in ("idle", "queued", "refreshing", "failed"))
        ):
            raise ProtocolError("Invalid push status.")
