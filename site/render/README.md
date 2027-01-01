# Browser previews

The site ships a prebuilt renderer and preview images. Regenerate them after changing the firmware's drawing code, defaults or [preview samples](../../tests/render/).

## Regenerate

Use the [development environment](../../docs/development.md#local-checks) and Zig 0.14.1. Add Zig to PATH or set `ZIG` to its executable path. Run `idf.py -C firmware reconfigure` before the first build.

After changing artwork, run `uv run --locked python -m scripts.assets` first.

From the repository root:

```sh
uv run --locked python -m scripts.build_renderer
node --test site/tests/render.test.mjs
uv run --locked pytest tests/test_config.py tests/test_render.py tests/test_weather.py
```

Review changes in both themes before updating the expected checksums in [render.test.mjs](../tests/render.test.mjs) and [test_render.py](../../tests/test_render.py).

To check the committed renderer and previews without modifying them:

```sh
uv run --locked python -m scripts.build_renderer --check
```
