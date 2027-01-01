import { el } from "../../dom.ts";
import { validDate } from "../../panel/calendar.ts";
import { packImage } from "../../../../shared/image-filters.js";
import { mountFrame } from "./frame.ts";
import type { Preferences } from "../types.ts";
import { forecasts, remainingMs, type Forecast } from "./weather.ts";
import { renderCalendar, renderWeather } from "../../panel/render.ts";

async function landscape() {
  const image = new Image();
  image.src = String(new URL("../../../../shared/alpine.png", import.meta.url));
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = 400;
  canvas.height = 300;
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(image, 0, 0);
  return packImage(ctx.getImageData(0, 0, 400, 300).data, "nearest", 128);
}

function localDate(timeZone: string | undefined): string {
  let format;
  try {
    format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  } catch {
    return localDate(undefined); // This browser lacks a zone the device has.
  }
  const parts = Object.fromEntries(format.formatToParts().map(p => [p.type, p.value]));
  return [parts.year, parts.month, parts.day].join("-");
}

export function mountPreview() {
  const sample = el("preview-sample"), live = el("preview-live");
  const today = el("today"), note = el("preview-note");
  const previousDay = el("day-previous"), nextDay = el("day-next");
  const view = mountFrame(), credit = el("weather-credit"), lookup = forecasts();
  const events = new AbortController();
  const { signal } = events;
  let current: Preferences | null = null, builtin: Promise<Uint8Array> | null = null;
  let forecast: Forecast | null = null, request: Promise<Forecast> | null = null;
  let expiry: ReturnType<typeof setTimeout> | undefined, calendarZone = "", sequence = 0;

  function source() {
    sample.setAttribute("aria-pressed", String(!forecast));
    live.setAttribute("aria-pressed", String(Boolean(forecast)));
    live.disabled = Boolean(request);
    live.textContent = request ? "Loading..." : "Live";
  }

  function resetForecast() {
    clearTimeout(expiry);
    lookup.cancel();
    request = forecast = null;
    source();
  }

  function checkForecast() {
    clearTimeout(expiry);
    if (!forecast) return;
    const remaining = remainingMs(forecast);
    if (remaining > 0) {
      expiry = setTimeout(() => draw(), remaining);
      return;
    }
    forecast = null;
    source();
    return "Forecast expired. Showing sample data.";
  }

  function clearPreview() {
    view.clear();
    credit.hidden = true;
  }

  // Local renders never request a serial port or write the selected preview date into settings.
  async function draw(image?: Uint8Array | null, message = "") {
    const patch = current, id = ++sequence;
    note.textContent = "";
    if (!patch || (patch.panel === "image" && patch.imageSource === "custom" && !image)) {
      clearPreview();
      note.textContent = message || (patch ? "Choose an image to preview." : "Check the panel settings.");
      return;
    }
    try {
      let bytes: Uint8Array;
      if (patch.panel === "weather") {
        message = checkForecast() ?? message;
        try {
          bytes = await renderWeather({ ...patch, ...forecast });
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          if (id !== sequence || signal.aborted) return;
          // Keep the draft intact while the user edits the location.
          resetForecast();
          const { fahrenheit, clock12, dateStyle } = patch;
          bytes = await renderWeather({ fahrenheit, clock12, dateStyle });
          message = "Check the location. Showing sample data.";
        }
      } else if (patch.panel === "calendar") {
        const valid = validDate(today.value);
        previousDay.disabled = !valid || today.value === "2000-01-01";
        nextDay.disabled = !valid || today.value === "2099-12-31";
        if (!valid) throw new RangeError("Choose a preview date from 2000 to 2099.");
        bytes = await renderCalendar({ ...patch, today: today.value });
      } else if (patch.imageSource === "builtin") {
        bytes = await (builtin ??= landscape());
      } else {
        bytes = image!;
      }
      if (id !== sequence || signal.aborted) return;
      view.set(bytes, patch.dark);
      if (patch.panel === "weather") note.textContent = message;
      credit.hidden = patch.panel !== "weather" || !forecast;
    } catch (error) {
      if (id !== sequence || signal.aborted) return;
      clearPreview();
      if (patch.imageSource === "builtin") builtin = null;
      note.textContent = error instanceof RangeError ? error.message : "Preview unavailable. Check your settings or reload.";
    }
  }

  function update(patch: Preferences | null, image?: Uint8Array | null, placeholder?: string) {
    if (signal.aborted) return;
    const weather = patch?.panel === "weather", calendar = patch?.panel === "calendar";
    el("forecast-source").hidden = !weather;
    el("preview-date").hidden = !calendar;
    if (!weather || current?.panel !== "weather" ||
        current.latitude !== patch.latitude || current.longitude !== patch.longitude || current.timezone !== patch.timezone) {
      resetForecast();
    }
    if (calendar && (!today.value || calendarZone !== patch.calendarZone)) {
      calendarZone = patch.calendarZone;
      today.value = localDate(calendarZone);
    }
    if (current?.panel === "image" && current.imageSource === "custom" && (!image || patch?.imageSource !== "custom")) {
      clearPreview();
    }
    current = patch;
    return draw(image, placeholder);
  }

  sample.addEventListener("click", () => {
    if (current?.panel !== "weather") return;
    resetForecast();
    draw();
  }, { signal });

  live.addEventListener("click", async () => {
    if (current?.panel !== "weather" || request) return;
    note.textContent = "";
    const pending = request = lookup.get(current);
    source();
    try {
      const data = await pending;
      if (request !== pending) return;
      forecast = data;
      draw();
    } catch (error) {
      if (request !== pending) return;
      forecast = null;
      const reason = error instanceof Error && error.message.startsWith("Open-Meteo") ? error.message : "Could not load the forecast.";
      draw(null, reason + " Showing sample data.");
    } finally {
      if (request === pending) {
        request = null;
        source();
      }
    }
  }, { signal });

  today.addEventListener("input", () => {
    if (current?.panel === "calendar") draw();
  }, { signal });
  function stepDay(delta: number) {
    if (current?.panel !== "calendar" || !validDate(today.value)) return;
    // Move by civil days, independent of the browser's daylight saving transitions.
    const day = new Date(today.value);
    day.setUTCDate(day.getUTCDate() + delta);
    const next = day.toISOString().slice(0, 10);
    if (!validDate(next)) return;
    today.value = next;
    draw();
  }
  previousDay.addEventListener("click", () => stepDay(-1), { signal });
  nextDay.addEventListener("click", () => stepDay(1), { signal });
  el("today-reset").addEventListener("click", () => {
    if (current?.panel !== "calendar") return;
    today.value = localDate(current.calendarZone);
    draw();
  }, { signal });

  return {
    update,
    reset() {
      ++sequence;
      current = null;
      clearPreview();
      today.value = "";
      resetForecast();
    },
    dispose() {
      events.abort();
      clearTimeout(expiry);
      request = null;
      lookup.cancel();
    },
  };
}
