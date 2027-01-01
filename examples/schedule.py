"""Show a class schedule for 15 minutes, or use --output to preview it offline."""

import argparse

from PIL import Image, ImageDraw, ImageFont

from inkpanel import InkPanel

CLASSES = [
    ("08:30", "English", "A 205"),
    ("10:00", "Physics", "Lab 3"),
    ("12:30", "Studio art", "B 102"),
    ("14:00", "Algebra", "A 317"),
]


def schedule():
    page = Image.new("1", (400, 300), 1)
    draw = ImageDraw.Draw(page)
    small = ImageFont.load_default(size=16)
    body = ImageFont.load_default(size=22)
    title = ImageFont.load_default(size=36)

    draw.text((16, 13), "Tuesday", fill=0, font=title, stroke_width=1)
    draw.text((382, 34), "WEEK 07", fill=0, font=small, anchor="rm")
    draw.rectangle((16, 65, 383, 94), fill=0)
    draw.text((24, 79), "Time", fill=1, font=small, anchor="lm")
    draw.text((122, 79), "Class", fill=1, font=small, anchor="lm")
    draw.text((374, 79), "Room", fill=1, font=small, anchor="rm")
    for row, (start, subject, room) in enumerate(CLASSES):
        y = 118 + 47 * row
        draw.text((24, y), start, fill=0, font=body, anchor="lm")
        draw.text((122, y), subject, fill=0, font=body, anchor="lm", stroke_width=1)
        draw.text((374, y), room, fill=0, font=body, anchor="rm")
        draw.line((16, y + 23, 383, y + 23), fill=0)
    return page


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", metavar="PNG")
    args = parser.parse_args()
    if args.output:
        schedule().save(args.output)
    else:
        with InkPanel.auto() as panel:
            print(panel.show(schedule(), ttl_s=900))
