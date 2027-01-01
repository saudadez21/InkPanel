"""Rasterize InkPanel's vector paths, without system fonts or antialiasing on the panel."""

from io import BytesIO

import resvg_py
from PIL import Image


class Screen:
    def __init__(self, width, height):
        self.width = width
        self.height = height
        self.nodes = []

    def raw(self, node):
        self.nodes.append(node)

    def begin(self, x=0, y=0, scale=1):
        self.raw(f'<g transform="translate({x} {y}) scale({scale})">')

    def end(self):
        self.raw("</g>")

    def rect(self, x, y, w, h, fill="black", r=0):
        self.raw(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{r}" fill="{fill}"/>')

    def line(self, x1, y1, x2, y2, w=1, ink="black"):
        self.path(f"M{x1} {y1} L{x2} {y2}", w, ink)

    def path(self, d, w=0, ink="black", fill="none"):
        stroke = ink if w else "none"
        self.raw(f'<path d="{d}" fill="{fill}" stroke="{stroke}" stroke-width="{w}"/>')

    def circle(self, cx, cy, r, w=0, ink="black", fill="none"):
        stroke = ink if w else "none"
        self.raw(
            f'<circle cx="{cx}" cy="{cy}" r="{r}" fill="{fill}" '
            f'stroke="{stroke}" stroke-width="{w}"/>'
        )

    def grayscale(self, resampling=Image.Resampling.LANCZOS):
        svg = (
            f'<svg xmlns="http://www.w3.org/2000/svg" width="{self.width}" height="{self.height}" '
            'stroke-linecap="round" stroke-linejoin="round">'
            '<rect width="100%" height="100%" fill="white"/>' + "".join(self.nodes) + "</svg>"
        )
        data = resvg_py.svg_to_bytes(svg_string=svg, zoom=4, skip_system_fonts=True)
        with Image.open(BytesIO(data)) as source:
            return source.convert("L").resize((self.width, self.height), resampling)

    def render(self):
        gray = self.grayscale(Image.Resampling.BOX)
        return gray.point(lambda v: 255 if v >= 137 else 0, "1")
