"""Run python examples/show.py picture.png, then inkpanel resume to return."""

import argparse

from inkpanel import InkPanel

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("picture")
args = parser.parse_args()

with InkPanel.auto() as panel:
    print(panel.show(args.picture))
