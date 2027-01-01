import { el } from "../dom.ts";
import { defaultConfig } from "../panel/render.ts";
import { keepPage } from "../usb/navigation.ts";
import { startDevice } from "./device.ts";
import { mountPreview } from "./preview/index.ts";

try {
  const defaults = await defaultConfig();
  const preview = mountPreview();
  startDevice(keepPage, defaults, preview);
  el("loading").hidden = true;
  window.addEventListener("pagehide", event => {
    if (!event.persisted) preview.dispose();
  });
} catch (error) {
  el("loading").textContent = "The page did not load completely. Check your connection and reload it.";
  console.error(error);
}
