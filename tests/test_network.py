"""Drive the firmware's radio state transitions with synchronous IDF events."""

import os
import subprocess
from pathlib import Path

from scripts.host import compile_c


def test_network(tmp_path):
    tests = Path(__file__).resolve().parent
    driver = tests.parent / "firmware/components/network"
    # All simulated APIs live in test_network.c. Keep empty SDK headers out of Git.
    for name in (
        "bootloader_random",
        "esp_check",
        "esp_event",
        "esp_netif",
        "esp_netif_sntp",
        "esp_random",
        "esp_wifi",
        "freertos/FreeRTOS",
        "freertos/event_groups",
        "freertos/semphr",
        "lwip/apps/sntp",
        "lwip/dns",
        "mbedtls/platform_util",
    ):
        header = tmp_path / f"{name}.h"
        header.parent.mkdir(parents=True, exist_ok=True)
        header.touch()
    exe = tmp_path / ("network.exe" if os.name == "nt" else "network")
    includes = [
        tmp_path,
        tests / "display",
        driver / "include",
        driver.parent / "board/include",
        driver,
    ]
    compile_c(exe, [tests / "network/test_network.c"], includes)
    subprocess.run([exe], cwd=tmp_path, check=True)


def test_network_check(tmp_path):
    tests = Path(__file__).resolve().parent
    firmware = tests.parent / "firmware"
    parser = firmware / "managed_components/espressif__cjson/cJSON"
    for name in ("freertos/FreeRTOS", "lwip/netdb", "mbedtls/platform_util"):
        header = tmp_path / f"{name}.h"
        header.parent.mkdir(exist_ok=True)
        header.touch()
    exe = tmp_path / ("check.exe" if os.name == "nt" else "check")
    compile_c(
        exe,
        [tests / "network/test_check.c", parser / "cJSON.c"],
        [
            tmp_path,
            tests / "display",
            firmware / "main",
            parser,
            *(firmware / "components").glob("*/include"),
        ],
    )
    subprocess.run([exe], cwd=tmp_path, check=True)
