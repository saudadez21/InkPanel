export interface Place {
  name: string;
  latitude: number;
  longitude: number;
  timezone: string;
}

/** A mistake in one field, which the page can then point at. */
export interface FieldError extends Error {
  field: string;
}

const validName = (value: string) => /^[\x20-\x7e]{1,63}$/.test(value) && !value.includes("|");

// Suggest an ASCII name only for search results. Never transliterate typed names.
export function displayName(value: unknown) {
  if (typeof value !== "string") return "";
  const name = value.trim().normalize("NFKD").replace(/\p{M}/gu, "")
    .replace(/[\u2018\u2019]/g, "'").replace(/[\u2010-\u2014]/g, "-");
  return validName(name) ? name : "";
}

function invalid(field: string, message: string): never {
  throw Object.assign(new Error(message), { field });
}

function coordinate(value: string | number, field: string, limit: number, format: Intl.NumberFormat) {
  const message = "Enter a " + field + " from -" + limit + " to " + limit + ".";
  if (typeof value === "string") {
    value = value.trim();
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) invalid(field, message);
    // Check before conversion so even 90.000000000000001 is out of range.
    const [degrees, fraction = ""] = value.replace(/^[+-]/, "").split(".");
    if (Number(degrees) === limit && /[1-9]/.test(fraction)) invalid(field, message);
  } else if (!Number.isFinite(value)) {
    invalid(field, message);
  }
  if (Math.abs(Number(value)) > limit) invalid(field, message);
  const rounded = format.format(value as number);
  return rounded.startsWith("-") && Number(rounded) === 0 ? rounded.slice(1) : rounded;
}

export function roundedCoordinates({ latitude, longitude }: { latitude: string | number; longitude: string | number }, precision: string | number = 2) {
  if (typeof precision === "string" && /^[1-6]$/.test(precision)) precision = Number(precision);
  if (typeof precision === "string" || !Number.isInteger(precision) || precision < 1 || precision > 6) {
    invalid("precision", "Choose 1 to 6 decimal places.");
  }
  // Format from the original decimal each time. Intl rounds ties away from zero.
  const format = new Intl.NumberFormat("en-US", {
    minimumFractionDigits: precision, maximumFractionDigits: precision,
  });
  return {
    latitude: coordinate(latitude, "latitude", 90, format),
    longitude: coordinate(longitude, "longitude", 180, format),
  };
}

export function validateTimeZone(zone: string) {
  if (!/^[A-Za-z][A-Za-z0-9_+/-]{0,46}$/.test(zone)) {
    invalid("timezone", "Enter an IANA time zone such as America/New_York.");
  }
  try {
    return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    invalid("timezone", "This browser does not recognize the time zone.");
  }
}

/** The zone with its usual capital letters, which the firmware needs, or "" if it is unknown. */
export function zoneName(zone: string) {
  try { return validateTimeZone(zone); }
  catch { return ""; }
}

export function locationCode({ latitude, longitude, timezone, name }: Record<keyof Place, string | number>, precision: string | number = 2) {
  const { latitude: lat, longitude: lon } = roundedCoordinates({ latitude, longitude }, precision);
  const zone = typeof timezone === "string" ? timezone.trim() : "";
  validateTimeZone(zone);
  const label = typeof name === "string" ? name.trim() : "";
  if (!validName(label)) invalid("name", "Use 1 to 63 printable ASCII characters without |.");
  return ["INKLOC1", lat, lon, zone, label].join("|");
}

export function parseLocationCode(text: string): Place {
  const fields = text.split("|").map(v => v.trim());
  const [version, latitude, longitude, timezone, name] = fields;
  if (version !== "INKLOC1" || fields.length !== 5 ||
      ![latitude, longitude].every(v => /^[+-]?\d+(?:\.\d+)?$/.test(v))) {
    invalid("code", "Paste a complete INKLOC1 code from the location tool.");
  }
  // Reuse the generator's checks without rounding the supplied coordinates.
  locationCode({ latitude, longitude, timezone, name });
  return { latitude: Number(latitude), longitude: Number(longitude), timezone, name };
}
