"""Build the desktop frame and its mounting hardware, in mm."""

import argparse
from dataclasses import dataclass
from itertools import combinations
from math import cos, hypot, radians, sin, sqrt

import cadquery as cq
from geometry import (
    BUILD,
    CORNERS,
    DEPTH,
    FRONT,
    SLOT,
    TABS,
    Z_BFF,
    Z_BFF_SEAT,
    Z_FACE,
    Z_REAR,
    Z_WEB,
    Z_XIAO,
    Circle,
    H,
    P,
    T,
    arc,
    bff_rail,
    brace,
    foot,
    plate,
    screen_rail,
)

from . import screws

ORIGIN, EX, EZ = (0, 0, 0), (1, 0, 0), (0, 0, 1)
STEEL = "#b1bac1"


def wire(loop):
    if isinstance(loop, Circle):
        return cq.Wire.makeCircle(loop.r, (loop.x, loop.y, 0), EZ)
    edges = []
    for a, b in zip(loop, loop[1:] + loop[:1], strict=True):
        if a[2]:
            edges.append(cq.Edge.makeThreePointArc(a[:2], arc(a, b)[1], b[:2]))
        else:
            edges.append(cq.Edge.makeLine(a[:2], b[:2]))
    return cq.Wire.assembleEdges(edges)


def acrylic(part):
    body = cq.Solid.extrudeLinear(
        wire(part.outer), [wire(h) for h in part.holes], (0, 0, part.thickness)
    )
    if not body.isValid() or len(body.Solids()) != 1:
        raise ValueError(f"Invalid extrusion: {part.name}")
    return body


def group(shapes):
    return cq.Compound.makeCompound(list(shapes))


def cylinder(x, y, z1, z2, diameter):
    return cq.Solid.makeCylinder(diameter / 2, abs(z2 - z1), (x, y, min(z1, z2)))


def hexagon(x, y, z1, z2, flats):
    return (
        cq.Workplane("XY")
        .center(x, y)
        .polygon(6, 2 * flats / sqrt(3))
        .extrude(abs(z2 - z1))
        .val()
        .translate((0, 0, min(z1, z2)))
    )


@dataclass
class Item:
    name: str
    color: str
    body: cq.Shape


def enclosure():
    yield Item("front", "#23444a", acrylic(plate("front")).translate((0, 0, Z_FACE - T)))
    yield Item("carrier", "#77a7a4", acrylic(plate("carrier")).translate((0, 0, Z_WEB)))
    yield Item("rear", "#58757a", acrylic(plate("rear")).translate((0, 0, Z_REAR)))
    leg = acrylic(foot()).rotate(ORIGIN, (0, 1, 0), 90)
    rail = acrylic(screen_rail())
    for side, name in [(-1, "left"), (1, "right")]:
        pos = (side * P.foot_x - T / 2, -H, Z_FACE)
        yield Item(f"foot_{name}", "#bf7843", leg.translate(pos))
        oriented = rail.rotate(ORIGIN, EZ, 180) if side < 0 else rail
        for n in range(P.display_layers):
            offset = (side * P.mount_pitch_x / 2, 0, Z_WEB + T + n * T)
            yield Item(f"display_rail_{name}_{n + 1}", "#c6d9ce", oriented.translate(offset))
        pos = (P.bff_x + side * 12.7, P.bff_y, Z_WEB - T)
        yield Item(f"bff_rail_{name}", "#c6d9ce", acrylic(bff_rail()).translate(pos))
    for i, u in enumerate(P.rail_depths):
        offset = (0, -H - P.rail_drop, Z_FACE - u - T / 2)
        yield Item(f"brace_{i + 1}", "#d99a62", acrylic(brace()).translate(offset))


