"""Check the real firmware page against the one exercised in browser tests."""

import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_simulated_setup_matches_embedded_page(tmp_path):
    page = tmp_path / "index.html"
    subprocess.run(
        ["cmake", f"-DOUTPUT={page}", "-P", "firmware/components/web/embed.cmake"],
        cwd=ROOT,
        check=True,
    )
    simulated = subprocess.check_output(
        [
            "node",
            "--input-type=module",
            "-e",
            "import { setupPage } from './site/tools/setup.mjs'; "
            "process.stdout.write(await setupPage());",
        ],
        cwd=ROOT,
        text=True,
        encoding="ascii",
    )
    assert page.read_text(encoding="ascii") == simulated
    assert page.stat().st_size < 64 * 1024
