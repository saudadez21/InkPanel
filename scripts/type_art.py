"""Generate pixel-aligned four-level glyph masks and spacing for Weather and Calendar."""

from itertools import accumulate, pairwise
from math import ceil, floor
from pathlib import Path
from string import digits

from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

from .gray import ink_table, pack

OUTPUT = Path("firmware/components/graphics/generated/type.inc")
PART = 16  # Parts of a pixel, for coverage and for the pen.
ASCII = "".join(map(chr, range(32, 127)))
MINUS, DEGREE, DASH = "\u2212", "\xb0", "\u2013"
# A face without a hyphen has the minus in its place. One other sign can follow the letters.
CODES = {MINUS: "-", DEGREE: "\x7f", DASH: "\x7f"}

BLACK = ("BLACK",)
HERO = {"wght": 550, "opsz": 46}
# Name, font, height of the capitals, characters, inks, axes and options. Faces measured by "1"
# have figures only. "cell" sets figures in equal columns and "space" widens the word space.
FACES = [
    ("hero", "newsreader", 72, digits + MINUS, BLACK, HERO, {"by": "1", "minus": 0.8}),
    ("hero_medium", "newsreader", 54, digits + MINUS, BLACK, HERO, {"by": "1", "minus": 0.8}),
    ("hero_small", "newsreader", 44, digits + MINUS, BLACK, HERO, {"by": "1", "minus": 0.8}),
    ("count", "newsreader", 30, digits, BLACK, {"wght": 580, "opsz": 30}, {"by": "1"}),
    ("count_small", "newsreader", 20, digits + ".", BLACK, {"wght": 550, "opsz": 12}, {"by": "1"}),
    ("title", "panel-serif", 20, ASCII, BLACK, {"wght": 480, "opsz": 26}, {}),
    ("name", "panel-serif", 14, ASCII, BLACK, {"wght": 500, "opsz": 16}, {}),
    ("name_small", "panel-serif", 11, ASCII, BLACK, {"wght": 530, "opsz": 11}, {"space": 1}),
    ("year", "panel-serif", 14, digits, ("DARK",), {"wght": 620, "opsz": 16}, {"by": "1"}),
    ("data", "panel-sans", 12, digits + ":" + MINUS + DEGREE, BLACK, {"wght": 470}, {"cell": 9}),
    (
        "strong",
        "panel-sans",
        12,
        digits + "CF" + MINUS + DEGREE,
        ("BLACK", "DARK", "WHITE"),
        {"wght": 620},
        {"cell": 9},
    ),
    ("small", "panel-sans", 9, ASCII + DASH, BLACK, {"wght": 460}, {"space": 2}),
    ("small_strong", "panel-sans", 9, digits + "%Sau", ("BLACK", "DARK"), {"wght": 660}, {}),
]


def _lookups(table, tag):
    """The subtables that a feature of the font uses, in order."""
    records = [r.Feature for r in table.FeatureList.FeatureRecord if r.FeatureTag == tag]
    for index in sorted({i for feature in records for i in feature.LookupListIndex}):
        for sub in table.LookupList.Lookup[index].SubTable:
            yield getattr(sub, "ExtSubTable", sub)


def _kerning(font):
    """Return the space between two glyphs in font units."""
    pairs, classes = {}, []
    for sub in _lookups(font["GPOS"].table, "kern"):
        if sub.LookupType == 2 and sub.Format == 1:
            for first, group in zip(sub.Coverage.glyphs, sub.PairSet, strict=True):
                for r in group.PairValueRecord:
                    pairs.setdefault((first, r.SecondGlyph), getattr(r.Value1, "XAdvance", 0))
        elif sub.LookupType == 2:
            classes.append(sub)

    def kern(a, b):
        if (a, b) in pairs:
            return pairs[a, b]
        for sub in classes:
            if a in sub.Coverage.glyphs:
                row = sub.Class1Record[sub.ClassDef1.classDefs.get(a, 0)]
                value = row.Class2Record[sub.ClassDef2.classDefs.get(b, 0)].Value1
                if getattr(value, "XAdvance", 0):
                    return value.XAdvance
        return 0

    return kern


def _outline(glyphs, name, stretch=1):
    pen = DecomposingRecordingPen(glyphs)
    glyphs[name].draw(TransformPen(pen, (stretch, 0, 0, 1, 0, 0)))
    return pen.value


def _heights(outline):
    return sorted({p[1] for _, points in outline for p in points if p})


def _level(outline):
    """Heights at which an edge runs level, such as the foot of a stem."""
    found, last = set(), None
    for op, points in outline:
        for p in points:
            if p and last and p[1] == last[1] and abs(p[0] - last[0]) > 20:
                found.add(p[1])
            last = p or last
        if op in ("closePath", "endPath"):
            last = None
    return found


