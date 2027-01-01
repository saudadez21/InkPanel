"""Temporary pictures do not change saved pictures or panel selection."""

import time

from .exceptions import DeviceError, PanelTimeout, ProtocolError
from .images import ImageSource, upload
from .protocol import positive


def _check_frame(ack: dict, frame: int) -> dict:
    if not positive(ack.get("frame")) or ack["frame"] != frame:
        raise ProtocolError("Unexpected frame in display acknowledgement.")
    return ack


class Display:
    def show(self, source: ImageSource, *, ttl_s: int | None = None, wait: bool = True) -> dict:
        """Push a picture and wait for this frame's result. Omit ttl_s to keep it."""
        if ttl_s is not None and not positive(ttl_s):
            raise ValueError("ttl_s must be an integer from 1 to 2147483647.")
        self._require("display.show")
        revision = self.status()["saved_revision"]
        if not revision:
            raise DeviceError("config_unavailable")
        fields = upload(self, revision, source)
        if ttl_s is not None:
            fields["ttl_s"] = ttl_s
        frame = fields["frame"]
        ack = _check_frame(self._request("display.show", **fields), frame)
        if not wait:
            return ack
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            push = self.status()["push"]
            if push["frame"] == frame:
                if push["state"] in ("shown", "skipped"):
                    return push
                if push["state"] == "failed":
                    raise DeviceError("display_failed")
            time.sleep(0.25)
        raise PanelTimeout(f"Frame {frame} was accepted. Check status for the display result.")

    def resume(self, *, frame: int | None = None) -> dict:
        """End a specific push, defaulting to the currently active frame."""
        self._require("display.resume")
        if frame is None:
            return self._resume_current()
        if not positive(frame):
            raise ValueError("Use a positive frame ID from show() or status().")
        return _check_frame(self._request("display.resume", frame=frame), frame)

    def _resume_current(self, revision: int | None = None) -> dict:
        status = self.status()
        if revision is not None and status["saved_revision"] != revision:
            raise DeviceError("stale_revision")
        push = status["push"]
        if not push["active"] and push["state"] not in ("queued", "refreshing"):
            return {}
        return self.resume(frame=push["frame"])

    def refresh(self) -> dict:
        """Request a full redraw of the current panel, even if its pixels match."""
        return self._request("display.refresh")
