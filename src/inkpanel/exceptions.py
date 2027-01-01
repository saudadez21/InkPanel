"""Errors raised by the InkPanel USB client."""


class InkPanelError(Exception):
    """Base class for device, connection and protocol errors."""


class ConnectionError(InkPanelError):
    """No unique device, unavailable serial port or interrupted USB connection."""


class PanelTimeout(InkPanelError):
    """The outcome is unknown. Check the device before retrying a write."""


class ProtocolError(InkPanelError):
    """Unexpected reply, incompatible firmware or invalid frame data."""


class DeviceError(InkPanelError):
    """A device operation failed or is unavailable in this session."""

    def __init__(self, code: str, retry_after_ms: int | None = None):
        self.code = code
        self.retry_after_ms = retry_after_ms
        message = f"InkPanel reported {code}."
        if retry_after_ms is not None:
            message += f" Retry after {retry_after_ms} ms."
        super().__init__(message)
