"""Build packed four-level artwork at the display's native resolution."""

from pathlib import Path

from PIL import Image

# How bright the four shades of the V2 panel look next to its white, as sRGB values. Read by eye
# from fields of black and white stripes, which gives 0.41 and 0.85 of the light of the paper.
SHADES = (0, 170, 237, 255)
INKS = {"BLACK": 0, "DARK": 1, "WHITE": 3}


def load_artwork(source: Path, size: tuple[int, int]) -> Image.Image:
    """Read calibrated PNG tones as shade indices without dithering again."""
    with Image.open(source) as image:
        if (
            image.size != size
            or image.mode != "L"
            or "transparency" in image.info
            or set(image.tobytes()) != set(SHADES)
        ):
            raise ValueError(f"{source} must use the four display shades at {size[0]}x{size[1]}")
        levels = [0] * 256
        for index, value in enumerate(SHADES):
            levels[value] = index
        return image.point(levels)


def ink_table(ink):
    """The nearest shade for each coverage from 0 to 256, on paper or on a black disc."""
    foreground = SHADES[INKS[ink]]
    paper = 0 if ink == "WHITE" else 255
    table = []
    for coverage in range(257):
        value = paper + (foreground - paper) * coverage / 256
        index = min(range(4), key=lambda i: abs(SHADES[i] - value))
        # Zero always means no ink, including in reversed digits.
        table.append(index if ink == "WHITE" else 3 - index)
    return table


def gray(ink):
    """The color of a shade in vector artwork."""
    return "#" + f"{SHADES[INKS[ink]]:02x}" * 3


def quantize(screen):
    """Draw vector artwork as shade indices."""
    nearest = [min(range(4), key=lambda i: abs(SHADES[i] - value)) for value in range(256)]
    return screen.grayscale().point(nearest)


def pack(shades):
    return bytes(
        (a << 6) | (b << 4) | (c << 2) | d for a, b, c, d in zip(*[iter(shades)] * 4, strict=True)
    )


def sprite(name, image, byte_array):
    """Write an image of shade indices, whose rows take whole bytes, as a sprite_t."""
    assert image.width % 4 == 0
    yield from byte_array(f"{name}_pixels", pack(image.tobytes()))
    yield f"static const sprite_t {name} = {{{name}_pixels, {image.width}, {image.height}}};"
