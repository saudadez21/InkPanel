"""Command-line entry point for InkPanel over USB."""

import argparse
import getpass
import json
import sys
import warnings

from . import InkPanel
from .config import ConfigConflict
from .exceptions import InkPanelError
from .protocol import IMAGE_SLOTS


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        # Unknown arguments could contain a password. Never echo them.
        self.print_usage(sys.stderr)
        self.exit(2, f"Invalid arguments. Run {self.prog} --help for usage.\n")


def _parser():
    common = _Parser(add_help=False)
    common.add_argument(
        "--port", default=argparse.SUPPRESS, help="serial port (default: detect a single InkPanel)"
    )
    parser = _Parser(prog="inkpanel", parents=[common], description="Control InkPanel over USB.")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("list", help="list recognized USB ports")
    for name, help_text in [
        ("info", "show firmware and capabilities"),
        ("status", "read the current device status"),
        ("monitor", "print device events until Ctrl+C"),
        ("resume", "return to the regular display"),
        ("refresh", "redraw the whole screen to clear a faint previous picture"),
    ]:
        commands.add_parser(name, parents=[common], help=help_text)
    show = commands.add_parser("show", parents=[common], help="display a temporary image")
    show.add_argument("image")
    show.add_argument("--ttl", type=int, metavar="SECONDS", help="resume after this many seconds")

    images = commands.add_parser("images", parents=[common], help="manage saved pictures")
    pictures = images.add_subparsers(dest="action", required=True)
    pictures.add_parser("list", parents=[common], help="list picture slots")
    target = _Parser(parents=[common], add_help=False)
    target.add_argument("slot", type=int, choices=range(1, IMAGE_SLOTS + 1))
    pictures.add_parser("show", parents=[target], help="select a saved picture in manual mode")
    upload = pictures.add_parser("save", parents=[target], help="store a picture")
    upload.add_argument("file")
    upload.add_argument("--show", action="store_true", help="select this picture in manual mode")
    upload.add_argument("--replace", action="store_true", help="overwrite an occupied slot")
    read = pictures.add_parser("read", parents=[target], help="download a picture as PNG")
    read.add_argument("file", help="new PNG file")
    delete = pictures.add_parser("delete", parents=[target], help="erase a saved picture")
    delete.add_argument("--confirm", action="store_true", required=True)

    config = commands.add_parser(
        "config", parents=[common], help="back up or restore preferences and schedules"
    )
    files = config.add_subparsers(dest="action", required=True)
    export = files.add_parser("export", parents=[common], help="write a Configurator JSON file")
    export.add_argument("file")
    export.add_argument("--include-location", action="store_true")
    export.add_argument("--include-name", action="store_true", help="include the device name")
    export.add_argument("--replace", action="store_true", help="overwrite an existing backup")
    load = files.add_parser("load", parents=[common], help="preview or apply preferences")
    load.add_argument("file")
    load.add_argument("--confirm", metavar="TOKEN", help="apply using the preview's confirm value")

    wifi = commands.add_parser("wifi", parents=[common], help="check or save Wi-Fi interactively")
    actions = wifi.add_subparsers(dest="action", required=True)
    actions.add_parser("scan", parents=[common], help="list nearby networks")
    check = actions.add_parser("check", parents=[common], help="test Wi-Fi without saving")
    check.add_argument("--new", action="store_true", help="prompt instead of trying saved Wi-Fi")
    save = actions.add_parser("save", parents=[common], help="prompt and save new Wi-Fi settings")
    for command in (check, save):
        command.add_argument("--open", action="store_true", help="prompt for an open network")
    return parser


def _wifi(panel, args):
    if args.action == "scan":
        return panel.network.scan()
    if args.action == "check" and not (args.new or args.open):
        return panel.network.check()

    revision = panel.config.get()["revision"] if args.action == "save" else None
    print("Wi-Fi network name: ", file=sys.stderr, end="", flush=True)
    patch = {"ssid": input(), "open": args.open}
    if not args.open:
        # Refuse getpass's fallback to visible input when there is no terminal.
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            patch["password"] = getpass.getpass("Wi-Fi password: ")
        if not patch["password"]:
            raise ValueError("Enter a password or use --open for an open network.")
    if args.action == "check":
        return panel.network.check(**patch)
    return panel.config.update(patch, revision=revision)


def _images(images, args):
    if args.action == "list":
        return images.list()
    if args.action == "save":
        return images.save(args.file, slot=args.slot, show=args.show, replace=args.replace)
    if args.action == "show":
        return images.show(args.slot)
    if args.action == "delete":
        return images.delete(args.slot, confirm=args.confirm)
    image = images.read(args.slot)
    with open(args.file, "xb") as output:
        image.save(output, format="PNG")


def _run(panel, args):
    if args.command in ("info", "status", "resume", "refresh"):
        return getattr(panel, args.command)()
    if args.command == "show":
        return panel.show(args.image, ttl_s=args.ttl)
    if args.command == "images":
        return _images(panel.images, args)
    if args.command == "monitor":
        for event in panel.monitor():
            print(json.dumps(event), flush=True)
        return None
    if args.command == "wifi":
        return _wifi(panel, args)
    if args.action == "export":
        try:
            return panel.config.export(
                args.file,
                include_location=args.include_location,
                include_name=args.include_name,
                replace=args.replace,
            )
        except FileExistsError:
            raise ValueError("Backup already exists. Choose a new path or use --replace.") from None
    preview = panel.config.load(args.file, confirm=args.confirm)
    return {**preview, "changes": list(preview["changes"])}


def main(argv=None) -> int:
    args = _parser().parse_args(argv)
    try:
        if args.command == "list":
            print(json.dumps(InkPanel.ports()))
            return 0
        port = getattr(args, "port", None)
        with InkPanel(port) if port else InkPanel.auto() as panel:
            result = _run(panel, args)
        if result is not None:
            print(json.dumps(result))
            if isinstance(result, dict) and result.get("stage") in ("failed", "cancelled"):
                return 1
        return 0
    except ConfigConflict as error:
        fields = ", ".join(error.changes) or "none"
        print(f"Review revision {error.revision}. Differing fields: {fields}.", file=sys.stderr)
    except (EOFError, getpass.GetPassWarning):
        print("Use an interactive terminal for Wi-Fi setup.", file=sys.stderr)
    except (InkPanelError, OSError, ValueError) as error:
        print(str(error), file=sys.stderr)
    except KeyboardInterrupt:
        return 130
    return 1
