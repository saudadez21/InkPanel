import { samePreference } from "./preferences.ts";
import type { Status } from "./runtime.ts";
import type { Config, Settings, SlotState, Target } from "./types.ts";

/** The save that the display should show next. */
export interface Goal {
  revision?: number;
  panel: string | null;
  rotation: Target[] | null;
  images: SlotState[];
}

interface Progress {
  message: string;
  pending?: boolean;
  warning?: boolean;
}

const pending: Record<string, string> = {
  waiting: "Preparing the panel...",
  loading: "Loading image...",
  connecting: "Connecting to Wi-Fi...",
  syncing: "Synchronizing the clock...",
  fetching: "Getting the forecast...",
  refreshing: "Updating the display...",
};

// Only the main task can confirm the requested frame. The display can also
// be busy showing a setup code, a network message or an earlier revision.
export function applyProgress(target: Goal, status: Status): Progress {
  const wait = (message: string) => ({ message: "Saved. " + message, pending: true });
  const warn = (message: string) => ({ message: "Saved. " + message, warning: true });
  if (status.saved_revision !== target.revision) {
    return warn("Settings changed again. Choose Revert to reload.");
  }
  if (status.revision !== target.revision) return wait("Waiting for the panel...");
  const stage = status.apply;
  const active = status.activeTarget;
  const panel = active && !["calendar", "weather"].includes(active) ? "image" : active ?? target.panel;
  if (stage === "shown" || stage === "skipped") {
    const result = stage === "skipped" ? "Refresh skipped (no change)." : "Display updated.";
    if (panel === "weather" && status.weather === "expired") return warn(result + " Forecast expired.");
    if (panel === "weather" && (status.last_error === "wifi_failed" || status.weather === "failed")) {
      return warn(result + " No new forecast.");
    }
    if (panel === "weather" && !status.has_ip) return warn(result + " Using cached weather while offline.");
    return { message: "Saved. " + result };
  }
  if (stage === "failed") {
    if (status.last_error === "wifi_failed") return warn("Check the Wi-Fi settings.");
    if (status.last_error?.startsWith("image_")) return warn("Image unavailable. Check Status.");
    return warn("Display update failed. Check Status.");
  }
  if (stage === "no_wifi") return warn("Add a Wi-Fi network to continue.");
  if (stage === "setup") return warn("Wi-Fi setup is active. Follow the display.");
  if (stage === "waiting" && active === null && target.rotation?.length &&
      target.rotation.every(id => id.startsWith("image") && target.images[Number(id.slice(-1)) - 1] === "empty")) {
    return warn("Add a picture to one of the selected slots to start the rotation.");
  }
  if (panel === "image" && stage !== "refreshing") return wait(pending.loading);
  if (panel === "weather" && status.weather === "expired" && ["waiting", "connecting", "syncing"].includes(stage!)) {
    return warn("Forecast expired. InkPanel will retry.");
  }
  if (stage === "connecting" && status.last_error === "wifi_failed") return warn("Check the Wi-Fi settings.");
  if (stage === "waiting" && status.weather === "failed" && panel === "weather") {
    if (status.last_error === "weather_timeout") return warn("Forecast timed out. InkPanel will retry.");
    return warn("Forecast unavailable. InkPanel will retry.");
  }
  return wait(pending[stage!] || pending.waiting);
}

export const recoveryHints: Record<string, string> = {
  newer: "These settings need newer firmware. Disconnect and update InkPanel.",
  incompatible: "Unrecognized settings format. Disconnect and install the firmware that saved them.",
  storage: "Settings storage is unavailable. Restart InkPanel. If this persists, back up the flash before servicing it.",
  memory: "Not enough memory to read settings. Restart InkPanel and reconnect.",
  corrupt: "Saved settings are damaged. Reinstalling firmware won't repair them.",
  restart: "Settings reset. Disconnect, restart InkPanel and reconnect to set it up.",
};

// A revision can change even if the only edit was to a redacted password.
export function describeChanges(before: Config, after: Config) {
  const categories: Record<string, (keyof Settings)[]> = {
    "Wi-Fi": ["ssid", "open"],
    "display": ["dark", "rotate180"],
    "weather": ["name", "latitude", "longitude", "timezone", "interval", "screenInterval",
      "fahrenheit", "clock12", "dateStyle"],
    "calendar": ["calendarZone", "calendarEvents", "mondayStart"],
    "schedule": ["schedule"],
    "setup access": ["deviceName", "lanSetup"],
  };
  const changed: string[] = [];
  if (before.panel !== after.panel) changed.push("panel");
  if (before.images.some((state, i) => state !== after.images[i]) ||
      before.settings.imageSource !== after.settings.imageSource ||
      before.settings.imageSlot !== after.settings.imageSlot) changed.push("image");
  for (const [label, keys] of Object.entries(categories)) {
    if (keys.some(key => !samePreference(before.settings[key], after.settings[key]))) changed.push(label);
  }
  return changed.length ? "InkPanel settings changed (" + changed.join(", ") + ")." : "InkPanel settings were saved again.";
}
