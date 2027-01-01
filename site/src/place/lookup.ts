import type { Find } from "../dom.ts";
import type { Place } from "./code.ts";

export interface Match extends Place {
  region: string;
  country: string;
  /** Set for a name in Chinese, which the screen cannot show. */
  id?: number;
}

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";

async function ask(path: string, params: Record<string, string>, signal?: AbortSignal) {
  const url = new URL("https://geocoding-api.open-meteo.com/v1/" + path);
  url.search = String(new URLSearchParams(params));

  let data: any;
  try {
    const response = await fetch(url, {
      signal, credentials: "omit", referrerPolicy: "no-referrer", redirect: "error", cache: "no-store",
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    data = await response.json();
  } catch (error) {
    if (signal?.aborted || (error as Error).name === "AbortError") throw error;
    throw new Error("City search failed. Check the connection or enter coordinates manually.", { cause: error });
  }

  // Open-Meteo omits results when there are no matches.
  if (!data || typeof data !== "object" || Array.isArray(data) || data.error ||
      (data.results !== undefined && !Array.isArray(data.results))) {
    throw new Error("Unexpected search response. Try again or enter coordinates manually.");
  }
  return data;
}

const chinese = (name: string) => /\p{Script=Han}/u.test(name);

// GeoNames keeps Chinese names under three languages, some only with the suffix for "city".
async function searchChinese(name: string, signal?: AbortSignal) {
  const suffix = "\u5e02", city = name.length > 2 && name.endsWith(suffix) ? name.slice(0, -1) : name;
  const names = [city, city + suffix];
  // The last answer for a place counts. "zh" is the most likely to have the region in Chinese.
  const answers = await Promise.allSettled(["zh-TW", "zh-CN", "zh"].flatMap(language =>
    names.map(name => ask("search", { name, count: "8", language }, signal))));
  // Keep partial results at the deadline. A user cancellation discards everything.
  if (signal?.aborted && signal.reason?.name !== "TimeoutError") throw signal.reason;
  const matches = answers.flatMap(answer => answer.status === "fulfilled" ? answer.value.results ?? [] : []);
  const failure = answers.find(answer => answer.status === "rejected");
  if (!matches.length && failure) throw failure.reason;
  const rows = new Map(matches.map(row => [row?.id, row]));
  // Villages often share the name of a large city. Similar names come last.
  const exact = (row: any) => Number(names.includes(text(row?.name)));
  return [...rows.values()]
    .sort((a, b) => exact(b) - exact(a) || (b?.population || 0) - (a?.population || 0)).slice(0, 8);
}

/** The English name for the screen, or "" if there is none. */
export async function englishName(id: number, signal?: AbortSignal) {
  try { return text((await ask("get", { id: String(id), language: "en" }, signal)).name); }
  catch { return ""; }
}

export async function searchPlaces(query: string, signal?: AbortSignal) {
  const name = query.trim();
  if (!name) return [];
  const rows = chinese(name) ? await searchChinese(name, signal)
    : (await ask("search", { name, count: "8", language: "en" }, signal)).results ?? [];
  const places: Match[] = [];
  for (const row of rows) {
    if (!text(row?.name) ||
        !Number.isFinite(row.latitude) || Math.abs(row.latitude) > 90 ||
        !Number.isFinite(row.longitude) || Math.abs(row.longitude) > 180) continue;
    places.push({
      name: text(row.name),
      region: text(row.admin1) || text(row.admin2),
      country: text(row.country) || text(row.country_code),
      latitude: row.latitude, longitude: row.longitude,
      timezone: text(row.timezone),
      ...chinese(text(row.name)) && Number.isInteger(row.id) && { id: row.id },
    });
  }
  return places;
}

// Both the location tool and the USB editor use the same picker. Browsers
// cannot cancel getCurrentPosition, so ignore callbacks after the user moves on.
export function placeLookup(el: Find, status: (text: string, error?: boolean) => void, select: (place: Place, message: string) => void) {
  const query = el("query"), find = el("find"), locate = el("locate");
  const matches = el("matches"), results = el("places"), cancel = el("clear-results");
  let pending: AbortController | null = null;

  function reset() {
    pending?.abort();
    pending = null;
    cancel.hidden = matches.hidden = true;
    results.replaceChildren();
    find.disabled = locate.disabled = false;
    status("");
  }

  function start(button: HTMLButtonElement | HTMLInputElement, message: string) {
    reset();
    pending = new AbortController();
    button.disabled = true;
    cancel.hidden = false;
    cancel.textContent = "Cancel";
    status(message);
    return pending.signal;
  }

  function fail(message: string) {
    reset();
    status(message, true);
  }

  function showMatches(places: Match[], signal: AbortSignal) {
    if (!places.length) {
      reset();
      status(`No matches. Try ${chinese(query.value) ? "the English name" : "another city"} or enter coordinates manually.`);
      return;
    }
    for (const place of places) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      const label = document.createElement("span");
      const area = document.createElement("small");
      const coordinates = document.createElement("small");
      const region = [place.region, place.country].filter(Boolean).join(", ");
      label.textContent = place.name;
      area.textContent = region;
      coordinates.className = "coordinates";
      coordinates.textContent = [place.latitude, place.longitude].map(n => n.toFixed(3)).join(", ");
      label.append(area);
      button.append(label, coordinates);
      button.onclick = async () => {
        if (signal.aborted) return;
        let { name } = place;
        if (place.id) {
          const signal = start(find, "Getting the English name...");
          let timeout;
          const late = new Promise<string>(done => { timeout = setTimeout(done, 5000, ""); });
          name = await Promise.race([englishName(place.id, signal), late]);
          clearTimeout(timeout);
          if (signal.aborted) return;
        }
        reset();
        query.value = [place.name, region].filter(Boolean).join(", ");
        query.focus({ preventScroll: true });
        select({ ...place, name }, place.timezone);
      };
      item.append(button);
      results.append(item);
    }
    matches.hidden = false;
    cancel.textContent = "Dismiss";
    status("Choose a place.");
  }

  async function search(event: Event) {
    event.preventDefault();
    const term = query.value.trim();
    if (!term) {
      reset();
      query.focus();
      return;
    }
    const signal = start(find, "Searching...");
    // A timeout stops the requests but leaves any partial matches selectable.
    const request = new AbortController();
    const cancelRequest = () => request.abort();
    signal.addEventListener("abort", cancelRequest);
    const timer = setTimeout(() => request.abort(new DOMException("Timed out", "TimeoutError")), 12000);
    try {
      const places = await searchPlaces(term, request.signal);
      if (!signal.aborted) showMatches(places, signal);
    } catch (error) {
      if (!signal.aborted) fail(request.signal.aborted
        ? "Search timed out. Try again or enter coordinates manually." : (error as Error).message);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancelRequest);
      if (!signal.aborted) find.disabled = false;
    }
  }

  query.oninput = reset;
  cancel.onclick = () => {
    reset();
    query.focus();
  };
  locate.onclick = () => {
    if (!window.isSecureContext || !navigator.geolocation) {
      fail("Location unavailable. Search for a city or enter coordinates manually.");
      return;
    }
    const signal = start(locate, "Getting the current location...");
    function failed(error: { code?: number }) {
      if (signal.aborted) return;
      const reason = error.code === 1 ? "Location permission denied." :
        error.code === 3 ? "Location request timed out." : "Could not determine the current location.";
      fail(reason + " Search for a city or enter coordinates manually.");
    }
    try {
      navigator.geolocation.getCurrentPosition(({ coords }) => {
        if (signal.aborted) return;
        reset();
        query.value = "";
        select({
          latitude: coords.latitude, longitude: coords.longitude,
          timezone: new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC", name: "My location",
        }, "Location detected. Check the name and time zone.");
      }, failed, { timeout: 15000, maximumAge: 0 });
    } catch (error) {
      failed(error as GeolocationPositionError);
    }
  };
  window.addEventListener("pagehide", reset);
  return { search, reset };
}
