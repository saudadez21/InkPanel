import type { Entry, PanelName, Schedule, Target } from "./types.ts";

export const targets: Record<Target, string> = {
  weather: "Weather", calendar: "Calendar", builtin: "Built-in image",
  image1: "Slot 1", image2: "Slot 2", image3: "Slot 3", image4: "Slot 4",
};
export const intervals = [15, 30, 60, 120, 180];
export const maxEntries = 8;
export const isTarget = (value: unknown): value is Target => typeof value === "string" && Object.hasOwn(targets, value);
export const isZoneName = (value: unknown) => typeof value === "string" && /^[A-Za-z][A-Za-z0-9_+/-]{0,46}$/.test(value);
const isTime = (value: unknown) => typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

export function dailyError(entries: Entry[], target: (value: unknown) => boolean = isTarget) {
  if (!Array.isArray(entries) || entries.length > maxEntries ||
      !entries.every(entry => entry && Object.keys(entry).length === 2 && isTime(entry.at) && target(entry.target))) {
    return "Choose a time and panel for each daily switch.";
  }
  if (entries.some(({ at }, i) => i && at <= entries[i - 1].at)) return "List the daily times from earliest to latest, without repeats.";
  return "";
}

export function rotationError(rotation: Target[], target: (value: unknown) => boolean = isTarget) {
  if (!Array.isArray(rotation) || !rotation.every(target) || new Set(rotation).size !== rotation.length) {
    return "Choose each panel only once in the rotation.";
  }
  return "";
}

// A snapshot may contain a mode or target added by newer firmware. Editing uses the known choices.
export function scheduleError(value: any, deviceCode?: (value: unknown) => boolean) {
  if (!value || Object.keys(value).length !== 7 || !isZoneName(value.zone)) return "Check the display schedule.";
  const modeValid = deviceCode ? deviceCode(value.mode) : ["manual", "schedule", "rotation"].includes(value.mode);
  const intervalValid = deviceCode ? Number.isSafeInteger(value.interval) && value.interval >= 1 :
    intervals.includes(value.interval);
  if (!modeValid || !intervalValid) return "Check the display schedule.";
  const { mode, entries, rotation, quietStart, quietEnd } = value;
  const issue = dailyError(entries, deviceCode) || rotationError(rotation, deviceCode);
  if (issue) return issue;
  if (mode === "schedule" && !entries.length) return "Add a time to the daily schedule.";
  if (mode === "rotation" && !rotation.length) return "Add a panel to the rotation.";
  if ((quietStart !== "" || quietEnd !== "") && (!isTime(quietStart) || !isTime(quietEnd) || quietStart === quietEnd)) {
    return "Choose different start and end times for quiet hours.";
  }
  return "";
}

export function needsWifi(schedule: Schedule, panel: PanelName) {
  if (schedule.quietStart || schedule.mode === "schedule") return true;
  if (schedule.mode === "manual") return panel !== "image";
  return !schedule.rotation.some(target => target === "builtin" || target.startsWith("image"));
}
