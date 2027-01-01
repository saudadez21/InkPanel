import { crc32 } from "node:zlib";
import { editableHello, management, manual, status } from "./runtime-fixture.mjs";

const config = {
  revision: 7, panel: "weather", images: ["ready", "ready", "empty", "empty"],
  settings: {
    ssid: "Home", open: false, lanSetup: true, deviceName: "inkpanel",
    timezone: "America/New_York", name: "Ink Cove", latitude: 38.1234, longitude: -76.543,
    interval: 30, screenInterval: 0, dark: false, rotate180: false,
    dateStyle: 0, clock12: false, fahrenheit: false, imageSource: "builtin", imageSlot: 1,
    calendarZone: "America/New_York", calendarEvents: [], mondayStart: false, schedule: manual,
  },
};

// Saved pictures of upright stripes: one byte of four pixels, repeated.
const pictures = [0x1b, 0xe4].map(byte => ({
  data: byte.toString(16).repeat(400), crc32: crc32(Buffer.alloc(30000, byte)).toString(16).padStart(8, "0"),
}));

// Runs in the page. It answers like an InkPanel that is plugged in, and keeps what was saved.
function plugIn({ hello, config, status, management, pictures }) {
  const port = new EventTarget();
  let send, frame = 0, upload;
  const answers = {
    hello: () => hello,
    status: () => ({ ...status, revision: config.revision, saved_revision: config.revision }),
    "config.get": () => config,
    "config.set": ({ patch }) => {
      const { panel = config.panel, password, apPassword, ...settings } = patch;
      config = { ...config, revision: config.revision + 1, panel, settings: { ...config.settings, ...settings } };
      window.saved = patch;
      return { saved: true, revision: config.revision };
    },
    "transfer.write": ({ offset, data }) => {
      if (!offset) upload = { frame: ++frame, data: "" };
      upload.data += data;
      let crc = -1;
      if (upload.data.length === 60000) for (let i = 0; i < 60000; i += 2) {
        crc ^= parseInt(upload.data.slice(i, i + 2), 16);
        for (let k = 0; k < 8; k++) crc = crc >>> 1 ^ (crc & 1 && 0xedb88320);
      }
      return { frame: upload.frame, offset: upload.data.length / 2, crc32: (~crc >>> 0).toString(16).padStart(8, "0") };
    },
    "image.save": ({ slot, patch, crc32 }) => {
      if (window.failSave) {
        window.failSave = false;
        return null;
      }
      const { panel = config.panel, ...settings } = patch;
      config = { ...config, revision: config.revision + 1, panel, settings: { ...config.settings, ...settings },
        images: config.images.map((state, i) => i === slot - 1 ? "ready" : state) };
      pictures[slot - 1] = { data: upload.data, crc32, whole: true };
      window.uploaded = { slot, patch, data: upload.data };
      return { saved: true, revision: config.revision };
    },
    "image.delete": ({ slot }) => {
      config.images[slot - 1] = "empty";
      pictures[slot - 1] = null;
      if (slot === config.settings.imageSlot) config.settings.imageSource = "builtin";
      return { saved: true, revision: ++config.revision };
    },
    "management.status": () => management,
    "display.refresh": () => { window.refreshed = (window.refreshed ?? 0) + 1; return {}; },
    "image.read": ({ slot }) => ({ frame: slot, bytes: 30000, crc32: pictures[slot - 1].crc32 }),
    "transfer.read": ({ frame, offset }) => ({ frame, offset, data: pictures[frame - 1].whole ? pictures[frame - 1].data.slice(offset * 2, offset * 2 + 800) : pictures[frame - 1].data }),
  };
  port.setSignals = async () => {};
  port.open = async () => {
    port.readable = new ReadableStream({ start(input) { send = text => input.enqueue(new TextEncoder().encode(text)); } });
    port.writable = new WritableStream({
      write(bytes) {
        const request = JSON.parse(new TextDecoder().decode(bytes).replace(/^!\n/, ""));
        const result = answers[request.op](request);
        send(JSON.stringify({ v: 1, id: request.id, ...(result ? { ok: true, result } : { ok: false, error: "stale_frame" }) }) + "\n");
      },
    });
  };
  port.close = async () => {};
  Object.defineProperty(navigator, "serial", { configurable: true, value: { requestPort: async () => port } });
}

/** An init script that puts a pretend InkPanel on the USB port of the page. */
export const portWith = images => `(${plugIn})(${JSON.stringify({ hello: editableHello, config: { ...config, images }, status, management, pictures })})`;
export const pretendPort = portWith(config.images);
