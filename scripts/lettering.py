"""Original InkPanel lettering, sampled on the same pixel grid for every character."""

from math import ceil

from PIL import Image

from .raster import Screen

# Width between stroke centers, then pen path. Cap top is 0 and baseline is 10.
LETTERS = {
    "A": (8, "M0 10 L4 0 8 10 M1.5 6.6 H6.5"),
    "B": (6.4, "M0 0 V10 H3.7 C7.4 10 7.4 4.8 3.7 4.8 H0 M0 0 H3.4 C6.9 0 6.9 4.8 3.4 4.8"),
    "C": (7, "M7 2 C5 -1.6 0 -.5 0 4.1 V5.9 C0 10.5 5 11.6 7 8"),
    "D": (7, "M0 0 V10 H2.6 Q7 10 7 5.7 V4.3 Q7 0 2.6 0 Z"),
    "E": (5.7, "M5.7 0 H0 V10 H5.7 M0 4.85 H5"),
    "F": (5.7, "M5.7 0 H0 V10 M0 4.85 H5"),
    "G": (7.2, "M7 2 C5 -1.6 0 -.5 0 4.1 V5.9 C0 11.2 7.2 11.4 7.2 6.8 V5.5 H4.2"),
    "H": (7, "M0 0 V10 M7 0 V10 M0 4.9 H7"),
    "I": (0, "M0 0 V10"),
    "J": (5.8, "M5.8 0 V7.1 C5.8 11 0 11 0 7.4"),
    "K": (6.6, "M0 0 V10 M6.4 0 L0 6.4 M2.7 3.7 L6.6 10"),
    "L": (5.6, "M0 0 V10 H5.6"),
    "M": (9, "M0 10 V0 L4.5 7 9 0 V10"),
    "N": (7, "M0 10 V0 L7 10 V0"),
    "O": (
        7.4,
        "M3.7 0 C1.3 0 0 1.8 0 4 V6 C0 8.2 1.3 10 3.7 10 S7.4 8.2 7.4 6 V4 C7.4 1.8 6.1 0 3.7 0 Z",
    ),
    "P": (6.5, "M0 10 V0 H3.5 C7.5 0 7.5 5.7 3.5 5.7 H0"),
    "Q": (
        7.4,
        "M3.7 0 C1.3 0 0 1.8 0 4 V6 C0 8.2 1.3 10 3.7 10 S7.4 8.2 7.4 6 V4 C7.4 1.8 6.1 0 "
        "3.7 0 Z M4.7 7.1 L7.6 10.6",
    ),
    "R": (6.5, "M0 10 V0 H3.5 C7.5 0 7.5 5.4 3.5 5.4 H0 M3.4 5.4 L6.5 10"),
    "S": (
        6.4,
        "M6.1 1.55 C4.8 -.9 .15 -.4 .15 2.38 C.15 5.75 6.4 4.1 6.4 7.4 C6.4 10.7 1.4 10.8 0 8.2",
    ),
    "T": (7, "M0 0 H7 M3.5 0 V10"),
    "U": (6.8, "M0 0 V6.6 C0 11.2 6.8 11.2 6.8 6.6 V0"),
    "V": (7.8, "M0 0 L3.9 10 7.8 0"),
    "W": (11, "M0 0 L2.65 10 5.5 .7 8.35 10 11 0"),
    "X": (7, "M0 0 L7 10 M0 10 L7 0"),
    "Y": (7.4, "M0 0 L3.7 5.5 7.4 0 M3.7 5.5 V10"),
    "Z": (6.5, "M0 0 H6.5 L0 10 H6.5"),
    "0": (
        6.6,
        "M3.3 0 C.8 0 0 2.1 0 4.8 V5.2 C0 7.9 .8 10 3.3 10 S6.6 7.9 6.6 5.2 V4.8 C6.6 2.1 "
        "5.8 0 3.3 0Z",
    ),
    "1": (3.6, "M0 2.35 L3.6 0 V10"),
    "2": (6.6, "M.1 2.4 C.9 -1.4 6.5 -.5 6.5 2.55 C6.5 4.64 4.4 5.95 0 10 H6.6"),
    "3": (
        6.6,
        "M.3 1.9 C1.2 -.8 6.1 -.7 6.1 2.25 C6.1 3.85 4.85 4.72 2.63 4.72 C5 4.72 6.6 5.62 "
        "6.6 7.35 C6.6 10.65 1.05 10.96 0 8",
    ),
    "4": (7, "M5.55 10 V0 H5 L0 6.9 H7"),
    "5": (6.4, "M5.95 0 H.8 L.37 4.78 C2.4 2.97 6.4 3.6 6.4 6.8 C6.4 10.5 1.7 11.15 0 8.32"),
    "6": (
        6.4,
        "M5.8 1.1 C4.9 -.2 .8 -1.5 .1 4.4 C-.27 7.85 .6 10 3.35 10 C7.35 10 7.39 3.98 "
        "3.35 3.98 Q1.3 3.98 .15 5.7",
    ),
    "7": (6.5, "M0 0 H6.5 L1.6 10"),
    "8": (
        6.4,
        "M3.2 4.65 C-.56 4.65 -.56 0 3.2 0 C6.95 0 6.95 4.65 3.2 4.65 C-1.05 4.65 -1.05 "
        "10 3.2 10 C7.45 10 7.45 4.65 3.2 4.65Z",
    ),
    "9": (
        6.4,
        "M.6 8.9 C1.5 10.2 5.6 11.5 6.3 5.6 C6.67 2.15 5.8 0 3.05 0 C-.95 0 -.99 6.02 "
        "3.05 6.02 Q5.1 6.02 6.25 4.3",
    ),
    "a": (
        5.8,
        "M.45 4 Q1.4 3 3.1 3 Q5.8 3 5.8 5.7 V10 M5.8 6.1 H2.9 Q0 6.1 0 8.1 Q0 10 2.45 10 "
        "Q4.7 10 5.8 8.2",
    ),
    "b": (6, "M0 0 V10 M0 6.5 C0 1.8 6 1.8 6 6.5 S0 11.2 0 6.5"),
    "c": (5.65, "M5.65 4.25 C3.7 1.6 0 3.35 0 6.5 C0 9.65 3.7 11.4 5.65 8.75"),
    "d": (6, "M6 0 V10 M6 6.5 C6 1.8 0 1.8 0 6.5 S6 11.2 6 6.5"),
    "e": (6, "M5.7 9 C3.8 11 0 10 0 6.5 C0 1.9 6 1.75 6 6.3 H0"),
    "f": (4.5, "M4.5 0 H3.65 Q1.5 0 1.5 2.5 V10 M0 3.3 H4.4"),
    "g": (6, "M6 3 V10 Q6 13 3 13 Q1.5 13 .55 12 M6 6.5 C6 1.8 0 1.8 0 6.5 S6 11.2 6 6.5"),
    "h": (5.6, "M0 0 V10 M0 5.8 C.4 2.4 5.6 1.5 5.6 5.65 V10"),
    "i": (0, "M0 3.15 V10 M0 .1 V.4"),
    "j": (2.2, "M2.2 3.15 V10 Q2.2 13 0 13 M2.2 .1 V.4"),
    "k": (5.5, "M0 0 V10 M5.2 3 L0 7.7 M2.25 5.65 L5.5 10"),
    "l": (0, "M0 0 V10"),
    "m": (10, "M0 3 V10 M0 5.6 C.5 2.25 5 1.7 5 5.4 V10 M5 5.6 C5.5 2.25 10 1.7 10 5.4 V10"),
    "n": (5.6, "M0 3 V10 M0 5.8 C.4 2.4 5.6 1.5 5.6 5.65 V10"),
    "o": (6.3, "M3.15 3 C-1 3 -1 10 3.15 10 S7.3 3 3.15 3Z"),
    "p": (6, "M0 3 V13 M0 6.5 C0 1.8 6 1.8 6 6.5 S0 11.2 0 6.5"),
    "q": (6, "M6 3 V13 M6 6.5 C6 1.8 0 1.8 0 6.5 S6 11.2 6 6.5"),
    "r": (3.9, "M0 3 V10 M0 6 Q.8 3 3.9 3"),
    "s": (
        5.1,
        "M4.85 3.9 C3.6 2.6 .1 2.65 .1 4.65 C.1 7.2 5.1 5.8 5.1 8.2 C5.1 10.4 1.5 10.5 0 9.05",
    ),
    "t": (4, "M1.2 1 V7.7 Q1.2 10 3.25 10 H4 M0 3.2 H4"),
    "u": (5.6, "M5.6 3 V10 M5.6 7.2 C5.2 10.6 0 11.5 0 7.35 V3"),
    "v": (6, "M0 3 L3 10 6 3"),
    "w": (9, "M0 3 L2.2 10 4.5 3.5 6.8 10 9 3"),
    "x": (5.7, "M0 3 L5.7 10 M5.7 3 L0 10"),
    "y": (6, "M0 3 L3 10 M6 3 L2.55 11.25 Q1.9 13 0 13"),
    "z": (5, "M0 3 H5 L0 10 H5"),
    "-": (4.6, "M0 5.7 H4.6"),
    "/": (4.5, "M0 10.65 L4.5 -.65"),
    ":": (0, "M0 3.1 V3.45 M0 8.15 V8.5"),
    ".": (0, "M0 9.6 V10"),
    ",": (1, "M1 9.5 L0 11.85"),
    "%": (8, "M.25 10 L7.75 0 M1.65 .2 a1.65 1.85 0 1 0 .001 0 M6.35 6.1 a1.65 1.85 0 1 0 .001 0"),
    "+": (6, "M0 5 H6 M3 2 V8"),
    "?": (6, "M0 2.2 C0 -1 6 -1 6 2.45 Q6 4 4.2 5 Q3 5.6 3 6.8 M3 9.7 V10"),
    "'": (0.8, "M.8 0 L0 2.5"),
    "(": (2.8, "M2.8 0 Q-2.8 5.6 2.8 11.2"),
    ")": (2.8, "M0 0 Q5.6 5.6 0 11.2"),
    "&": (
        8,
        "M8 10 L2.1 3.5 C-.8 .1 5.5 -1.6 5.5 1.9 C5.5 4.5 0 4.6 0 7.4 C0 11.3 6.6 11 7.75 5.5",
    ),
    "!": (0, "M0 0 V6.4 M0 9.7 V10"),
    '"': (3.8, "M.8 0 L0 2.5 M3.8 0 L3 2.5"),
    "#": (8.8, "M3.2 0 L1.6 10 M7.2 0 L5.6 10 M.6 3.3 H8.8 M0 6.7 H8.2"),
    "$": (
        7.5,
        "M7.25 2.1 C6.3 .3 .25 .4 .25 2.9 C.25 5.9 7.5 4.1 7.5 7.1 C7.5 9.6 1.4 9.7 0 7.9 "
        "M3.75 -.4 V10.8",
    ),
    "*": (6.4, "M3.2 .2 V7.4 M0 2 L6.4 5.6 M0 5.6 L6.4 2"),
    ";": (1, "M1 3.1 V3.45 M1 8.15 L0 10.8"),
    "<": (6.4, "M6.4 1.3 L0 5 6.4 8.7"),
    "=": (6.4, "M0 3.1 H6.4 M0 6.9 H6.4"),
    ">": (6.4, "M0 1.3 L6.4 5 0 8.7"),
    "@": (
        10.6,
        "M8.6 9.9 C4.8 12 .1 10.2 .1 5.5 C.1 -1.7 10.6 -1.7 10.6 5.4 "
        "C10.6 8.9 7.3 9.3 7.3 6.8 V3.2 M7.3 5.5 C7.3 2 3.1 2 3.1 5.5 S7.3 9 7.3 5.5",
    ),
    "[": (2.8, "M2.8 0 H0 V11.2 H2.8"),
    "\\": (4.5, "M0 -.65 L4.5 10.65"),
    "]": (2.8, "M0 0 H2.8 V11.2 H0"),
    "^": (6.2, "M0 4.5 L3.1 0 6.2 4.5"),
    "_": (7.4, "M0 11.6 H7.4"),
    "`": (1.8, "M0 0 L1.8 2.1"),
    "{": (4.4, "M4.4 0 Q2 0 2 2.4 V3.5 Q2 5.6 0 5.6 Q2 5.6 2 7.7 V8.8 Q2 11.2 4.4 11.2"),
    "|": (0, "M0 0 V12"),
    "}": (4.4, "M0 0 Q2.4 0 2.4 2.4 V3.5 Q2.4 5.6 4.4 5.6 Q2.4 5.6 2.4 7.7 V8.8 Q2.4 11.2 0 11.2"),
    "~": (7.5, "M0 6.5 C1.8 .8 5.7 9.2 7.5 3.5"),
}


