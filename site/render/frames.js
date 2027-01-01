// Offline PNG generation uses the same exports and frame copies as the browser.
import { readFile } from "node:fs/promises";
import { renderCalendar, renderWeather } from "../src/panel/render.ts";

globalThis.fetch = async () => new Response(await readFile(process.argv[2]));
for (const panel of process.argv.slice(3)) {
  if (panel === "weather") process.stdout.write(await renderWeather());
  else if (panel === "calendar") process.stdout.write(await renderCalendar());
  else throw new RangeError("Unknown preview panel.");
}
