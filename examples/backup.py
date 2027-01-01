"""Save portable preferences and preview changes before restoring them."""

import argparse

from inkpanel import InkPanel

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("file", help="preferences JSON file")
parser.add_argument("--restore", action="store_true", help="read preferences from the file")
args = parser.parse_args()

with InkPanel.auto() as panel:
    if args.restore:
        preview = panel.config.load(args.file)
        if not preview["changes"]:
            print("Preferences already match.")
        else:
            print("Changed settings:", ", ".join(preview["changes"]))
            if input("Apply changes? [y/N] ").strip().lower() == "y":
                panel.config.load(args.file, confirm=preview["confirm"])
    else:
        try:
            panel.config.export(args.file)
        except FileExistsError:
            parser.error("Backup already exists. Choose a new path or use --restore to review it.")