def _polygons(outline):
    """Straighten the curves of a TrueType outline."""
    lines = []
    for op, points in outline:
        if op == "moveTo":
            lines.append([points[0]])
        elif op == "lineTo":
            lines[-1].append(points[0])
        elif op == "qCurveTo":
            points = list(points)
            if points[-1] is None:  # A closed curve without a point on it.
                points.pop()
                start = tuple((a + b) / 2 for a, b in zip(points[-1], points[0], strict=True))
                points.append(start)
                lines.append([start])
            start = lines[-1][-1]
            for i, control in enumerate(points[:-1]):
                end = points[-1]
                if i < len(points) - 2:
                    end = tuple((a + b) / 2 for a, b in zip(control, points[i + 1], strict=True))
                for t in (n / 8 for n in range(1, 9)):
                    lines[-1].append(
                        tuple(
                            (1 - t) ** 2 * a + 2 * t * (1 - t) * b + t * t * c
                            for a, b, c in zip(start, control, end, strict=True)
                        )
                    )
                start = end
    return lines


def _between(knots, y, scale):
    """Move a height with the fitted lines around it."""
    if not knots:
        return y * scale
    if y <= knots[0][0]:
        return knots[0][1] + (y - knots[0][0]) * scale
    for (a, low), (b, high) in pairwise(knots):
        if y <= b:
            return low + (y - a) * (high - low) / (b - a)
    return knots[-1][1] + (y - knots[-1][0]) * scale


def _fill(lines, base, top, columns, rows):
    """Count the filled samples left of each column, for each row of pixels.

    Overlapping parts of a letter count once (non-zero winding).
    """
    turns = [[] for _ in range(rows * PART)]
    for line in lines:
        for (xa, ya), (xb, yb) in pairwise([*line, line[0]]):
            xa, ya, xb, yb = (
                (xa - base) * PART,
                (ya - top) * PART,
                (xb - base) * PART,
                (yb - top) * PART,
            )
            for row in range(
                max(0, ceil(min(ya, yb) - 0.5)), min(len(turns), ceil(max(ya, yb) - 0.5))
            ):
                x = xa + (row + 0.5 - ya) * (xb - xa) / (yb - ya)
                turns[row].append((ceil(x - 0.5), 1 if yb > ya else -1))
    result = []
    for y in range(rows):
        edges = [0] * (columns * PART + 1)
        for row in turns[y * PART : (y + 1) * PART]:
            winding = 0
            for x, turn in sorted(row):
                edges[x] += (winding + turn != 0) - (winding != 0)
                winding += turn
        result.append([0, *accumulate(accumulate(edges))])
    return result


