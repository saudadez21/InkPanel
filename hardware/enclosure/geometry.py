"""Common 2-D master profiles for the solids and the laser. All dimensions mm."""

import json
from dataclasses import dataclass
from math import atan2, cos, hypot, isfinite, radians, tan
from pathlib import Path
from types import SimpleNamespace

from ezdxf.math import bulge_to_arc

HERE = Path(__file__).resolve().parent
P = SimpleNamespace(**json.loads((HERE / "parameters.json").read_text()))
T = P.sheet_mm
SLOT = round(T + P.fit_clearance_mm, 6)
CUT_SLOT = round(SLOT - P.kerf_mm, 6)
if not all(isfinite(n) and n >= 0 for n in (T, P.kerf_mm, P.fit_clearance_mm, P.rear_extra_mm)):
    raise ValueError("Check sheet, kerf and slot allowances in parameters.json.")
if T <= 0 or CUT_SLOT <= 1 or P.display_layers != 4 or P.bff_layers != 1 or len(P.rail_depths) != 2:
    raise ValueError("Check the cut slot and the four-layer display / single-layer BFF layout.")
P.display_spacer = P.display_layers * T
P.bff_spacer = P.bff_layers * T
W, H = P.width / 2, P.height / 2
Z_WEB = -P.display_pcb / 2 - P.display_spacer - T  # back of carrier
Z_FACE = Z_WEB + T + P.front_post + T  # outside of bezel
Z_REAR = Z_WEB - P.rear_spacer - T
DEPTH = Z_FACE - Z_REAR
Z_BFF = Z_WEB - P.bff_spacer - 0.07
Z_BFF_SEAT = Z_BFF - 1.57  # Outer face of the BFF mounting pads.
BFF_BOARD_HOLE = 2.43
Z_XIAO = Z_BFF - P.xiao_base
BUILD = HERE / "build" / f"sheet-{T:g}-kerf-{P.kerf_mm:g}"
CORNERS = [(x * P.mount_pitch_x / 2, y * P.mount_pitch_y / 2) for x in (-1, 1) for y in (-1, 1)]
FRONT = [(x * P.frame_x, y * P.front_y) for x in (-1, 1) for y in (-1, 1)]
TABS = [(P.bff_x + x, P.bff_y + y) for x in (-12.70, 12.70) for y in (-16.51, 16.51)]


@dataclass
class Circle:
    x: float
    y: float
    r: float


@dataclass
class Part:
    name: str
    outer: list  # closed [(x, y, outgoing bulge)]
    holes: list  # Circle or closed paths
    thickness: float


def rounded(*corners):
    """Fillet an ordered polygon. Supply (x,y,r) per vertex, also for concave turns."""
    path = []

    def unit(a, b):
        dx, dy = b[0] - a[0], b[1] - a[1]
        d = hypot(dx, dy)
        return dx / d, dy / d

    for i, (x, y, r) in enumerate(corners):
        ux, uy = unit(corners[i - 1], (x, y))
        vx, vy = unit((x, y), corners[(i + 1) % len(corners)])
        turn = atan2(ux * vy - uy * vx, ux * vx + uy * vy)
        d = abs(tan(turn / 2)) * r
        if d:
            path.append((x - ux * d, y - uy * d, tan(turn / 4)))
        path.append((x + vx * d, y + vy * d, 0.0))
    return path


def rect(x, y, w, h, r):
    return rounded(
        *[(x + a * w / 2, y + b * h / 2, r) for a, b in [(-1, -1), (1, -1), (1, 1), (-1, 1)]]
    )


