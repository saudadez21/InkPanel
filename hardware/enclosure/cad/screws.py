"""Cross-recessed screws seated in straight holes, in mm."""

from dataclasses import dataclass, replace
from functools import cache

import cadquery as cq
from geometry import BFF_BOARD_HOLE, P


@dataclass(frozen=True)
class Screw:
    shaft: float
    length: float  # From the flat top of the head to the tip.
    head: float
    bore: float  # Diameter at the seating edge.
    rim: float
    span: float
    slot: float
    depth: float

    @property
    def rise(self):
        # The 90-degree cone contacts the top edge of the hole.
        if not self.shaft < self.bore < self.head:
            raise ValueError(f"Check the {self.bore:g} mm seat for the M{self.shaft:g} screw.")
        return self.rim + (self.head - self.bore) / 2

    @property
    def tip(self):
        return 0.072 * self.shaft

    @property
    def reach(self):
        return self.length - self.rise


FRAME = Screw(P.frame_d, P.frame_screw, P.m3_head_d, P.frame_hole, 0.10, 3.16, 0.73, 1.18)
DISPLAY = Screw(P.display_d, P.display_screw, P.m2_head_d, P.m2_washer_id, 0.07, 2.00, 0.45, 0.79)
BFF = replace(DISPLAY, length=P.bff_screw, bore=BFF_BOARD_HOLE)


def cross_section(z, reach, half):
    arm = [
        (reach - 0.22 * half, -half),
        (reach, -0.66 * half),
        (reach, 0.66 * half),
        (reach - 0.22 * half, half),
        (1.38 * half, half),
        (half, 1.38 * half),
    ]
    outline = []
    for _ in range(4):
        outline.extend(arm)
        arm = [(-y, x) for x, y in arm]
    return cq.Workplane("XY", origin=(0, 0, z)).polyline(outline).close().val()


@cache
def screw(spec):
    outer, shaft = spec.head / 2, spec.shaft / 2
    radius = spec.rim * 0.82
    tip = spec.tip
    body = (
        cq.Workplane("XZ")
        .moveTo(0, 0)
        .lineTo(outer - radius, 0)
        .threePointArc((outer - radius * 0.293, -radius * 0.293), (outer, -radius))
        .lineTo(outer, -spec.rim)
        .lineTo(shaft, -spec.rim - (outer - shaft))
        .lineTo(shaft, -spec.length + tip)
        .lineTo(shaft - tip, -spec.length)
        .lineTo(0, -spec.length)
        .close()
        .revolve(360)
        .val()
    )
    sections = [(0.04, 1.05, 1.2), (-0.055, 0.975, 0.965), (-0.73, 0.62, 0.78), (-1, 0.32, 0.53)]
    profiles = [
        cross_section(z * spec.depth, spec.span / 2 * reach, spec.slot / 2 * width)
        for z, reach, width in sections
    ]
    return body.cut(cq.Solid.makeLoft(profiles, ruled=True)).Solids()[0]


def mounted(spec, points, seat, sign, angles):
    part = screw(spec)
    if sign < 0:
        part = part.rotate((0, 0, 0), (1, 0, 0), 180)
    top = seat + sign * spec.rise
    return cq.Compound.makeCompound(
        [
            part.rotate((0, 0, 0), (0, 0, 1), angle).translate((x, y, top))
            for (x, y), angle in zip(points, angles, strict=True)
        ]
    )
