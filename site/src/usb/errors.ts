/** What went wrong with USB, in words that say what to do next. */
export function usbError(cause: unknown, selected = true, unplugged = false): string {
  const error = cause as Error;
  if (unplugged || (selected && error.name === "NotFoundError")) {
    return "USB disconnected. Reconnect the cable and select the port again.";
  }
  if (!selected && error.name === "NotFoundError") {
    return "No port selected.";
  }
  if (error.name === "SecurityError" || error.name === "NotAllowedError") {
    return "Allow serial port access in your browser and select the Espressif port.";
  }
  if (error.name === "NetworkError" || error.name === "InvalidStateError") {
    return "USB may be busy. Close other apps or tabs using the board and reconnect.";
  }
  return error.message || "Check the USB data cable and try again.";
}
