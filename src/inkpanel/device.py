"""Synchronous InkPanel sessions over USB Serial/JTAG."""

import math
from collections.abc import Iterator
from contextlib import ExitStack
from copy import deepcopy
from typing import Self

from . import protocol, transport
from .config import Config
from .display import Display
from .exceptions import ConnectionError, DeviceError, InkPanelError, ProtocolError
from .images import Images
from .network import Management, Network


class InkPanel(Display):
    """Connect to one running InkPanel. Use as a context manager to release USB."""

    def __init__(self, port: str, *, timeout: float = 3.5):
        if not math.isfinite(timeout) or timeout <= 0:
            raise ValueError("USB timeout must be positive and finite.")
        self.port = port
        self._transport = transport.Transport(port, timeout)
        try:
            self._info = self._transport.request("hello")
            protocol.check_info(self._info)
            self.config = Config(self)
            self.network = Network(self)
            self.management = Management(self)
            self.images = Images(self)
        except BaseException:
            self.close()
            raise

    @classmethod
    def _discover(cls, stack: ExitStack) -> list[Self]:
        found = []
        for port in transport.candidates():
            try:
                found.append(stack.enter_context(cls(port)))
            except InkPanelError:
                continue
        return found

    @classmethod
    def ports(cls) -> list[str]:
        """Return only Espressif USB ports that answer an InkPanel handshake."""
        with ExitStack() as stack:
            return [panel.port for panel in cls._discover(stack)]

    @classmethod
    def auto(cls) -> Self:
        """Connect if exactly one board answers. List the choices otherwise."""
        with ExitStack() as stack:
            found = cls._discover(stack)
            if not found:
                raise ConnectionError("No InkPanel found. Check USB or specify a port.")
            if len(found) > 1:
                ports = ", ".join(panel.port for panel in found)
                raise ConnectionError(f"Multiple InkPanels found. Choose a port from {ports}.")
            stack.pop_all()  # Keep the same verified connection.
            return found[0]

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def close(self) -> None:
        """Release USB without resetting the board or ending a temporary picture."""
        self._transport.close()

    def _require(self, operation: str) -> None:
        if operation not in self._info["permissions"]:
            raise DeviceError("unavailable")

    def _request(self, operation: str, **fields) -> dict:
        self._require(operation)
        return self._transport.request(operation, **fields)

    def info(self) -> dict:
        """Return the connection's handshake without invalidating pending work."""
        return deepcopy(self._info)

    def status(self) -> dict:
        """Read live diagnostics, settings revisions and display progress."""
        status = self._request("status")
        protocol.check_status(status, push="push" in self._info["capabilities"])
        return status

    def monitor(self) -> Iterator[dict]:
        """Yield USB event hints. Read status() for the latest snapshot."""
        return self._transport.monitor()

    def prepare_reset(self) -> dict:
        """Request a one-time reset code for the current saved revision."""
        self._require("system.reset.prepare")
        revision = self.config.get()["revision"]
        ticket = self._request("system.reset.prepare", revision=revision)
        if not all(protocol.positive(ticket.get(key)) for key in ("reset_id", "expires_ms")):
            raise ProtocolError("Invalid reset confirmation.")
        return {**ticket, "revision": revision}

    def reset(self, *, revision: int, confirm: int) -> dict:
        """Erase saved pictures, network and preferences and replace the hotspot password."""
        if not protocol.positive(revision) or not protocol.positive(confirm):
            raise ValueError("Use revision and reset_id from prepare_reset().")
        return protocol.saved(self._request("system.reset", revision=revision, confirm=confirm))

    def recover(self, *, confirm: int) -> dict:
        """Replace a corrupt profile, including its saved picture references."""
        self._require("config.recover")
        status = self.status()
        if (
            status.get("config_issue") != "corrupt"
            or not protocol.positive(confirm)
            or status["reset_id"] != confirm
        ):
            raise ValueError("Recovery requires a corrupt profile and its current reset_id.")
        reply = self._request("config.recover", confirm=confirm)
        if reply.get("restart") is not True:
            raise ProtocolError("Unconfirmed recovery. Check device status.")
        return reply
