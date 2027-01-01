import type { Place } from "../../place/code.ts";
import { forecastURL, renderWeather } from "../../panel/render.ts";

export interface Forecast {
  json: string;
  receivedMs: number;
  received: number;
}

export function remainingMs(forecast: Forecast) {
  const age = Date.now() - forecast.receivedMs;
  return age < 0 ? 0 : Math.max(0, 15 * 60 * 1000 - age);
}

// Per page only. Switching units or themes reuses the same forecast.
export function forecasts() {
  const cache = new Map<string, Forecast>();
  let pending: { key: string; controller: AbortController; promise: Promise<Forecast> } | null = null;

  async function download(place: Place, signal: AbortSignal) {
    const url = await forecastURL(place);
    const response = await fetch(url, {
      signal, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", redirect: "error",
    });
    if (response.status === 429) throw new Error("Open-Meteo is busy. Try again later.");
    if (!response.ok) throw new Error("Forecast unavailable. Try again later.");
    const json = await response.text();
    const receivedMs = Date.now();
    const sample = { json, receivedMs, received: Math.floor(receivedMs / 1000) };
    // Reject stale or malformed responses before they enter the cache.
    await renderWeather({ ...place, ...sample });
    return sample;
  }

  function cancel() {
    pending?.controller.abort();
    pending = null;
  }

  function get(place: Place): Promise<Forecast> {
    const key = JSON.stringify([place.latitude, place.longitude, place.timezone]);
    if (pending?.key === key) return pending.promise;
    cancel();
    const hit = cache.get(key);
    if (hit && remainingMs(hit) > 0) return Promise.resolve(hit);
    cache.delete(key);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    const promise = download(place, controller.signal).then(sample => {
      controller.signal.throwIfAborted();
      if (cache.size >= 12) cache.delete(cache.keys().next().value!);
      cache.set(key, sample);
      return sample;
    }).finally(() => {
      clearTimeout(timer);
      if (controller === pending?.controller) pending = null;
    });
    pending = { key, controller, promise };
    return promise;
  }

  return { get, cancel };
}
