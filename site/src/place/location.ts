import { el } from "../dom.ts";
import { displayName, locationCode, type FieldError, type Place } from "./code.ts";
import { placeLookup } from "./lookup.ts";
import { deviceAddress, sendPlace, type Answer } from "./send.ts";

const code = document.querySelector<HTMLTextAreaElement>("#code")!;
const marker = document.querySelector<SVGGElement>("#marker")!;
const fields = ["latitude", "longitude", "timezone", "name"] as const;
const localZone = new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const zones = new Set([localZone, "UTC", ...(Intl.supportedValuesOf?.("timeZone") ?? [])]);
for (const zone of zones) el("zones").append(new Option(zone, zone));
el("timezone").value = localZone;

function status(text: string, error = false) {
  el("feedback").textContent = text;
  el("feedback").classList.toggle("error", error);
}

function updateCode() {
  el("copy").textContent = "Copy code";
  el("copy-status").textContent = "";
  el("validation").textContent = "";
  const place = {} as Record<keyof Place, string>;
  for (const key of fields) {
    el(key).removeAttribute("aria-invalid");
    place[key] = el(key).value;
  }

  try {
    code.value = locationCode(place, el("precision").value);
    // Use the coordinates in the finished code for the map marker.
    const [, lat, lon] = code.value.split("|");
    marker.setAttribute("transform", `translate(${180 + Number(lon)} ${90 - Number(lat)})`);
  } catch (cause) {
    const error = cause as FieldError;
    code.value = "";
    if (!error.field) {
      el("validation").textContent = "Unable to generate a code in this browser.";
    } else if (el(error.field).value) {
      el(error.field).setAttribute("aria-invalid", "true");
      el("validation").textContent = error.message;
    }
  }
  marker.setAttribute("visibility", code.value ? "visible" : "hidden");
  el("copy").disabled = el("send").disabled = !code.value;
  el("send").textContent = code.value ? `Send ${place.name.trim()} to InkPanel` : "Send to InkPanel";
}

function fill(place: Place, message: string) {
  const decimal = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 17, useGrouping: false });
  el("latitude").value = decimal.format(place.latitude);
  el("longitude").value = decimal.format(place.longitude);
  el("timezone").value = place.timezone;
  el("name").value = displayName(place.name);
  if (!el("name").value) message = "Enter a display name in ASCII, for example Beijing.";
  else if (!place.timezone) message = "Choose the time zone for this location.";
  if (!el("name").value || !place.timezone) el("details").open = true;
  status(message);
  updateCode();
}

const lookup = placeLookup(el, status, fill);
el("search").onsubmit = lookup.search;

el("details").oninput = event => {
  const { id } = event.target as HTMLElement;
  if (id === "precision") return;
  if (id === "latitude" || id === "longitude") el("query").value = "";
  lookup.reset();
  updateCode();
};
el("precision").onchange = updateCode;
code.onclick = () => code.select();

// "Find a city" on the settings page of an InkPanel opens this page with its address.
const device = deviceAddress(location.hash);
const answers: Record<Answer, string> = {
  ok: "Done. Go back to the InkPanel page and save.",
  busy: "InkPanel has unsaved changes in another panel. Choose Weather there, then try again.",
  wait: "InkPanel is busy. Try again in a moment.",
  closed: "The InkPanel page has closed. Copy the code, open setup again and paste the code in Weather.",
  silent: "No answer from InkPanel. Check the city on its page. If it is not there, try again or copy the code.",
};
if (device) {
  document.body.classList.add("linked");
  el("send").hidden = false;
  el("send").onclick = async () => {
    el("send").disabled = true;
    const result = await sendPlace(device, code.value);
    el("send").disabled = !code.value;
    el("send-status").textContent = answers[result];
    if (result === "ok") window.close();
  };
}
el("copy").onclick = async () => {
  const value = code.value;
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    if (code.value === value) el("copy").textContent = "Copied";
  } catch {
    if (code.value !== value) return;
    // Over http the browser has no clipboard for a page, only the older command.
    document.body.classList.add("show-code");
    code.focus();
    code.select();
    if (!document.execCommand("copy")) {
      el("copy-status").textContent = "Copy the selected code.";
      return;
    }
    document.body.classList.remove("show-code");
    el("copy").textContent = "Copied";
    el("copy").focus();
  }
};
updateCode();
