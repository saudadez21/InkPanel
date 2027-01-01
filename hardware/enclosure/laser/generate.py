"""Generate the fit gauge and laser cutting files in DXF and SVG, in mm."""

import argparse

import ezdxf
from ezdxf.path import make_path
from geometry import (
    BUILD,
    CUT_SLOT,
    Circle,
    P,
    Part,
    T,
    arc,
    bff_rail,
    brace,
    foot,
    plate,
    rounded,
    screen_rail,
)
from shapely.geometry import Polygon

TRIALS = [round(CUT_SLOT + i * 0.05, 6) for i in range(-3, 4)]


def write_sheet(folder, name, layout):
    """Place contours in positive XY. Shapely is only for checks, never for machining."""
    folder.mkdir(parents=True, exist_ok=True)
    doc = ezdxf.new("R2013", units=4)
    doc.header["$MEASUREMENT"] = 1
    doc.header["$LUNITS"] = 2
    doc.header["$LUPREC"] = 4
    doc.layers.add("CUT", color=1, lineweight=5)
    props = dict(layer="CUT", color=1, lineweight=5)
    ms = doc.modelspace()
    outlines, entities, svg = [], [], []
    for part, x, y in layout:
        polygons = []
        for loop in [*part.holes, part.outer]:
            if isinstance(loop, Circle):
                cx, cy, r = loop.x + x, loop.y + y, loop.r
                e = ms.add_circle((cx, cy), r, dxfattribs=props)
                svg.append(f'<circle cx="{cx:.6f}" cy="{cy:.6f}" r="{r:.6f}"/>')
            else:
                pts = [(a + x, b + y, q) for a, b, q in loop]
                e = ms.add_lwpolyline(pts, format="xyb", close=True, dxfattribs=props)
                commands = [f"M{pts[0][0]:.6f},{pts[0][1]:.6f}"]
                for p, q in zip(pts, pts[1:] + pts[:1], strict=True):
                    if p[2]:
                        r, _, flag = arc(p, q)
                        cmd = f"A{r:.6f},{r:.6f} 0 0 {flag} "
                    else:
                        cmd = "L"
                    commands.append(cmd + f"{q[0]:.6f},{q[1]:.6f}")
                svg.append('<path d="' + " ".join(commands) + ' Z"/>')
            vertices = [(v.x, v.y) for v in make_path(e).flattening(0.002)]
            poly = Polygon(vertices)
            if (
                not poly.is_valid
                or poly.area <= 0
                or any(poly.exterior.distance(t.exterior) <= 0.1 for t in entities)
            ):
                raise ValueError(f"{part.name}: invalid, touching or duplicate cut path")
            entities.append(poly)
            polygons.append(poly)
        outer = polygons.pop()
        if any(not outer.contains(h) for h in polygons) or any(
            a.intersects(b) for i, a in enumerate(polygons) for b in polygons[:i]
        ):
            raise ValueError(f"{part.name}: misplaced holes")
        if any(outer.distance(t) < 3 for t in outlines):
            raise ValueError(f"{part.name}: leave 3 mm between adjacent pieces")
        outlines.append(outer)
    lo, bottom, hi, top = [
        op(p.bounds[i] for p in outlines) for i, op in enumerate([min, min, max, max])
    ]
    if not (lo > 0 and bottom > 0 and hi <= 295 and top <= 295):
        raise ValueError(f"{name}: move parts inside the 300 mm square")
    width, height = round(hi + 5, 3), round(top + 5, 3)
    ms.dxf.extmin, ms.dxf.extmax = (lo, bottom, 0), (hi, top, 0)
    doc.set_modelspace_vport(height=max(height, width * 0.6) * 1.1, center=(width / 2, height / 2))
    doc.saveas(folder / (name + ".dxf"))
    check = ezdxf.readfile(folder / (name + ".dxf"))
    if check.units != 4 or len(check.modelspace()) != len(entities) or check.audit().has_errors:
        raise ValueError(f"{name}: DXF read-back failed")
    with (folder / (name + ".svg")).open("w", encoding="ascii", newline="\n") as f:
        print(
            f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}mm" height="{height}mm" '
            f'viewBox="0 0 {width} {height}">',
            file=f,
        )
        print(
            f'<g transform="translate(0 {height}) scale(1 -1)" stroke="#ff0000" '
            'stroke-width="0.05" fill="none">',
            file=f,
        )
        print(*svg, "</g></svg>", sep="\n", file=f)
    closest = min(
        p.exterior.distance(q.exterior) for i, p in enumerate(entities) for q in entities[:i]
    )
    print(
        f"{name}: {len(layout)} parts, {len(entities)} paths, "
        f"{hi - lo:.3f} x {top - bottom:.3f} mm, closest paths {closest:.3f} mm"
    )


def coupon(down):
    # The single round hole denotes the widest end of each test strip.
    half = P.rail_height / 2 if down else 10
    depth = P.rail_cut if down else P.foot_cut
    outline = [(-42, -half, 2)]
    for i, width in enumerate(TRIALS):
        x = (i - 3) * 11
        a, b = x - width / 2, x + width / 2
        outline.extend(
            [(a, -half, 0.6), (a, depth - half, 0.4), (b, depth - half, 0.4), (b, -half, 0.6)]
        )
    outline.extend([(42, -half, 2), (42, half, 2), (-42, half, 2)])
    sign = 1 if down else -1
    return Part(
        "gauge",
        rounded(*[(x, y * sign, r) for x, y, r in outline]),
        [Circle(33, sign * (half - 3), P.frame_hole / 2)],
        T,
    )


def layout(slot=CUT_SLOT):
    yield plate("front"), 71, 55
    yield plate("rear", slot), 208, 55
    yield plate("carrier"), 71, 160
    for i in range(2):
        yield foot(slot), 158, 135 + 49 * i
        yield bff_rail(), 246 + 13 * i, 135
    for i in range(P.display_layers * 2):
        yield screen_rail(), 5 + P.mount_pitch_x / 2 - 34 + i * 22.55, 254.3
    for i in range(2):
        yield brace(slot), 231, 233 + i * 17


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gauge", action="store_true", help="Only output the two test strips")
    parser.add_argument(
        "--slot",
        type=float,
        choices=TRIALS,
        default=CUT_SLOT,
        help="Drawing width chosen on the gauge, mm",
    )
    args = parser.parse_args()
    print("Gauge from round hole (mm):", *reversed(TRIALS))
    write_sheet(BUILD, "gauge", [(coupon(False), 47, 15), (coupon(True), 47, 36)])
    if not args.gauge:
        folder = BUILD / f"slot-{args.slot:g}"
        print(f"Stand {args.slot:g} mm, rear {args.slot + P.rear_extra_mm:g} mm")
        write_sheet(folder, "frame", list(layout(args.slot)))
    print(f"Output: {BUILD}")


if __name__ == "__main__":
    main()