def _stroke(screen, path, sx, sy, weight, top):
    screen.raw(
        f'<path d="{path}" transform="translate({round(weight) / 2} {top}) scale({sx} {sy})" '
        f'stroke="black" fill="none" stroke-width="{weight / sy}"/>'
    )


def _letter(screen, ch, height, weight):
    sy = (height - weight) / 10
    if ch == "%" and height <= 12:
        # Keep the two counters distinct from the diagonal on the smallest faces.
        last = height - 3
        for x, y in ((0, 0), (last - 2, last)):
            screen.rect(x, y, 3, 3)
            screen.rect(x + 1, y + 1, 1, 1, "white")
        for y in range(height):
            screen.rect(last - round(y * last / (height - 1)), y, 1, 1)
    else:
        width, path = LETTERS[ch]
        # Snap vertical stems to a consistent pixel phase, including repeated 1s.
        sx = round(width * sy) / width if width else sy
        stroke = max(1, round(height * 0.09)) if ch == "%" else weight
        if ch in "#$@*":
            stroke = max(1.4, height * 0.115)
        _stroke(screen, path, sx, sy, stroke, weight / 2)


def glyphs(height, weight):
    """Yield code, ink width and an MSB-first image. The caller adds tracking."""
    if not 0 < weight < height:
        raise ValueError("Stroke width must be positive and less than cap height")

    chars = sorted(LETTERS)
    rows = ceil(height * 1.35)
    # Render one strip with a gutter around each glyph for stroke overhang.
    pitch = ceil(height * 1.2) + 6
    sheet = Screen(pitch * len(chars), rows + 4)
    for i, ch in enumerate(chars):
        sheet.begin(i * pitch + 3, 2)
        _letter(sheet, ch, height, weight)
        sheet.end()

    strip = sheet.render()
    yield 32, round(height * 0.23), Image.new("1", (1, 1), 255)
    for i, ch in enumerate(chars):
        cell = strip.crop((i * pitch, 2, (i + 1) * pitch, 2 + rows))
        bounds = cell.convert("L").point(lambda value: 255 - value).getbbox()
        if not bounds:
            raise ValueError(f"Empty glyph {ch!a} at {height}px")
        left, _, right, _ = bounds
        yield ord(ch), right - left, cell.crop((left, 0, right, rows))
