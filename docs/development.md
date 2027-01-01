# Development

## Local checks

Use [ESP-IDF 6.1.1 for ESP32-C6](https://docs.espressif.com/projects/esp-idf/en/v6.1.1/esp32c6/get-started/index.html), uv with Python 3.13, a native C11 compiler, CMake and Node.js 24. Run from the repository root.

```sh
uv sync --locked
idf.py -C firmware build
uv run --locked pytest
uv run --locked python -m scripts.check_firmware
uv run --locked pre-commit run --all-files
```

For host tests alone, `idf.py -C firmware reconfigure` is sufficient.

Install Git hooks with `uv run --locked pre-commit install`.

## Flash from ESP-IDF

For a first install, connect the wired board and replace `COM12` with your port. For an existing InkPanel, use the [app-only update procedure](recovery.md#app-only-update).

```sh
idf.py -C firmware -p COM12 flash
```

[Connect and configure](guide.md#connect-and-save) after restarting.

## Panel previews

```sh
uv run --locked python -m scripts.preview
uv run --locked python -m scripts.weather new-york
```

Artwork uses four grayscale values: 0, 170, 237 and 255.

| Artwork | Dimensions |
| --- | --- |
| [Calendar](../firmware/components/calendar/valley.png) | 152 x 160 |
| [Weather](../firmware/components/dashboard/trees.png) | 168 x 105 |
| [Built-in image](../shared/alpine.png) | 400 x 300 |

Keep the weather illustration's rightmost three columns white and its top 18 rows clear for the icon.

After changing artwork, regenerate the firmware assets and review both themes.

```sh
uv run --locked python -m scripts.assets
```

[Regenerate the browser previews](../site/render/README.md#regenerate) when relevant.

## Time zones

Update the `tzdata` pin in [pyproject.toml](../pyproject.toml), then regenerate the time zone table.

```sh
uv lock
uv run --locked python -m scripts.assets
uv run --locked pytest tests/test_calendar.py
```

## Display test

Run the RAM test on the wired board without writing flash.

```sh
idf.py -C tests/panel build
python -m esptool --chip esp32c6 --port COM12 --no-stub load-ram tests/panel/build/panel_test.bin
python -m serial.tools.miniterm COM12 115200 --dtr 0 --rts 0
```

Allow **180 seconds between physical updates**, including across resets.

| Key | Action |
| --- | --- |
| `?` | Show test status |
| `f`, then `s` | Draw the light test card, then resend it to check for `skipped` |
| `q`, `p`, `a` | Move the marker using fast, partial or automatic refresh |
| `d`, `r` | Toggle theme or rotation |
| `1`, `K` | Show the sample forecast or calendar |
| `v` | Print sample checksums |
| `W` | Show the live forecast snapshot and print its CRC32 |

To test a live forecast, build with a generated `snapshot.txt` before loading the RAM image.

```sh
idf.py -C tests/panel "-DPANEL_SNAPSHOT=/absolute/path/to/snapshot.txt" build
```

Compare the CRC32 from `W` with the desktop preview. Clear the snapshot option with:

```sh
idf.py -C tests/panel -DPANEL_SNAPSHOT= build
```

Reset the board to resume the installed firmware. [Force a redraw](python.md#refresh-the-screen) after a RAM test, panel replacement or raw flash restore.

## Settings format

When changing the saved profile, provide defaults and validation for new fields. For incompatible changes, increment `PROFILE_SCHEMA` and test migration from older records. Public settings also follow the [USB compatibility rules](protocol.md#compatibility).

## Flash layout

See the [4 MiB partition table](../firmware/partitions.csv) for the `inkpanel-4m-factory-512k` layout and [command-line installation](recovery.md#command-line-install) for flash addresses.

## Build a USB package

Local firmware builds and CI runs on pushes and pull requests append `-dev` to the version in [pyproject.toml](../pyproject.toml). After the local checks, create the USB package in `dist/`.

```sh
uv run --locked python -m scripts.release
```

To build the release version locally, use a separate build directory so the version override stays out of development builds.

```sh
version=$(uv version --short)
idf.py -C firmware -B firmware/build-release "-DPROJECT_VER=$version" build
uv run --locked python -m scripts.check_firmware firmware/build-release
uv run --locked python -m scripts.release firmware/build-release --tag "v$version"
uv run --locked python -m scripts.release --verify "dist/InkPanel-v$version-USB.zip"
```

[Test the ZIP in the web installer](../site/README.md#build-and-test) before publishing.

## GitHub Actions

### CI

[CI](../.github/workflows/ci.yml) runs the full build and tests on every pull request and on branch pushes. Pushes that change only `site/` skip CI. On `main`, [Pages](#pages) handles those changes.

### Release

Open **Actions > Release > Run workflow** on `main` and choose `patch`, `minor` or `major`.

[Release](../.github/workflows/release.yml) uses `uv` to bump the shared Python and firmware version, then runs the full [CI](#ci) checks. Once they pass, it pushes the version commit (`pyproject.toml` and `uv.lock`) and the `vX.Y.Z` tag together and publishes the tested USB ZIP on GitHub Releases.

GitHub Actions needs permission to push to `main`. After a release, run `git pull --ff-only` on local `main`.

### Pages

[Pages](../.github/workflows/pages.yml) runs after a successful [Release](#release) and when a push to `main` changes `site/`, `shared/` or the Pages workflow itself. It builds and tests the site with the USB package from the latest GitHub Release, then deploys it to GitHub Pages.

To redeploy without releasing firmware, open **Actions > Pages > Run workflow** on `main`.