def plate(kind, slot=SLOT):
    holes = [Circle(x, y, P.frame_hole / 2) for x, y in FRONT]
    r = P.corner_r
    poly = [(-W, -H, r)]
    if kind == "rear":
        for center in (-P.foot_x, P.foot_x):
            width = slot + P.rear_extra_mm
            a, b = center - width / 2, center + width / 2
            poly.extend([(a, -H, 0.6), (a, -H + 6.5, 0.45), (b, -H + 6.5, 0.45), (b, -H, 0.6)])
    poly.append((W, -H, r))
    if kind == "carrier":
        a, h = P.wire_notch_x, P.wire_notch_h / 2
        poly.extend([(W, -h, 2.5), (a, -h, 2.5), (a, h, 2.5), (W, h, 2.5)])
        holes.extend(Circle(x, y, P.bff_hole / 2) for x, y in TABS)
        holes.extend(Circle(x, y, P.mount_hole / 2) for x, y in CORNERS)
    if kind == "rear":
        a, h = P.bff_x + 2, P.usb_access_h / 2
        lo, hi = P.bff_y - h, P.bff_y + h
        poly.extend([(W, lo, 4), (a, lo, 5), (a, hi, 5), (W, hi, 4)])
    poly.extend([(W, H, r), (-W, H, r)])
    if kind == "front":
        holes.append(rect(0, P.window_y, P.window_w, P.window_h, P.window_r))
    return Part(kind, rounded(*poly), holes, T)


def foot(slot=SLOT):
    # u is depth from the outer face towards the rear, v is height from frame bottom.
    # After the frame leans back, v*cos(angle)-u*sin(angle) is constant on the desk.
    angle = radians(P.tilt_deg)

    def floor(u):
        return u * tan(angle) - P.foot_rise / cos(angle)

    gap = P.foot_depth_extra / 2
    a, b = -gap, DEPTH + gap
    toe, heel = -16, DEPTH + 23
    if floor(heel) >= -5:
        raise ValueError("Increase foot_rise or decrease tilt.")
    k = DEPTH - T - 2.5
    # Small raised key under the guard is narrower than its bottom notch.
    slots = []
    for u in sorted(P.rail_depths, reverse=True):
        left, q = u - slot / 2, u + slot / 2
        slots.extend([(q, 0, 0.6), (q, -P.foot_cut, 0.4), (left, -P.foot_cut, 0.4), (left, 0, 0.6)])
    return Part(
        "foot",
        rounded(
            (toe, floor(toe), 3),
            (heel, floor(heel), 3),
            (heel, 2, 4),
            (b + 7, 20, 4),
            (b, 20, 2),
            (b, 5.5, 0.35),
            (k, 5.5, 0.75),
            (k, 0, 1),
            *slots,
            (a, 0, 0.35),
            (a, 6.5, 1.8),
            (a - 6, 6.5, 2.8),
            (toe, -4, 4),
        ),
        [],
        T,
    )


def brace(slot=SLOT):
    s = P.rail_span / 2
    poly = [(-s, -P.rail_height, 1.8)]
    for x in [-P.foot_x, P.foot_x]:
        u, v = x - slot / 2, x + slot / 2
        low = -P.rail_height
        poly.extend(
            [(u, low, 0.6), (u, low + P.rail_cut, 0.4), (v, low + P.rail_cut, 0.4), (v, low, 0.6)]
        )
    return Part("brace", rounded(*poly, (s, -P.rail_height, 1.8), (s, 0, 1.8), (-s, 0, 1.8)), [], T)


def screen_rail():
    """One reversible open-sided spacer. Origin at midpoint of mounting holes."""
    u = P.mount_pitch_x / 2
    left, r, neck = 34 - u, 52.55 - u, 41 - u
    top = P.mount_pitch_y / 2 + 4.1
    out = rounded(
        (left, -top, 2),
        (r, -top, 2),
        (r, -29, 1.8),
        (neck, -29, 2.4),
        (neck, 29, 2.4),
        (r, 29, 1.8),
        (r, top, 2),
        (left, top, 2),
    )
    return Part(
        "screen_rail", out, [Circle(0, y, P.mount_hole / 2) for y in (-top + 4.1, top - 4.1)], T
    )


def bff_rail():
    return Part(
        "bff_rail", rect(0, 0, 7, 40, 2), [Circle(0, y, P.bff_hole / 2) for y in (-16.51, 16.51)], T
    )


def arc(a, b):
    """Radius, midpoint and direction of the arc from a to b, for both SVG and CAD."""
    c, start, end, radius = bulge_to_arc(a[:2], b[:2], a[2])
    if end < start:
        end += 6.283185307179586
    return radius, tuple(c.from_angle((start + end) / 2, radius) + c), int(a[2] > 0)