def fasteners():
    def four(name, points, make):
        return Item(name + "_x4", STEEL, group(make(x, y) for x, y in points))

    def mounted(name, spec, points, seat, sign, angles):
        return Item(name + "_screw_x4", STEEL, screws.mounted(spec, points, seat, sign, angles))

    def post(x, y, a, b):
        return hexagon(x, y, a, b, P.frame_af).cut(cylinder(x, y, a - 1, b + 1, P.frame_d + 0.1))

    def mf(x, y):
        # Male stud starts at the shoulder, goes through carrier, reaches the FF post.
        body = hexagon(x, y, Z_REAR + T, Z_WEB, P.frame_af)
        body = body.cut(cylinder(x, y, Z_REAR, Z_WEB - 2, P.frame_d + 0.1))
        return body.fuse(cylinder(x, y, Z_WEB, Z_WEB + P.stud_length, P.frame_d))

    def nut(x, y, z):
        return hexagon(x, y, z, z + P.m2_nut_height, P.m2_nut_af).cut(
            cylinder(x, y, z - 1, z + P.m2_nut_height + 1, 2.1)
        )

    def washer(x, y):
        z = P.display_pcb / 2
        return cylinder(x, y, z, z + P.m2_washer_t, P.m2_washer_od).cut(
            cylinder(x, y, z - 1, z + P.m2_washer_t + 1, P.m2_washer_id)
        )

    yield mounted("front", screws.FRAME, FRONT, Z_FACE, 1, (17, 51, 36, 6))
    yield four("front_FF", FRONT, lambda x, y: post(x, y, Z_WEB + T, Z_FACE - T))
    yield four("rear_MF", FRONT, mf)
    yield mounted("rear", screws.FRAME, FRONT, Z_REAR, -1, (38, 12, 62, 21))
    yield mounted(
        "display", screws.DISPLAY, CORNERS, P.display_pcb / 2 + P.m2_washer_t, 1, (19, 42, 12, 72)
    )
    yield four("display_washer", CORNERS, washer)
    yield four("display_nut", CORNERS, lambda x, y: nut(x, y, Z_WEB - P.m2_nut_height))
    yield mounted("bff", screws.BFF, TABS, Z_BFF_SEAT, -1, (2, 64, 25, 47))
    yield four("bff_nut", TABS, lambda x, y: nut(x, y, Z_WEB + T))


def margins():
    # Axial dimensions use the installed board, panel and connector heights.
    frame = screws.FRAME.reach - T
    stud = P.stud_length - T
    washer = P.display_pcb / 2 + P.m2_washer_t
    display = screws.DISPLAY.reach - (washer - Z_WEB) - P.m2_nut_height
    bff = screws.BFF.reach - (Z_WEB + T - Z_BFF_SEAT) - P.m2_nut_height
    glass = Z_FACE - T - 2.41
    head = Z_FACE - T - washer - screws.DISPLAY.rise
    bff_pin = Z_WEB - Z_BFF - 1.948
    xiao = Z_XIAO - 4.21 - Z_REAR - T
    housing = -(Z_WEB + T) - 6.41
    space = P.front_post - frame - stud
    for name, spec, extra in [("Display", screws.DISPLAY, display), ("BFF", screws.BFF, bff)]:
        if extra < spec.tip:
            raise ValueError(
                f"{name} M2 x {spec.length:g} is {spec.tip - extra:.3f} mm too short. "
                f"The {spec.tip:.3f} mm tip chamfer must clear the nut."
            )
    if (
        min(frame, stud) < 3
        or P.rear_spacer - frame < 2
        or min(head, glass, space, bff_pin, xiao, housing, P.foot_depth_extra) <= 0
    ):
        raise ValueError("Check spacer height, screw lengths and board clearance.")
    if min(P.mount_hole, P.bff_hole) <= P.display_d or P.m2_washer_od <= P.m2_washer_id:
        raise ValueError("Check screw clearance holes.")
    x = max(0, 42.4 - P.window_w / 2 + P.window_r)
    y = max(0, 31.8 + abs(3.6 - P.window_y) - P.window_h / 2 + P.window_r)
    if hypot(x, y) >= P.window_r:
        raise ValueError("The window covers a display corner.")
    print(f"Frame {DEPTH:g} mm, stand/rear slots {SLOT:g}/{SLOT + P.rear_extra_mm:g} mm")
    print(f"Spacers: display {P.display_spacer:g}, BFF {P.bff_spacer:g} mm")
    print(
        f"Head rise: M3 {screws.FRAME.rise:.3f}, display {screws.DISPLAY.rise:.3f}, "
        f"BFF {screws.BFF.rise:.3f} mm"
    )
    print(f"Post insertion: M3 {frame:.2f}, stud {stud:.2f}, tip gap {space:.2f} mm")
    print(f"Beyond M2 nuts: display {display:.3f}, BFF {bff:.3f} mm")
    print(
        f"Gaps: glass {glass:.2f}, screw head {head:.2f}, display back {housing:.2f}, "
        f"BFF pins {bff_pin:.2f}, XIAO {xiao:.2f} mm"
    )


