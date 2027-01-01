"""One outstanding request per serial port. Never replay a timed-out write."""

import json
import secrets
import time
from collections import deque
from collections.abc import Iterator
from threading import Lock

import serial
from serial.tools import list_ports

from . import protocol
from .exceptions import ConnectionError, PanelTimeout


def candidates() -> list[str]:
    """Limit automatic handshakes to Espressif USB Serial/JTAG ports."""
    return sorted(
        port.device for port in list_ports.comports() if (port.vid, port.pid) == (0x303A, 0x1001)
    )


class Transport:
    def __init__(self, port: str, timeout: float):
        self._lock = Lock()
        self._timeout = timeout
        self._id = secrets.randbelow(protocol.MAX_ID)
        self._events = deque(maxlen=32)
        self._buffer = bytearray()
        self._discard = False
        # Configure inactive lines before opening. Never pulse either reset signal.
        self._serial = serial.Serial(
            baudrate=115200, timeout=min(timeout, 0.1), write_timeout=timeout, exclusive=True
        )
        self._serial.dtr = self._serial.rts = False
        self._serial.port = port
        try:
            self._serial.open()
        except OSError:
            raise ConnectionError(
                f"Could not open {port}. Check USB and close other tools."
            ) from None

    def close(self) -> None:
        self._serial.close()

    def _receive(self) -> dict | None:
        """Poll once, framing bytes before decoding UTF-8 across split reads."""
        end = self._buffer.find(b"\n")
        if end < 0:
            # Reserve one byte for CR. Never parse a suffix of an oversized line.
            if len(self._buffer) > protocol.MAX_RESPONSE + 1:
                self._discard = True
                self._buffer.clear()
            try:
                self._buffer.extend(self._serial.read(min(self._serial.in_waiting, 4096) or 1))
            except OSError:
                raise ConnectionError("USB disconnected. Reconnect the panel.") from None
            return None

        line = self._buffer[:end].removesuffix(b"\r")
        del self._buffer[: end + 1]
        if self._discard or not line or len(line) > protocol.MAX_RESPONSE:
            self._discard = False
            return None
        try:
            message = json.loads(line.decode("utf-8"), object_pairs_hook=protocol.unique_fields)
        except (ValueError, RecursionError):
            return None
        if not isinstance(message, dict):
            return None
        if "event" in message:
            event = message["event"]
            if (
                "id" not in message
                and type(message.get("v")) is int
                and message["v"] == 1
                and isinstance(event, str)
                and event in protocol.EVENTS
            ):
                self._events.append({"v": 1, "event": event})
            return None
        return message

    def request(self, operation: str, **fields) -> dict:
        with self._lock:
            self._id = self._id % protocol.MAX_ID + 1
            data = protocol.encode(self._id, operation, fields)
            deadline = time.monotonic() + self._timeout
            try:
                written = self._serial.write(data)
            except serial.SerialTimeoutException:
                written = 0
            except OSError:
                raise ConnectionError("USB write interrupted. Check device state.") from None
            while written == len(data) and time.monotonic() < deadline:
                message = self._receive()
                if message and type(message.get("id")) is int and message["id"] == self._id:
                    return protocol.result(message)
            raise PanelTimeout(f"{operation} timed out. Reconnect and check state before retrying.")

    def monitor(self) -> Iterator[dict]:
        while True:
            with self._lock:
                if not self._events:
                    self._receive()
                    continue
                event = self._events.popleft()
            yield event
