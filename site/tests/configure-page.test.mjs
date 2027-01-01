import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { open, sideways } from "./browser.mjs";
import { portWith, pretendPort } from "./pretend-port.mjs";

const landscape = fileURLToPath(new URL("../../shared/alpine.png", import.meta.url));

// The picture on the screen, once it uses all four shades and differs from the one before.
const picture = previous => {
  const canvas = document.querySelector("#panel-frame");
  const data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
  if (!data.includes(170) || !data.includes(237)) return false;
  const image = canvas.toDataURL();
  return image !== previous && image;
};
const same = image => document.querySelector("#panel-frame").toDataURL() === image;

for (const [name, viewport] of [["desktop", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }]]) {
  test(`${name}: every panel can be tried without a board`, async () => {
    const { page, problems } = await open("configurator.html", { viewport });
    const alpine = await page.waitForFunction(picture);
    await page.click("text=Dark");
    const inverted = await page.waitForFunction(picture, alpine);
    await page.setInputFiles("#cfg-imageFile", landscape);
    await page.waitForSelector("#cfg-imageTools");
    await page.click("#cfg-imageLook summary");
    await page.selectOption("#cfg-imagePreset", "pixel");
    assert.equal(await page.inputValue("#cfg-imageMode"), "nearest");
    await page.waitForFunction(same, inverted);
    await page.click("text=Light");
    await page.waitForFunction(same, alpine);
    assert.equal(await sideways(page), false);
    await page.click("#cfg-imageDiscard");
    await page.click("#cfg-imageBuiltin");

    await page.click('[data-panel="weather"]');
    const weather = await page.waitForFunction(picture, alpine);
    await page.click("text=\u00b0F");
    const imperial = await page.waitForFunction(picture, weather);
    assert.equal(await sideways(page), false);

    await page.click('[data-panel="calendar"]');
    assert.equal(await page.isVisible("#cfg-dateStyle"), false);
    const sunday = await page.waitForFunction(picture, imperial);
    await page.check("#cfg-mondayStart");
    await page.waitForFunction(picture, sunday);
    assert.equal(await sideways(page), false);
    assert.deepEqual(problems, []);
    await page.close();
  });
}

test("a failed Live request repaints the sample with only one button selected", async () => {
  const { page, problems } = await open("configurator.html", { viewport: { width: 1280, height: 814 }, hasTouch: true });
  await page.route("https://api.open-meteo.com/**", route => route.fulfill({
    headers: { "Access-Control-Allow-Origin": "*" }, json: {},
  }));
  const alpine = await page.waitForFunction(picture);
  await page.tap('[data-panel="weather"]');
  const sample = await page.waitForFunction(picture, alpine);
  // A previous selection does not guarantee its pixels are still on the canvas.
  await page.locator("#panel-frame").evaluate(c => c.getContext("2d").clearRect(0, 0, c.width, c.height));
  await page.tap("#preview-live");
  await page.locator("#preview-note").filter({ hasText: "Showing sample data" }).waitFor();
  assert.equal(await page.evaluate(same, sample), true);
  assert.equal(await page.getAttribute("#preview-sample", "aria-pressed"), "true");
  assert.equal(await page.getAttribute("#preview-live", "aria-pressed"), "false");
  const colors = await page.locator("#forecast-source button").evaluateAll(buttons =>
    buttons.map(button => getComputedStyle(button).backgroundColor));
  assert.notEqual(colors[0], colors[1]);
  assert.equal(await page.isVisible("#weather-credit"), false);

  await page.tap("#cfg-place-options summary");
  await page.fill("#cfg-latitude", "");
  await page.tap("#preview-live");
  await page.locator("#preview-note").filter({ hasText: "Check the location" }).waitFor();
  assert.equal(await page.evaluate(same, sample), true);
  assert.equal(await page.inputValue("#cfg-latitude"), "");
  await page.fill("#cfg-latitude", "40.7128");
  await page.locator("#preview-note").waitFor({ state: "hidden" });
  assert.deepEqual(problems, []);
  await page.close();
});