def overlaps(a, b):
    return all(
        min(getattr(a, k + "max"), getattr(b, k + "max"))
        - max(getattr(a, k + "min"), getattr(b, k + "min"))
        > 0.0001
        for k in "xyz"
    )


def check_intersections(items):
    objects = [(i.name, [(s, s.BoundingBox()) for s in i.body.Solids()]) for i in items]
    tested = 0
    for (name, a), (other, b) in combinations(objects, 2):
        for s, bs in a:
            for t, bt in b:
                if overlaps(bs, bt):
                    tested += 1
                    volume = s.intersect(t).Volume()
                    if volume > 0.0001:
                        raise ValueError(f"Interference: {name}, {other} ({volume:.6f} mm^3)")
    print(f"Checked {tested} candidate solid pairs.")


def desk_height():
    """Height of the display PCB origin above the desk, in mm."""
    angle = radians(P.tilt_deg)
    return H * cos(angle) + P.foot_rise - Z_FACE * sin(angle)


def desk(item):
    """World is right handed with Z up, desk at Z=0, viewer on negative Y."""
    return item.body.rotate(ORIGIN, EX, 90 - P.tilt_deg).translate((0, 0, desk_height()))


def check_stand(case):
    pieces = {item.name: item.body for item in case}
    for leg in (item for item in case if item.name.startswith("foot_")):
        if any(leg.body.distance(pieces[name]) > 0.001 for name in ("front", "carrier")):
            raise ValueError("The frame does not sit on both feet.")
        if not any(face.BoundingBox().zmax < 0.001 for face in desk(leg).Faces()):
            raise ValueError("Check the foot angle and table contact.")


def save(items, path):
    assembly = cq.Assembly(name=path.stem)
    for item in items:
        rgb = bytes.fromhex(item.color[1:])
        assembly.add(desk(item), name=item.name, color=cq.Color(*(c / 255 for c in rgb)))
    path.parent.mkdir(parents=True, exist_ok=True)
    assembly.export(str(path), "STEP", write_pcurves=True)
    check = cq.importers.importStep(str(path)).val()
    solids = check.Solids()
    bb = check.BoundingBox()
    if (
        len(solids) != sum(len(i.body.Solids()) for i in items)
        or abs(bb.zmin) > 0.01
        or not all(s.isValid() for s in solids)
    ):
        raise ValueError(f"{path}: invalid STEP read-back")
    print(f"{path}: {len(solids)} solids, {bb.xlen:.2f} x {bb.ylen:.2f} x {bb.zlen:.2f} mm")


def main():
    argparse.ArgumentParser(description=__doc__).parse_args()
    margins()
    case = list(enclosure())
    check_stand(case)
    frame = case + list(fasteners())
    check_intersections(frame)
    save(frame, BUILD / "frame.step")


if __name__ == "__main__":
    main()
