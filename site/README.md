# InkPanel website

Built with Astro and TypeScript. Run the following commands in `site/` with Node.js 24.

## Run locally

```sh
npm ci
npm run dev
```

Open [localhost:4321/InkPanel/](http://localhost:4321/InkPanel/). For USB, use desktop Chrome or Edge on localhost or HTTPS.

## Build and test

The full test suite requires desktop Chrome or Edge and a firmware ZIP. [Build a development package](../docs/development.md#build-a-usb-package) for the command below, or replace the path with a release ZIP.

```sh
npm run firmware -- "../dist/InkPanel-v$(uv version --short)-dev-USB.zip"
npm test
npm run preview
```

To build without running tests, use `npm run build`.

## Device settings page

Preview the device settings page without hardware:

```sh
npm run setup
```

For location search, also run `npm run dev` on port 4321.

To test from another device on the local network, run in separate terminals:

```sh
npm run setup -- --host
npm run dev -- --host
```

## Maintenance

Keep each `film.webp` with its matching `film.json`.

After changing the firmware's drawing code or defaults, [regenerate the panel renderer](render/README.md#regenerate).

When the enclosure changes, regenerate `src/model/frame.glb` using the external exporter, [enclosure geometry](../hardware/enclosure/geometry.py) and [board models](src/model/NOTICES.md). Run `npm test` after updating the model.
