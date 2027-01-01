import { FRAME_SIZE } from "../../../shared/pixels.js";
import type { Config, Preferences } from "../configure/types.ts";
import type { Place } from "../place/code.ts";
import { validDate, validEvents } from "./calendar.ts";

/** What the firmware's own drawing code offers, compiled to WebAssembly. */
interface Renderer {
  memory: WebAssembly.Memory;
  body: WebAssembly.Global;
  city: WebAssembly.Global;
  zone: WebAssembly.Global;
  _initialize(): void;
  default_config(): number;
  forecast_url(latitude: number, longitude: number): number;
  render_weather(received: number, fahrenheit: boolean, clock12: boolean, dateStyle: number): number;
  render_calendar(day: number): number;
}

export type WeatherOptions = Partial<Preferences> & { json?: string | null; received?: number };
export type CalendarOptions = Partial<Preferences> & { today?: string };

// One shared instance is loaded on the first request for a live preview.
let loading: Promise<{ api: Renderer; defaults: Config }> | undefined;

async function load() {
  const response = await fetch(new URL("./inkpanel.wasm", import.meta.url));
  if (!response.ok) throw new Error("Preview renderer unavailable");
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
  const api = instance.exports as unknown as Renderer;
  api._initialize();
  return { api, defaults: JSON.parse(readText(api, api.default_config())) };
}

function readText(api: Renderer, offset: number) {
  if (!offset) throw new Error("Renderer returned no data");
  const bytes = new Uint8Array(api.memory.buffer, offset);
  return new TextDecoder().decode(bytes.subarray(0, bytes.indexOf(0)));
}

export async function defaultConfig() {
  const { defaults } = await (loading ??= load());
  return structuredClone(defaults);
}

function frame(api: Renderer, offset: number) {
  if (!offset) throw new Error("Panel preview failed");
  // Rows run left to right, MSB first. Copy before the next render reuses this buffer.
  return new Uint8Array(api.memory.buffer, offset, FRAME_SIZE).slice();
}

const encoder = new TextEncoder();

function put(api: Renderer, field: "body" | "city" | "zone", value: string, size: number) {
  const bytes = new Uint8Array(api.memory.buffer, api[field].value, size);
  const { read, written } = encoder.encodeInto(value, bytes);
  if (read !== value.length || written === size) throw new RangeError("Preview input is too long.");
  bytes[written] = 0;
}

function printable(text: unknown) {
  return typeof text === "string" && !/[^\x20-\x7e]/.test(text);
}

function location(api: Renderer, { name, latitude, longitude, timezone }: Place) {
  if (!printable(name) || !name.trim() || !printable(timezone) ||
      !Number.isFinite(latitude) || !Number.isFinite(longitude)) throw new RangeError("Invalid location.");
  put(api, "city", name, 64);
  put(api, "zone", timezone, 48);
  const offset = api.forecast_url(latitude, longitude);
  if (!offset) throw new RangeError("Invalid location.");
  return offset;
}

export async function forecastURL(place: Partial<Place> = {}) {
  const { api, defaults } = await (loading ??= load());
  return readText(api, location(api, { ...defaults.settings, ...place }));
}

export async function renderWeather(options: WeatherOptions = {}) {
  const { api, defaults } = await (loading ??= load());
  const prefs = { ...defaults.settings, ...options };
  const { fahrenheit, clock12, dateStyle, json = null, received = Math.floor(Date.now() / 1000) } = prefs;
  if (![0, 1, 2].includes(dateStyle) || typeof fahrenheit !== "boolean" || typeof clock12 !== "boolean") {
    throw new RangeError("Invalid weather preferences.");
  }
  // No await between filling a shared input buffer and copying its frame.
  location(api, prefs);
  if (json !== null) {
    if (typeof json !== "string" || json.includes("\0") || json.length > 8191 ||
        !Number.isInteger(received) || received <= 0 || received > 0xffffffff) {
      throw new RangeError("Invalid forecast.");
    }
    put(api, "body", json, 8192);
  }
  return frame(api, api.render_weather(json === null ? 0 : received, fahrenheit, clock12, dateStyle));
}

export async function renderCalendar(options?: CalendarOptions) {
  const { api, defaults } = await (loading ??= load());
  if (options === undefined) return frame(api, api.render_calendar(0));
  const { today, calendarEvents, mondayStart }: CalendarOptions = { ...defaults.settings, ...options };
  if (!validDate(today) || !validEvents(calendarEvents) || typeof mondayStart !== "boolean") {
    throw new RangeError("Invalid calendar date or event.");
  }
  // The date is for preview only. Parse the event list with the device's configuration code.
  put(api, "body", JSON.stringify({ calendarEvents, mondayStart }), 2049);
  return frame(api, api.render_calendar(Date.parse(today) / 1000));
}
