import { validEvents } from "../panel/calendar.ts";
import { hasDuplicateFields } from "./json.ts";
import { isZoneName, scheduleError } from "./schedule.ts";
import { validateTimeZone } from "../place/code.ts";
import { isDeviceName, isImageSlot, screenIntervals } from "./runtime.ts";

import type { Preferences } from "./types.ts";

export const MAX_PREFERENCES_BYTES = 16 * 1024;
const format = "inkpanel", version = 1;
const locationKeys = ["name", "latitude", "longitude", "timezone"];
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const flag = (value: unknown) => typeof value === "boolean";
const integer = (min: number, max: number) => (value: any) => Number.isInteger(value) && value >= min && value <= max;

// Only these fields may cross the file boundary, even if the device gains new settings.
const fields: Record<string, (value: any) => unknown> = {
  deviceName: isDeviceName,
  panel: value => ["weather", "calendar", "image"].includes(value),
  imageSource: value => ["builtin", "custom"].includes(value),
  imageSlot: isImageSlot,
  dark: flag,
  rotate180: flag,
  interval: integer(15, 180),
  screenInterval: value => screenIntervals.includes(value),
  dateStyle: integer(0, 2),
  fahrenheit: flag,
  clock12: flag,
  name: value => typeof value === "string" && /^[\x20-\x7e]{1,63}$/.test(value) && value.trim(),
  latitude: value => Number.isFinite(value) && Math.abs(value) <= 90,
  longitude: value => Number.isFinite(value) && Math.abs(value) <= 180,
  timezone: value => typeof value === "string",
  calendarZone: isZoneName,
  mondayStart: flag,
  calendarEvents: validEvents,
  schedule: value => !scheduleError(value),
};

// Object field order can differ between a file and the device. List order matters.
export function samePreference(a: any, b: any): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  return Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(key => Object.hasOwn(b, key) && samePreference(a[key], b[key]));
}

export function validatePreferences<T extends object>(values: T): T {
  if (!object(values) || !Object.keys(values).length) throw new Error("No preferences found.");
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(fields, key)) throw new Error("The file contains an unsupported setting.");
    if (!fields[key](value)) {
      const field = key.replace(/[A-Z]/g, letter => " " + letter.toLowerCase());
      throw new Error("Check the " + field + " setting.");
    }
  }
  const { timezone, calendarZone, schedule } = values as Partial<Preferences>;
  for (const zone of [timezone, calendarZone, schedule?.zone]) {
    if (zone !== undefined) validateTimeZone(zone);
  }
  return values;
}

export function parsePreferences(text: string): Partial<Preferences> {
  if (typeof text !== "string") throw new Error("Choose an InkPanel JSON file.");
  if (text.length > MAX_PREFERENCES_BYTES || new TextEncoder().encode(text).length > MAX_PREFERENCES_BYTES) {
    throw new Error("Choose a JSON file up to 16 KiB.");
  }
  let file: unknown;
  try { file = JSON.parse(text); }
  catch { throw new Error("The file contains invalid JSON."); }
  if (!object(file) || file.format !== format || !Object.hasOwn(file, "preferences") || Object.keys(file).length !== 3) {
    throw new Error("Choose an InkPanel preferences file.");
  }
  if (file.version !== version) throw new Error("Unsupported preferences file version.");
  const patch = validatePreferences(file.preferences as Partial<Preferences>);

  if (hasDuplicateFields(text, file)) {
    throw new Error("The file contains duplicate fields.");
  }
  return patch;
}

export function exportPreferences(values: Partial<Preferences>, includeLocation = false, includeName = false) {
  const preferences: Record<string, unknown> = {};
  for (const key of Object.keys(fields)) {
    if (key === "deviceName" && includeName !== true) continue;
    if (includeLocation !== true && locationKeys.includes(key)) continue;
    if (Object.hasOwn(values, key)) preferences[key] = values[key as keyof Preferences];
  }
  validatePreferences(preferences);
  return JSON.stringify({ format, version, preferences }, null, 2) + "\n";
}