test("the picture follows the mouse on the screen of the device", async () => {
  const { page, problems } = await open("configurator.html", { viewport: { width: 1440, height: 900 } });
  await page.waitForFunction(picture);
  await page.setInputFiles("#cfg-imageFile", landscape);
  await page.waitForSelector("#cfg-imageTools");
  await page.locator("#cfg-imageZoom").fill("200");
  const before = await page.waitForFunction(picture);
  const box = await page.locator("#panel-frame").boundingBox();
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 60, y + 20, { steps: 4 });
  await page.mouse.up();
  await page.waitForFunction(picture, before);
  assert.deepEqual(problems, []);
  await page.close();
});

test("the calendar and daily schedule offer every time zone of the browser, and InkPanel knows them all", async () => {
  const { page, problems } = await open("configurator.html", { viewport: { width: 390, height: 844 } });
  await page.click('[data-panel="calendar"]');
  const table = await readFile(new URL("../../firmware/components/calendar/generated/zones.inc", import.meta.url), "utf8");
  const known = new Set(Array.from(table.matchAll(/\{"([^"]+)",/g), match => match[1]));
  const offered = await page.$$eval("#cfg-calendarZone option", options => options.map(option => option.value));
  assert.ok(offered.length > 400, `${offered.length} zones`);
  assert.deepEqual(offered.filter(id => !known.has(id)), []);
  await page.selectOption("#cfg-calendarZone", "Europe/Berlin");
  assert.equal(await page.$eval("#cfg-calendarZone", select => select.selectedOptions[0].text), "Berlin");
  assert.equal(await page.$$eval("#cfg-scheduleZone option", options => options.length), offered.length);
  assert.equal(await sideways(page), false);
  assert.deepEqual(problems, []);
  await page.close();
});

test("the export window forgets its choices and gives the focus back", async () => {
  const { page, problems } = await open("configurator.html");
  await page.waitForFunction(picture);
  await page.getByText("Import, export or reset").click();
  await page.click("#cfg-export");
  await page.waitForSelector("#cfg-includeLocation:focus");
  await page.check("#cfg-includeLocation");
  await page.keyboard.press("Escape");
  await page.waitForSelector("#cfg-export:focus");
  await page.click("#cfg-export");
  assert.equal(await page.isChecked("#cfg-includeLocation"), false);
  await page.click("#cfg-exportClose");
  await page.waitForSelector("#cfg-export:focus");
  assert.deepEqual(problems, []);
  await page.close();
});

test("a connected board can be changed, and the link to Firmware is off until it is released", async () => {
  const { page, problems } = await open("configurator.html", { viewport: { width: 1440, height: 900 } }, pretendPort);
  const firmware = page.locator("nav a", { hasText: "Firmware" });
  const address = await firmware.getAttribute("href");
  await page.click("#device-connect:enabled");
  await page.waitForSelector("#device-connection.linked");
  assert.equal(await firmware.getAttribute("href"), null);
  assert.equal(await firmware.getAttribute("aria-disabled"), "true");
  assert.equal(await page.locator("nav a", { hasText: "Assembly" }).getAttribute("target"), "_blank");

  assert.equal(await page.isDisabled("#cfg-save"), true);
  await page.click("text=\u00b0F");
  await page.click("#cfg-save");
  await page.waitForFunction(() => /Display updated/.test(document.querySelector("#cfg-message").textContent));
  assert.deepEqual(await page.evaluate(() => window.saved), { fahrenheit: true });

  await page.click("#status-tab");
  await page.waitForFunction(() => /192\.0\.2\.5/.test(document.querySelector("#device-network").textContent));
  await page.click("#device-disconnect");
  await page.waitForSelector("#device-connect:enabled");
  assert.equal(await firmware.getAttribute("href"), address);
  assert.equal(await page.locator("nav a", { hasText: "Assembly" }).getAttribute("target"), "");
  assert.deepEqual(problems, []);
  await page.close();
});

test("a city from the search also sets the time zone of the calendar and the schedule", async () => {
  const { page, problems } = await open("configurator.html", { viewport: { width: 390, height: 844 } }, pretendPort);
  await page.context().route("https://geocoding-api.open-meteo.com/**", route => route.fulfill({
    headers: { "Access-Control-Allow-Origin": "*" },
    json: { results: [{ name: "Cloudfen", country: "Eastmere", latitude: 23.45678, longitude: 112.34567, timezone: "Asia/Shanghai" }] },
  }));
  await page.click("#device-connect:enabled");
  await page.waitForSelector("#device-connection.linked");
  await page.fill("#cfg-query", "Cloudfen");
  await page.click("#cfg-find");
  await page.click("#cfg-places button");
  assert.equal(await page.textContent("#cfg-feedback"), "Asia/Shanghai. Calendar and Schedule use it too.");
  assert.equal(await sideways(page), false);
  await page.click('[data-panel="calendar"]');
  assert.equal(await page.inputValue("#cfg-calendarZone"), "Asia/Shanghai");
  await page.click("#cfg-save");
  await page.waitForFunction(() => window.saved);
  const { calendarZone, schedule } = await page.evaluate(() => window.saved);
  assert.deepEqual([calendarZone, schedule.zone, schedule.mode], ["Asia/Shanghai", "Asia/Shanghai", "manual"]);
  assert.deepEqual(problems, []);
  await page.close();
});

// Reloads the page and says whether the browser asked first. "stay" answers that question with Cancel.
async function reload(page, stay = false) {
  let asked = false;
  const reply = dialog => {
    asked = dialog.type() === "beforeunload";
    return stay ? dialog.dismiss() : dialog.accept();
  };
  page.on("dialog", reply);
  await page.evaluate(() => { window.old = true; });
  const done = stay ? page.waitForEvent("dialog", { timeout: 10000 }) :
    page.waitForFunction(() => !window.old && document.querySelector("#loading")?.hidden, null, { timeout: 10000 });
  await page.evaluate(() => { setTimeout(() => location.reload()); });
  await done;
  page.off("dialog", reply);
  return asked;
}

test("leaving asks first when edits would be lost, and staying keeps them and the connection", async () => {
  const { page, problems } = await open("configurator.html", { viewport: { width: 1440, height: 900 } }, pretendPort);
  const connect = async () => {
    await page.click("#device-connect:enabled");
    await page.waitForSelector("#device-connection.linked");
  };
  // Looking around is not an edit.
  await page.click('[data-panel="calendar"]');
  assert.equal(await reload(page), false);
  await connect();
  await page.click('[data-panel="image"]');
  await page.locator("#cfg-imageSlots button").nth(1).click();
  assert.equal(await reload(page), false);

  await connect();
  await page.click("text=Dark");
  assert.equal(await reload(page, true), true);
  assert.ok(await page.isVisible("#device-connection.linked"));
  await page.click("#cfg-save:enabled");
  await page.waitForFunction(() => /^Saved/.test(document.querySelector("#cfg-message").textContent));
  assert.equal((await page.evaluate(() => window.saved)).dark, true);
  assert.equal(await reload(page), false);

  // A Wi-Fi password and a picture count too, also without a board.
  await connect();
  await page.click("#cfg-wifi summary");
  await page.fill("#cfg-password", "new password");
  assert.equal(await reload(page), true);
  await page.setInputFiles("#cfg-imageFile", landscape);
  await page.waitForSelector("#cfg-imageTools:visible");
  await page.click("#cfg-imageLook summary");
  assert.equal(await reload(page, true), true);
  assert.ok(await page.isVisible("#cfg-imageTools"));
  await page.click("#cfg-imageDiscard");
  assert.equal(await reload(page), false);
  assert.deepEqual(problems, []);
  await page.close();
});

test("Status can clear a faint previous picture, also on a narrow page", async () => {
  const { page, problems } = await open("configurator.html", { viewport: { width: 320, height: 640 } }, pretendPort);
  await page.click("#device-connect:enabled");
  await page.waitForSelector("#device-connection.linked");
  await page.click("#status-tab");
  await page.click("#refresh-screen:enabled");
  await page.waitForSelector("#device-notice.success:visible");
  assert.equal(await page.evaluate(() => window.refreshed), 1);
  assert.equal(await sideways(page), false);
  assert.deepEqual(problems, []);
  await page.close();
});

test("the saved picture of a slot appears when the slot is chosen", async () => {
  const { page, problems } = await open("configurator.html", { viewport: { width: 1440, height: 900 } }, pretendPort);
  await page.click("#device-connect:enabled");
  await page.waitForSelector("#device-connection.linked");
  await page.click('[data-panel="image"]');
  const landscape = await page.waitForFunction(picture);
  const slots = page.locator("#cfg-imageSlots button");
  await slots.nth(0).click();
  const first = await page.waitForFunction(picture, landscape);
  await slots.nth(1).click();
  const second = await page.waitForFunction(picture, first);
  await slots.nth(2).click();
  await page.waitForFunction(picture => document.querySelector("#panel-frame").toDataURL() !== picture, second);
  await slots.nth(0).click();
  await page.waitForFunction(same, first);
  assert.equal(await page.isVisible("#cfg-imageRead"), false);
  assert.equal(await page.textContent("#preview-note"), "");
  assert.deepEqual(problems, []);
  await page.close();
});

test("deleting a saved picture stays on Image without changing the device panel", async () => {
  const { page, problems } = await open("configurator.html", {}, pretendPort);
  const landscape = await page.waitForFunction(picture);
  await page.click("#device-connect:enabled");
  await page.waitForSelector("#device-connection.linked");
  const panel = () => page.getAttribute('#panels [aria-pressed="true"]', "data-panel");
  assert.equal(await panel(), "weather");
  await page.click('[data-panel="image"]');
  await page.waitForFunction(same, landscape);
  const slots = page.locator("#cfg-imageSlots button");
  await slots.first().click();
  await page.waitForFunction(picture, landscape);
  page.once("dialog", dialog => dialog.accept());
  await page.click("#cfg-imageDelete");
  await page.getByText("Saved image deleted.").waitFor();
  assert.equal(await panel(), "image");
  assert.match(await slots.first().textContent(), /Empty/);
  assert.equal(await page.getAttribute("#cfg-imageBuiltin", "aria-pressed"), "true");
  await page.waitForFunction(same, landscape);
  assert.equal(await page.evaluate(() => window.saved), undefined);

  page.once("dialog", dialog => dialog.accept());
  await page.click("#cfg-reload");
  await page.getByText("Device settings loaded.").waitFor();
  assert.equal(await panel(), "weather");
  assert.deepEqual(problems, []);
  await page.close();
});

const drawing = fileURLToPath(new URL("../src/assets/home/screens/calendar.png", import.meta.url));
const keepEdits = async page => {
  await page.click("#device-connect:enabled");
  await page.waitForSelector("#device-connection.linked");
  await page.click("#draft-keep");
};

test("a picture chosen before connecting is saved in its slot, even with an imported rotation", async () => {
  const { page, problems } = await open("configurator.html", { viewport: { width: 1440, height: 900 } }, portWith(["empty", "empty", "empty", "empty"]));
  page.on("dialog", dialog => dialog.accept());
  const schedule = { mode: "rotation", zone: "America/New_York", entries: [], rotation: ["weather", "image2"], interval: 30, quietStart: "", quietEnd: "" };
  await page.setInputFiles("#cfg-importFile", { name: "draft.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ format: "inkpanel", version: 1, preferences: { panel: "weather", schedule } })) });
  await page.waitForFunction(() => /Draft updated/.test(document.querySelector("#cfg-message").textContent));
  await page.click('[data-panel="image"]');
  await page.locator("#cfg-imageSlots button").nth(1).click();
  await page.setInputFiles("#cfg-imageFile", drawing);
  await page.waitForSelector("#cfg-imageTools:visible");
  const before = await page.waitForFunction(picture);
  // Cancelling the connection loses nothing.
  await page.click("#device-connect:enabled");
  await page.waitForSelector("#device-connection.linked");
  await page.click("#draft-cancel");
  await page.waitForSelector("#device-connection:not(.linked)");
  assert.ok(await page.isVisible("#cfg-imageTools"));
  await keepEdits(page);
  assert.equal(await page.getAttribute('[data-panel="image"]', "aria-pressed"), "true");
  assert.ok(await page.isVisible("#cfg-imageTools"));
  await page.waitForFunction(same, before);
  // A failed upload can be tried again with the same picture.
  await page.evaluate(() => { window.failSave = true; });
  await page.click("#cfg-save:enabled");
  await page.waitForFunction(() => document.querySelector("#cfg-message").classList.contains("warning"));
  assert.equal(await page.evaluate(() => window.uploaded), undefined);
  assert.ok(await page.isVisible("#cfg-imageTools"));
  await page.click("#cfg-save:enabled");
  await page.waitForFunction(() => /^Saved/.test(document.querySelector("#cfg-message").textContent));
  const { slot, patch, data } = await page.evaluate(() => window.uploaded);
  assert.equal(slot, 2);
  assert.equal(data.length, 60000);
  assert.deepEqual(patch.schedule, schedule);
  assert.equal(await page.locator("#cfg-imageSlots button").nth(1).locator("small").textContent(), "Saved");
  assert.deepEqual(problems, []);
  await page.close();
});

test("after connecting, a picture moves to an empty slot unless someone chose its slot", async () => {
  for (const chosen of [false, true]) {
    const { page, problems } = await open("configurator.html", { viewport: { width: 1440, height: 900 } }, pretendPort);
    page.on("dialog", dialog => dialog.accept());
    if (chosen) await page.locator("#cfg-imageSlots button").nth(0).click();
    await page.setInputFiles("#cfg-imageFile", drawing);
    await page.waitForSelector("#cfg-imageTools:visible");
    await keepEdits(page);
    const slots = page.locator("#cfg-imageSlots button");
    assert.equal(await slots.nth(chosen ? 0 : 2).getAttribute("aria-pressed"), "true");
    assert.equal(await page.textContent("#cfg-save"), chosen ? "Replace image in slot 1" : "Save & apply");
    assert.deepEqual(problems, []);
    await page.close();
  }
});

/** Lets a test decide when a file is decoded and when a port is chosen. */
const slowly = `(() => {
  const hold = (owner, name, when) => {
    const real = owner[name].bind(owner);
    owner[name] = async (...args) => {
      if (when(args)) await new Promise(go => { window["go_" + name] = go; });
      return real(...args);
    };
  };
  hold(window, "createImageBitmap", ([file]) => file instanceof File);
  hold(navigator.serial, "requestPort", () => window.holdPort);
})()`;
const choosePicture = async (page, file = drawing) => {
  await page.setInputFiles("#cfg-imageFile", file);
  await page.waitForFunction(() => window.go_createImageBitmap);
};
const startConnecting = async page => {
  await page.evaluate(() => { window.holdPort = true; });
  await page.click("#device-connect:enabled");
  await page.waitForFunction(() => window.go_requestPort);
};

test("a picture that finishes loading while connecting is kept and goes to an empty slot", async () => {
  const { page, problems } = await open("configurator.html", { viewport: { width: 1440, height: 900 } }, pretendPort + ";" + slowly);
  await choosePicture(page);
  await startConnecting(page);
  await page.evaluate(() => window.go_createImageBitmap());
  await page.waitForSelector("#cfg-imageTools:visible");
  const before = await page.waitForFunction(picture);
  // Giving up on the connection keeps the picture.
  await page.evaluate(() => window.go_requestPort());
  await page.waitForSelector("#device-connection.linked");
  await page.click("#draft-cancel");
  await page.waitForSelector("#device-connection:not(.linked)");
  await page.waitForFunction(same, before);
  await page.evaluate(() => { window.holdPort = false; });
  await keepEdits(page);
  assert.equal(await page.locator("#cfg-imageSlots button").nth(2).getAttribute("aria-pressed"), "true");
  assert.equal(await page.textContent("#cfg-save"), "Save & apply");
  await page.waitForFunction(same, before);
  assert.deepEqual(problems, []);
  await page.close();
});

test("a new picture for the slot on the screen survives a reconnection, and a bad file does not get stuck", async () => {
  const shown = pretendPort.replace('"panel":"weather"', '"panel":"image"').replace('"imageSource":"builtin"', '"imageSource":"custom"');
  assert.notEqual(shown, pretendPort);
  const { page, problems } = await open("configurator.html", { viewport: { width: 1440, height: 900 } }, shown + ";" + slowly);
  page.on("dialog", dialog => dialog.accept());
  const connect = async () => {
    await page.evaluate(() => window.go_requestPort());
    await page.waitForSelector("#device-connection.linked");
  };
  await startConnecting(page);
  await connect();
  await page.click("#device-disconnect");
  await page.waitForSelector("#device-connect:enabled");

  await choosePicture(page, { name: "broken.png", mimeType: "image/png", buffer: Buffer.from("not a picture") });
  await startConnecting(page);
  await page.evaluate(() => window.go_createImageBitmap());
  await page.waitForFunction(() => /Cannot read this file/.test(document.querySelector("#cfg-message").textContent));
  assert.notEqual(await page.textContent("#preview-note"), "Reading file...");
  await connect();
  assert.equal(await page.isVisible("#draft-keep"), false);
  await page.click("#device-disconnect");
  await page.waitForSelector("#device-connect:enabled");

  await choosePicture(page);
  await startConnecting(page);
  await page.evaluate(() => window.go_createImageBitmap());
  await page.waitForSelector("#cfg-imageTools:visible");
  await connect();
  await page.click("#draft-keep");
  assert.ok(await page.isVisible("#cfg-imageTools"));
  assert.equal(await page.textContent("#cfg-save"), "Replace image in slot 1");
  assert.deepEqual(problems, []);
  await page.close();
});

test("an unfinished location stops saving from another panel and says where to look", async () => {
  const { page, problems } = await open("configurator.html", { viewport: { width: 1440, height: 900 } }, pretendPort);
  await page.click("#device-connect:enabled");
  await page.waitForSelector("#device-connection.linked");
  await page.click("#cfg-place-options summary");
  await page.fill("#cfg-code", "INKLOC1|37.12|-77.77|America/New_York|Paperhaven");
  await page.click('[data-panel="calendar"]');
  await page.click("#cfg-save");
  assert.match(await page.textContent("#cfg-message"), /Choose Weather and finish the location/);
  assert.ok(await page.isVisible("#cfg-message"));
  assert.equal(await page.evaluate(() => window.saved), undefined);
  assert.deepEqual(problems, []);
  await page.close();
});

test("a browser without Web Serial can edit and export settings and warns before losing edits", async () => {
  const { page, problems } = await open("configurator.html", {}, () => { delete Navigator.prototype.serial; });
  await page.waitForFunction(picture);
  assert.equal(await page.isVisible("#device-connect"), false);
  assert.match(await page.textContent("#phone-help"), /browser that supports serial ports, such as Chrome/);
  assert.equal(await page.isEnabled("#cfg-export"), true);
  await page.click("text=Dark");
  assert.equal(await reload(page), true);
  assert.deepEqual(problems, []);
  await page.close();
});

const findFogbay = page => page.route("https://geocoding-api.open-meteo.com/**", route => route.fulfill({
  headers: { "Access-Control-Allow-Origin": "*" },
  json: { results: [{ name: "F\u00f3gbay", country: "Cloudreach", latitude: 34.5678, longitude: 138.12345, timezone: "Asia/Tokyo" }] },
}));

// The site also targets browsers that predate AbortSignal.any.
const withoutSignalAny = () => { delete AbortSignal.any; };

test("the search box shows the city of the forecast and finds another without AbortSignal.any", async () => {
  const { page, problems } = await open("configurator.html", { viewport: { width: 1440, height: 900 } }, withoutSignalAny);
  await findFogbay(page);
  await page.click('[data-panel="weather"]');
  const before = await page.waitForFunction(picture);
  const search = page.locator("#cfg-query");
  assert.equal(await search.getAttribute("placeholder"), "New York");
  await search.focus();
  assert.equal(await search.getAttribute("placeholder"), "City or postal code");
  await search.fill("Fogbay");
  await search.press("Enter");
  await page.click("#cfg-places button");
  assert.equal(await search.inputValue(), "");
  assert.equal(await search.getAttribute("placeholder"), "Fogbay");
  await page.waitForFunction(picture, before);
  assert.deepEqual(problems, []);
  await page.close();
});

test("a Chinese search ends in a code with the English name without AbortSignal.any", async () => {
  const { page, problems } = await open("location.html", { viewport: { width: 390, height: 844 } }, withoutSignalAny);
  const fogbay = { id: 42, country: "\u4e91\u56fd", latitude: 34.5678, longitude: 138.12345, timezone: "Asia/Tokyo" };
  await page.route("https://geocoding-api.open-meteo.com/**", route => route.fulfill({
    headers: { "Access-Control-Allow-Origin": "*" },
    json: route.request().url().includes("/get?") ? { ...fogbay, name: "Fogbay" } : { results: [{ ...fogbay, name: "\u96fe\u6e7e" }] },
  }));
  await page.fill("#query", "\u96fe\u6e7e");
  await page.click("#find");
  assert.match(await page.textContent("#places button"), /\u96fe\u6e7e/);
  await page.click("#places button");
  await page.waitForFunction(() => document.querySelector("#code").value);
  assert.equal(await page.inputValue("#code"), "INKLOC1|34.57|138.12|Asia/Tokyo|Fogbay");
  assert.equal(await page.inputValue("#query"), "\u96fe\u6e7e, \u4e91\u56fd");
  assert.deepEqual(problems, []);
  await page.close();
});

test("a city search ends in a code to copy", async () => {
  const { page, problems } = await open("location.html", { viewport: { width: 390, height: 844 } });
  await findFogbay(page);
  assert.equal(await page.isDisabled("#copy"), true);
  await page.fill("#query", "Fogbay");
  await page.click("#find");
  await page.click("#places button");
  assert.equal(await page.inputValue("#code"), "INKLOC1|34.57|138.12|Asia/Tokyo|Fogbay");
  assert.equal(await page.getAttribute("#marker", "visibility"), "visible");
  assert.equal(await page.isEnabled("#copy"), true);
  await page.evaluate(() => { Object.defineProperty(navigator, "clipboard", { value: undefined }); });
  await page.click("#copy");
  await page.getByText("Copy the selected code.").waitFor();
  assert.equal(await page.locator("#code:focus").evaluate(code =>
    code.selectionStart === 0 && code.selectionEnd === code.value.length), true);
  assert.equal(await sideways(page), false);
  // Waiting for a position can be cancelled.
  await page.evaluate(() => Object.defineProperty(navigator, "geolocation", { value: { getCurrentPosition() {} } }));
  await page.click("#locate");
  await page.click("#clear-results");
  assert.equal(await page.isEnabled("#locate"), true);
  assert.deepEqual(problems, []);
  await page.close();
});

test("the site carries the licenses it needs", async () => {
  const { page } = await open("location.html");
  const text = await (await page.request.get(await page.locator("text=Licenses").evaluate(a => a.href))).text();
  for (const credit of ["saudadez21", "GeoNames", "Open-Meteo", "Seeed Studio", "Adafruit Industries", "Kazuhiko Arase",
    "Zig contributors", "Dave Gamble", "Newsreader", "DM Sans", "Source Serif", "Source Sans", "three.js", "meshoptimizer", "Espressif", "Apache License",
    "Vitaly Puzrin", "Mark Adler", "Paul Miller", "VoidZero Inc. and Vite contributors"]) assert.ok(text.includes(credit), credit);
  const renderer = await readFile(new URL("../render/NOTICE.txt", import.meta.url), "utf8");
  assert.ok(text.replaceAll("\r\n", "\n").includes(renderer.trim().replaceAll("\r\n", "\n")), "renderer notice");
  await page.close();
});
