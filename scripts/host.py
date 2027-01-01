"""Compile the panel's portable C code for a local display check or preview."""

import os
import shutil
import subprocess
from pathlib import Path


def _msvc_command() -> list[str]:
    if shutil.which("cl"):
        return ["cl"]
    vswhere = (
        Path(os.environ["PROGRAMFILES(X86)"]) / "Microsoft Visual Studio/Installer/vswhere.exe"
    )
    if not vswhere.exists():
        raise FileNotFoundError("Install Visual Studio Build Tools with C++ or a C11 compiler")
    root = subprocess.check_output(
        [
            vswhere,
            "-latest",
            "-products",
            "*",
            "-requires",
            "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
            "-property",
            "installationPath",
            "-utf8",
        ],
        encoding="utf-8",
    ).strip()
    if not root:
        raise FileNotFoundError("Visual Studio Build Tools needs the C++ workload")
    setup = Path(root) / "Common7/Tools/VsDevCmd.bat"
    return ["cmd.exe", "/d", "/c", "call", setup, "-no_logo", "-arch=x64", "&&", "cl"]


def compile_c(exe: Path, sources: list[Path], includes: list[Path]) -> None:
    """Build a native C11 executable, keeping compiler artifacts beside it."""
    exe.parent.mkdir(parents=True, exist_ok=True)
    # An ESP-IDF terminal can put a RISC-V or Xtensa clang first on PATH.
    for name in ("cc", "gcc", "clang"):
        candidate = shutil.which(name)
        if not candidate:
            continue
        target = subprocess.check_output([candidate, "-dumpmachine"], text=True).strip()
        if target.startswith(("riscv32-", "xtensa-")):
            continue
        cmd = [candidate, "-std=c11", "-Wall", "-Wextra", "-o", exe]
        cmd.extend(f"-I{path}" for path in includes)
        # The Windows CRT provides math functions without a separate libm.
        libraries = [] if os.name == "nt" else ["-lm"]
        subprocess.run([*cmd, *sources, *libraries], cwd=exe.parent, check=True)
        return

    if os.name != "nt":
        raise FileNotFoundError("Install a host C11 compiler such as GCC or Clang")
    cmd = [*_msvc_command(), "/nologo", "/std:c11", "/W4", f"/Fe:{exe}"]
    cmd.extend(f"/I{path}" for path in includes)
    subprocess.run([*cmd, *sources], cwd=exe.parent, check=True)