def _draw(lines, still):
    """Return left, top, rows of coverage (0 to 256) and the shift that gives the sharpest stems."""
    xs, ys = [x for line in lines for x, _ in line], [y for line in lines for _, y in line]
    top, bottom = floor(min(ys) + 1e-6), ceil(max(ys) - 1e-6)
    base = floor(min(xs)) - 1
    counts = _fill(lines, base, top, ceil(max(xs)) + 2 - base, bottom - top)
    best = None
    for shift in (0,) if still else range(-PART // 2, PART // 2):
        left = floor(min(xs) + shift / PART + 1e-6)
        right = ceil(max(xs) + shift / PART - 1e-6)
        edges = [(x - base) * PART - shift for x in range(left, right + 1)]
        ink = [[row[b] - row[a] for a, b in pairwise(edges)] for row in counts]
        # Sharp pixels are full or empty. A small cost keeps the letters near their place.
        blur = sum(n * (256 - n) for row in ink for n in row) / 256**2 / len(ink)
        score = blur + 0.5 * (shift / PART) ** 2
        if best is None or score < best[0] - 1e-9:
            best = score, left, top, ink, shift
    return best[1:]


class Face:
    """The masks and spacing of one typeface at one size."""

    def __init__(self, family, cap, chars, axes, by="H", minus=1, cell=0, space=0):
        # Lining figures, with their natural width unless they stand in columns.
        font = instancer.instantiateVariableFont(TTFont(f"shared/fonts/{family}.woff2"), axes)
        names = font.getBestCmap()
        for tag in ("lnum",) if cell else ("lnum", "pnum"):
            for sub in _lookups(font["GSUB"].table, tag):
                names = {code: sub.mapping.get(name, name) for code, name in names.items()}
        glyphs, kern = font.getGlyphSet(), _kerning(font)
        heights = {c: _heights(_outline(glyphs, names[ord(c)])) for c in "xHl1p"}
        tall = heights[by][-1]
        scale = cap / tall
        zones = [(0, 0)]
        zones += [(heights[c][-1], round(heights[c][-1] * scale)) for c in "xHl1"]
        zones.append((heights["p"][0], round(heights["p"][0] * scale)))

        self.letters = {}
        for c in chars:
            name, stretch = names[ord(c)], minus if c == MINUS else 1
            advance = glyphs[name].width * scale * stretch + (space if c == " " else 0)
            outline = _outline(glyphs, name, stretch)
            ys = _heights(outline)
            if not ys:
                self.letters[c] = 0, 0, [], 0, advance
                continue
            # Large figures keep their overshoot, and so do the round feet of a text cut.
            reach = 0.035 if cap < 40 and axes.get("opsz") != 12 else 0.004
            sign = ys[0] > 0.15 * tall  # Hangs above the line, such as a degree.
            knots = {}
            if sign:
                high = round(ys[-1] * scale)
                knots = {ys[0]: high - max(1, round((ys[-1] - ys[0]) * scale)), ys[-1]: high}
                xs = [p[0] for _, points in outline for p in points if p]
                wide = (max(xs) - min(xs)) * scale
                outline = _outline(glyphs, name, stretch * max(1, round(wide)) / wide)
            else:
                level = _level(outline)
                for zone, line in zones:
                    out = 1 if zone > 0 else -1
                    past = [y for y in ys if -0.004 * tall <= (y - zone) * out <= reach * tall]
                    # Only the outermost point moves to the line. The curve keeps its thickness.
                    if past:
                        knots[max(past, key=lambda y, out=out: y * out)] = line
                    knots |= {y: line for y in level if abs(y - zone) <= 0.004 * tall}
            knots = sorted(knots.items())
            lines = [
                [(x * scale, -_between(knots, y, scale)) for x, y in line]
                for line in _polygons(outline)
            ]
            moved = 0
            if sign:  # Whole-pixel edges need only one place.
                edge = min(x for line in lines for x, _ in line)
                moved = round(edge) - edge
                lines = [[(x + moved, y) for x, y in line] for line in lines]
            left, top, ink, shift = _draw(lines, sign)
            shift += round(moved * PART)
            if cell and c.isdigit():
                left, shift, advance = left + round((cell - advance) / 2), 0, cell
            self.letters[c] = left, top, ink, shift, advance

        def pair(a, b):
            fixed = cell and a.isdigit() and b.isdigit()
            return 0 if fixed else round(kern(names[ord(a)], names[ord(b)]) * scale * PART)

        # Letters that kern alike share a row or a column.
        rows = {a: tuple(pair(a, b) for b in chars) for a in chars}
        columns = {b: tuple(pair(a, b) for a in chars) for b in chars}
        firsts, seconds = list(dict.fromkeys(rows.values())), list(dict.fromkeys(columns.values()))
        self.first = {c: firsts.index(rows[c]) for c in chars}
        self.second = {c: seconds.index(columns[c]) for c in chars}
        picks = [next(i for i, b in enumerate(chars) if columns[b] == s) for s in seconds]
        self.kern = [[row[i] for i in picks] for row in firsts]


def generate(byte_array):
    lines = ["// Generated by scripts/type_art.py."]
    for name, family, cap, chars, inks, axes, options in FACES:
        face = Face(family, cap, chars, axes, **options)
        codes = {CODES.get(c, c): c for c in chars}
        first, last = ord(min(codes)), ord(max(codes))
        data = {ink: bytearray() for ink in inks}
        lines.append(f"static const letter_t {name}_letters[] = {{")
        for code in range(first, last + 1):
            c = codes.get(chr(code))
            if c is None:
                lines.append("    {0},")
                continue
            left, top, ink, shift, advance = face.letters[c]
            width = len(ink[0]) if ink else 0
            offset, step = len(data[inks[0]]), round(advance * PART)
            lines.append(
                f"    {{{offset},{step},{width},{len(ink)},{left},{top},"
                f"{shift},{face.first[c]},{face.second[c]}}},"
            )
            for key, pixels in data.items():
                table = ink_table(key)
                for row in ink:
                    pixels.extend(pack([table[n] for n in row] + [0] * (-width % 4)))
        lines.append("};")
        for ink, pixels in data.items():
            lines.extend(byte_array(f"{name}_{ink.lower()}", pixels))
        lines.append(f"static const int8_t {name}_kern[] = {{")
        lines.extend("    " + ",".join(map(str, row)) + "," for row in face.kern)
        lines.append("};")
        masks = ", ".join(f"[{ink}] = {name}_{ink.lower()}" for ink in inks)
        lines.append(
            f"const face_t font_{name} = {{{name}_letters, {name}_kern, {first}, {last}, "
            f"{len(face.kern[0])}, {{{masks}}}}};"
        )
    return "\n".join(lines) + "\n"
