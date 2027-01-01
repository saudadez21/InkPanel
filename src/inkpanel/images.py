"""Four-level grayscale images, shared RAM transfers and persistent picture slots."""

import os
import re
import zlib
from bisect import bisect_right
from itertools import pairwise

from PIL import Image, ImageOps

from .exceptions import ProtocolError
from .protocol import (
    CHUNK_BYTES,
    FRAME_BYTES,
    IMAGE_SLOTS,
    SHADES,
    SIZE,
    image_slot,
    image_states,
    positive,
    saved,
)

ImageSource = str | os.PathLike[str] | Image.Image
# Share of the light that an sRGB value gives. The dots of a pattern mix as light.
_LIGHT = tuple(
    ((i / 255 + 0.055) / 1.055) ** 2.4 if i > 10 else i / 255 / 12.92 for i in range(256)
)
_TONES = tuple(_LIGHT[shade] for shade in SHADES)
_MIDPOINTS = tuple((a + b) / 2 for a, b in pairwise(_TONES))


def _custom(slot, snapshot):
    patch = {"panel": "image", "imageSource": "custom", "imageSlot": slot}
    schedule = snapshot["settings"]["schedule"]
    if schedule["mode"] != "manual":
        patch["schedule"] = {**schedule, "mode": "manual"}
    return patch


