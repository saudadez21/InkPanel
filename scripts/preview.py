"""Render PNG previews with the firmware's C renderer."""

import argparse
import os
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

from PIL import Image

from .gray import SHADES
from .host import compile_c

SIZE = (400, 300)


def gray_image(frame: bytes) -> Image.Image:
    """Convert packed panel indices to the measured preview tones."""
    image = Image.frombytes("L", SIZE, frame, "raw", "L;2")
    return image.point([SHADES[i // 85] for i in range(256)])


def read_frame(path: Path) -> bytes:
    frame = path.read_bytes()
    if len(frame) != 30_000:
        raise ValueError(f"Invalid frame length for {path.name}")
    return frame


def render() -> dict[str, bytes]:
    root = Path.cwd()
    tests = root / "tests"
    if not (tests / "render/preview.c").is_file():
        raise FileNotFoundError("Run python -m scripts.preview from the repository root")
    parts = root / "firmware/components"
    components = [parts / name for name in ("graphics", "dashboard", "display", "calendar")]
    sources = [parts / "graphics/gray.c", *(c / f"{c.name}.c" for c in components[1:])]
    sources.append(parts / "calendar/render.c")
    sources.extend([tests / "render/preview.c", tests / "render/samples.c"])
    sources.extend([parts / "weather/presets.c", parts / "weather/format.c"])
    includes = [component / "include" for component in components]
    includes.extend([parts / "weather/include", parts / "settings"])
    includes.extend([tests / "render", tests / "display", parts / "display"])
    with TemporaryDirectory() as tmp:
        work = Path(tmp)
        exe = work / ("preview.exe" if os.name == "nt" else "preview")
        compile_c(exe, sources, includes)
        subprocess.run([exe, work], check=True)
        return {path.stem: read_frame(path) for path in work.glob("*.bin")}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("-o", "--output", type=Path, default=Path("build/preview"))
    output = parser.parse_args().output.resolve()
    try:
        frames = render()
        output.mkdir(parents=True, exist_ok=True)
        for panel in ("weather", "calendar", "alpine"):
            for theme in ("light", "dark"):
                name = f"{panel}-{theme}"
                gray_image(frames[name]).save(output / f"{name}.png")
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        parser.error(str(exc))
    print(f"Saved previews in {output}")


if __name__ == "__main__":
    main()
