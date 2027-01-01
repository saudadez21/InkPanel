import type { Find } from "../../dom.ts";
import type { Place } from "../../place/code.ts";
import { placeLookup } from "../../place/lookup.ts";
import { displayName, parseLocationCode, roundedCoordinates, validateTimeZone } from "../../place/code.ts";

const hint = "City or postal code";
const keys = ["name", "latitude", "longitude", "timezone"] as const;

/** "note" tells which time zones the rest of the page uses, once a place is picked. */
export function weatherPlace(field: Find, changed: () => void, note: () => string) {
  const precision = field("precision"), details = field("place-options");
  const query = field("query"), code = field("code"), name = field("name"), zone = field("timezone");
  const feedback = field("feedback");
  const lookup = placeLookup(field, status, select);
  let original: Place | null = null, selected = false;

  function status(text: string, error = false) {
    feedback.textContent = text;
    feedback.classList.toggle("error", error);
  }

  function clear() {
    lookup.reset();
    original = null;
    selected = false;
    query.value = code.value = "";
    precision.value = "2";
    name.setCustomValidity("");
    zone.setCustomValidity("");
  }

  // The empty search box shows the current place, and what to type once it is in use.
  function label() {
    query.placeholder = name.value.trim() || hint;
  }

  function fill(place: Record<keyof Place, string | number>, picked = true) {
    selected = picked;
    for (const key of keys) field(key).value = String(place[key]);
    label();
  }

  function select(place: Place) {
    // Only round new searches and GPS readings. Saved values, imports and
    // manual coordinates retain their precision when other settings change.
    original = place;
    query.value = code.value = "";
    fill({ ...place, ...roundedCoordinates(place, precision.value), name: displayName(place.name) });
    changed();
    if (!name.value || !zone.value) {
      details.open = true;
      status(!name.value ? "Enter a display name in ASCII." : "Choose a time zone for this location.");
      (!name.value ? name : zone).focus();
    } else {
      status((name.value === "My location" ? "Using the browser's time zone, " : "") + zone.value + ". " + note());
    }
  }

  field("find").onclick = lookup.search;
  query.onkeydown = event => {
    if (event.key === "Enter" && !event.isComposing) lookup.search(event);
    if (event.key === "Escape") lookup.reset();
  };
  query.onfocus = () => { query.placeholder = hint; };
  query.onblur = label;

  // Keep the browser's full-precision result so increasing precision after
  // a search does not add zeroes to an already rounded coordinate.
  precision.oninput = () => {
    if (!original) return;
    const point = roundedCoordinates(original, precision.value);
    field("latitude").value = point.latitude;
    field("longitude").value = point.longitude;
    changed();
  };
  for (const key of keys) {
    field(key).oninput = () => {
      lookup.reset();
      query.value = code.value = "";
      if (key === "latitude" || key === "longitude") original = null;
      label();
      changed();
    };
  }
  code.oninput = () => {
    lookup.reset();
    original = null;
    query.value = "";
    changed();
  };
  field("applyCode").onclick = () => {
    lookup.reset();
    try {
      const parsed = parseLocationCode(code.value);
      original = null;
      query.value = code.value = "";
      fill(parsed);
      changed();
      status("Location code applied to the draft. " + note());
    } catch (error) {
      status((error as Error).message, true);
      code.focus();
    }
  };
  zone.addEventListener("focus", () => {
    const ids = new Set(["UTC", ...(Intl.supportedValuesOf?.("timeZone") ?? [])]);
    for (const id of ids) field("zones").append(new Option(id, id));
  }, { once: true });

  return {
    clear, cancel: lookup.reset,
    get selected() { return selected; },
    /** A location code was entered but not applied yet. */
    get pending() { return Boolean(code.value.trim()); },
    load(settings: Place, picked = false) {
      clear();
      fill(settings, picked);
    },
    draft(savedZone: string, validate: (keys: readonly string[]) => boolean): Place | undefined {
      if (code.value.trim()) {
        details.open = true;
        status("Apply the location code or choose a city.", true);
        code.focus();
        return;
      }
      zone.setCustomValidity("");
      if (zone.value !== savedZone) {
        try { validateTimeZone(zone.value); }
        catch (error) { zone.setCustomValidity((error as Error).message); }
      }
      name.setCustomValidity(name.value.trim() ? "" : "Enter a display name.");
      if (!validate(keys)) return;
      return {
        name: name.value, timezone: zone.value,
        latitude: field("latitude").valueAsNumber, longitude: field("longitude").valueAsNumber,
      };
    },
  };
}
