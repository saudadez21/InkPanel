"""Run the image store on simulated NOR flash with interrupted writes and erases."""

import os
import subprocess
from pathlib import Path

from scripts.host import compile_c


def test_image_store(tmp_path):
    tests = Path(__file__).resolve().parent
    store = tests.parent / "firmware/components/image_store"
    sources = [store / "image_store.c", store / "crc32.c", tests / "image_store/test_image_store.c"]
    includes = [tests / "image_store", store / "include"]
    exe = tmp_path / ("image_store.exe" if os.name == "nt" else "image_store")
    compile_c(exe, sources, includes)
    subprocess.run([exe], cwd=tmp_path, check=True)