def _dither(image: Image.Image) -> bytes:
    """Floyd-Steinberg on the light that the panel's shades give back."""
    width, height = SIZE
    pixels = image.load()
    packed = bytearray(FRAME_BYTES)
    # Guard cells on either end discard error outside the current scanline.
    row = [0.0] * (width + 2)
    for y in range(height):
        below = [0.0] * (width + 2)
        for x in range(width):
            r, g, b, _ = pixels[x, y]
            luma = (299 * r + 587 * g + 114 * b) / 1000
            # Preserve solid black and white, including white padding.
            if luma == 0 or luma == 255:
                level = 0 if luma == 0 else 3
            else:
                value = _LIGHT[int(luma + 0.5)] + row[x + 1]
                level = bisect_right(_MIDPOINTS, value)
                error = value - _TONES[level]
                row[x + 2] += 7 * error / 16
                below[x] += 3 * error / 16
                below[x + 1] += 5 * error / 16
                below[x + 2] += error / 16
            packed[(y * width + x) // 4] |= level << (6 - 2 * (x % 4))
        row = below
    return bytes(packed)


def unpack_frame(pixels: bytes) -> Image.Image:
    """Map packed shade indices to a grayscale Pillow image."""
    image = Image.frombytes("L", SIZE, pixels, "raw", "L;2")
    return image.point([SHADES[i // 85] for i in range(256)])


def _pixels(source: ImageSource) -> bytes:
    if not isinstance(source, Image.Image):
        with Image.open(source) as image:
            return _pixels(image)
    # Preserve the whole picture. The device applies theme and mounting rotation.
    image = ImageOps.exif_transpose(source).convert("RGBA")
    fitted = ImageOps.pad(image, SIZE, method=Image.Resampling.LANCZOS)
    white = Image.new("RGBA", SIZE, "white")
    white.alpha_composite(fitted)
    return _dither(white)


def _crc(pixels: bytes) -> str:
    return f"{zlib.crc32(pixels):08x}"


def upload(panel, revision: int, source: ImageSource) -> dict:
    """Stage a complete frame. A separate command commits or displays it."""
    pixels = _pixels(source)
    checksum = _crc(pixels)
    fields = {"revision": revision}
    for offset in range(0, FRAME_BYTES, CHUNK_BYTES):
        block = pixels[offset : offset + CHUNK_BYTES]
        ack = panel._request("transfer.write", **fields, offset=offset, data=block.hex())
        frame = ack.get("frame")
        if (
            not positive(frame)
            or type(ack.get("offset")) is not int
            or (offset and frame != fields["frame"])
            or ack.get("offset") != offset + len(block)
        ):
            raise ProtocolError("Invalid frame or offset during image upload.")
        fields["frame"] = frame
    if ack.get("crc32") != checksum:
        raise ProtocolError("Image upload CRC-32 mismatch.")
    return {**fields, "crc32": checksum}


class Images:
    def __init__(self, panel):
        self._panel = panel

    def _snapshot(self):
        result = self._panel._request("image.list")
        if not positive(result.get("revision")) or not image_states(result.get("images")):
            raise ProtocolError("Invalid image list.")
        return result

    def _target(self, operation, slot, *, select=False):
        if not image_slot(slot):
            raise ValueError(f"Choose a slot from 1 to {IMAGE_SLOTS}.")
        self._panel._require(operation)
        return self._panel.config.get() if select else self._snapshot()

    def list(self) -> list[dict]:
        """Return all slots in order, including empty ones."""
        return [
            {"slot": slot, "state": state}
            for slot, state in enumerate(self._snapshot()["images"], start=1)
        ]

    def save(
        self, source: ImageSource, *, slot: int, show: bool = False, replace: bool = False
    ) -> dict:
        """Save a picture. Use replace=True to overwrite an occupied slot."""
        snapshot = self._target("image.save", slot, select=show is True)
        if snapshot["images"][slot - 1] != "empty" and replace is not True:
            raise ValueError(f"To overwrite slot {slot}, pass replace=True.")
        fields = upload(self._panel, snapshot["revision"], source)
        if show is True:
            fields["patch"] = _custom(slot, snapshot)
        return saved(self._panel._request("image.save", slot=slot, **fields))

    def show(self, slot: int) -> dict:
        """Select a saved picture in manual mode."""
        snapshot = self._target("config.set", slot, select=True)
        selection, _ = self._panel.config._apply(snapshot, _custom(slot, snapshot), write=True)
        if not selection["saved"] and "display.resume" in self._panel.info()["permissions"]:
            # The photo is already selected. A push may still be covering it.
            self._panel._resume_current(selection["revision"])
        return selection

    def delete(self, slot: int, *, confirm: bool) -> dict:
        """Permanently erase a saved picture after explicit confirmation."""
        if confirm is not True:
            raise ValueError("To delete the saved picture, pass confirm=True.")
        revision = self._target("image.delete", slot)["revision"]
        return saved(self._panel._request("image.delete", revision=revision, slot=slot))

    def read(self, slot: int) -> Image.Image:
        """Read and verify the saved picture as an upright grayscale Pillow image."""
        panel = self._panel
        revision = self._target("image.read", slot)["revision"]
        meta = panel._request("image.read", revision=revision, slot=slot)
        frame, checksum = meta.get("frame"), meta.get("crc32")
        if (
            not positive(frame)
            or type(meta.get("bytes")) is not int
            or meta.get("bytes") != FRAME_BYTES
            or not isinstance(checksum, str)
            or not re.fullmatch("[0-9a-f]{8}", checksum)
        ):
            raise ProtocolError("Invalid saved image metadata.")
        pixels = bytearray()
        for offset in range(0, FRAME_BYTES, CHUNK_BYTES):
            chunk = panel._request("transfer.read", frame=frame, offset=offset)
            data = chunk.get("data")
            if (
                not positive(chunk.get("frame"))
                or chunk["frame"] != frame
                or type(chunk.get("offset")) is not int
                or chunk.get("offset") != offset
                or not isinstance(data, str)
                or len(data) != 2 * min(CHUNK_BYTES, FRAME_BYTES - offset)
                or not re.fullmatch("[0-9a-f]+", data)
            ):
                raise ProtocolError("Invalid frame, offset or image data during download.")
            pixels.extend(bytes.fromhex(data))
        if _crc(pixels) != checksum:
            raise ProtocolError("Image download CRC-32 mismatch.")
        return unpack_frame(bytes(pixels))
