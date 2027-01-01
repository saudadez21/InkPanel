// Opens the settings page of the device in a browser, with a pretend InkPanel behind it.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { asNew, phoneAddress, pretend, setupPage } from "../tools/setup.mjs";
import { open, sideways, site } from "./browser.mjs";

test("phone previews use a private address on the selected computer", () => {
  const ipv4 = address => ({ family: "IPv4", address, internal: false });
  const interfaces = { wifi: [ipv4("192.168.50.2")], wired: [ipv4("172.31.0.1")] };
  assert.equal(phoneAddress(undefined, interfaces), "192.168.50.2");
  assert.equal(phoneAddress("172.31.0.1", interfaces), "172.31.0.1");
  assert.throws(() => phoneAddress("10.0.0.1", interfaces), /assigned/);
  assert.throws(() => phoneAddress(undefined, { wired: [ipv4("172.32.0.1")] }), /private network/);
});

let lan, hotspot;
// Both start with the first test that needs them, when the address of the site is known.
async function devices() {
  lan ??= await pretend({ website: site() });
  hotspot ??= await pretend({ website: site(), lan: false, settings: { ssid: "" } });
}
after(() => { lan?.close(); hotspot?.close(); });

const drawn = page => page.waitForFunction(() =>
  document.querySelector("#screen").getContext("2d").getImageData(0, 0, 400, 300).data.some((v, i) => i % 4 === 3 && v > 0));
const answerSearch = context => context.route("https://geocoding-api.open-meteo.com/**", route => route.fulfill({
  headers: { "Access-Control-Allow-Origin": "*" },
  json: { results: [{ name: "Fogbay", country: "Cloudreach", latitude: 34.5678, longitude: 138.12345, timezone: "Asia/Tokyo" }] },
}));

test("the page is plain ASCII, loads nothing else and stays small", async () => {
  const html = await setupPage();
  assert.match(html, /^[\x00-\x7f]*$/);
  assert.doesNotMatch(html, /INKPANEL_IMAGE_TOOLS|<(script|img|link)[^>]+(src|href)=|url\((?!#)|@import/);
  assert.ok(html.length < 64 * 1024, `${html.length} bytes`);
});

for (const [name, width, height] of [["computer", 1440, 900], ["phone", 390, 844], ["small phone", 320, 568]]) {
  test(`${name}: every panel shows on the screen, and a change can be saved`, async () => {
    await devices();
    const { page, problems } = await open(lan.address, { viewport: { width, height } });
    for (const panel of ["Weather", "Calendar", "Image"]) {
      await page.getByRole("button", { name: panel, exact: true }).click();
      await drawn(page);
      assert.equal(await sideways(page), false, `${panel} scrolls sideways`);
    }
    await page.getByRole("button", { name: "Dark" }).click();
    await page.getByRole("button", { name: "Save & apply" }).click();
    await page.getByText("Saved", { exact: true }).last().waitFor();
    assert.deepEqual(lan.saves.at(-1), { panel: "image", dark: true, rotate180: false, imageSource: "builtin" });
    await page.getByRole("button", { name: "Light" }).click();
    await page.getByRole("button", { name: "Save & apply" }).click();
    await page.waitForFunction(() => document.querySelector("#saved").textContent === "Saved");
    assert.deepEqual(problems, []);
    await page.close();
  });
}

test("Refresh looks for networks again and keeps what was typed", async () => {
  const alone = await pretend({ ...asNew, nearby: [] });
  const { page, problems } = await open(alone.address, { viewport: { width: 390, height: 844 } });
  const names = () => page.locator("#nearby option").allTextContents(), refresh = page.getByRole("button", { name: "Refresh" });
  await page.getByRole("button", { name: "Calendar", exact: true }).click();
  await page.locator("#nearby option", { hasText: "No networks found" }).waitFor({ state: "attached" });
  assert.equal(await page.locator("#ssid").isVisible(), false);
  await page.locator("#nearby").selectOption({ label: "Other network..." });
  await page.fill("#ssid", "Garage");
  await page.fill("#password", "test-only-value");
  alone.nearby = ["Home", "Garage"];
  await refresh.click();
  assert.ok(await page.getByRole("button", { name: "Looking..." }).isDisabled());
  await refresh.waitFor();
  assert.deepEqual(await names(), ["Choose a network", "Home", "Garage", "Other network..."]);
  assert.ok(await page.locator("#ssid").isVisible());
  assert.equal(await page.inputValue("#ssid"), "Garage");
  assert.equal(await page.inputValue("#password"), "test-only-value");
  // A choice stays in the list when the next scan misses it.
  await page.locator("#nearby").selectOption("Home");
  assert.equal(await page.locator("#ssid").isVisible(), false);
  alone.nearby = ["Garage"];
  await refresh.click();
  await refresh.waitFor();
  assert.deepEqual(await names(), ["Choose a network", "Home", "Garage", "Other network..."]);
  assert.equal(await page.inputValue("#nearby"), "Home");
  // A failed scan keeps the names from before.
  alone.nearby = null;
  await refresh.click();
  await page.getByRole("button", { name: "Try again" }).waitFor();
  assert.deepEqual(await names(), ["Choose a network", "Home", "Garage", "Other network..."]);
  assert.deepEqual(problems, []);
  await page.close();
  alone.close();
});

test("a first setup asks for Wi-Fi before it saves", async () => {
  await devices();
  const { page, problems } = await open(hotspot.address, { viewport: { width: 390, height: 844 } });
  page.on("dialog", dialog => dialog.accept());
  await page.locator("#nearby").waitFor();
  await page.click("#networkFold summary");
  await page.getByRole("button", { name: "Save & exit" }).click();
  assert.equal(hotspot.saves.length, 0);
  assert.ok(await page.locator("#nearby").isVisible(), "The networks are hidden");
  await page.locator("#nearby").selectOption({ label: "Other network..." });
  await page.getByRole("button", { name: "Save & exit" }).click();
  assert.equal(hotspot.saves.length, 0);
  await page.getByLabel("Network name").fill("Home");
  await page.fill("#password", "test-only-value");
  assert.match(await page.locator("#idle").innerText(), /^Closes in [45]:/);
  await page.getByRole("button", { name: "Save & exit" }).click();
  await page.getByRole("heading", { name: "Settings saved" }).waitFor();
  assert.equal(await page.locator("#idle").isVisible(), false, "The countdown stays after the hotspot closed");
  assert.equal(hotspot.saves[0].ssid, "Home");
  assert.deepEqual(problems, []);
  await page.close();
});

test("a device as new shows the landscape, then takes Weather and a network", async () => {
  const fresh = await pretend({ website: site(), ...asNew });
  const { page, problems } = await open(fresh.address, { viewport: { width: 390, height: 844 } });
  page.on("dialog", dialog => dialog.accept());
  await drawn(page);
  assert.equal(await page.getByRole("button", { name: "Image", exact: true }).getAttribute("aria-pressed"), "true");
  for (const slot of [1, 2, 3, 4]) assert.equal(await page.textContent("#slot" + slot), "Empty");
  assert.equal(await page.locator("#nearby").isVisible(), false);
  await page.getByRole("button", { name: "Weather", exact: true }).click();
  assert.ok(await page.locator("#nearby").isVisible(), "Weather does not open the network");
  assert.equal(await page.locator("[data-for=fahrenheit][value='0']").getAttribute("aria-pressed"), "true");
  await page.getByRole("button", { name: "Save & exit" }).click();
  assert.equal(fresh.saves.length, 0);
  await page.getByLabel("Network (2.4 GHz)").selectOption("Caf\u00e9 2.4");
  assert.equal(await page.inputValue("#ssid"), "Caf\u00e9 2.4");
  await page.fill("#password", "test-only-value");
  await page.getByRole("button", { name: "Save & exit" }).click();
  await page.getByRole("heading", { name: "Settings saved" }).waitFor();
  assert.match(await page.textContent("#instructions"), /Check Wi-Fi settings/);
  assert.equal(fresh.saves[0].panel, "weather");
  assert.equal(fresh.saves[0].ssid, "Caf\u00e9 2.4");
  assert.ok(!JSON.stringify(fresh.saves).includes("test-only-value"));
  assert.deepEqual(problems, []);
  await page.close();
  fresh.close();
});

test("a city found on the website comes back, and other edits stay", async () => {
  await devices();
  const { page, problems } = await open(lan.address, { viewport: { width: 1440, height: 900 } });
  await answerSearch(page.context());
  await page.getByRole("button", { name: "Weather", exact: true }).click();
  await page.getByRole("button", { name: "12-hour" }).click();
  const [found] = await Promise.all([page.context().waitForEvent("page"), page.getByRole("link", { name: "Find a city" }).click()]);
  await found.getByPlaceholder("City or postal code").fill("Fogbay");
  await found.getByRole("button", { name: "Search" }).click();
  await found.locator("#places button").click();
  const closed = found.waitForEvent("close");
  await found.getByRole("button", { name: "Send Fogbay to InkPanel" }).click();
  await closed;
  await page.locator("#placeName", { hasText: "Fogbay" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "12-hour" }).getAttribute("aria-pressed"), "true");
  assert.notEqual(lan.saved.name, "Fogbay");
  await page.getByRole("button", { name: "Save & apply" }).click();
  await page.waitForFunction(() => document.querySelector("#saved").textContent === "Saved");
  assert.deepEqual([lan.saved.name, lan.saved.latitude, lan.saved.longitude, lan.saved.timezone, lan.saved.clock12],
    ["Fogbay", 34.57, 138.12, "Asia/Tokyo", true]);
  assert.deepEqual([lan.saved.calendarZone, lan.saved.schedule.zone], ["Asia/Tokyo", "Asia/Tokyo"]);
  await page.getByRole("button", { name: "Calendar", exact: true }).click();
  assert.equal(await page.inputValue("#calendarZone"), "Asia/Tokyo");
  assert.deepEqual(problems, []);
  await page.close();
});

test("a page that is open but does not answer leaves the code to try again or copy", async () => {
  await devices();
  const { page, problems } = await open(lan.address, { viewport: { width: 1440, height: 900 } },
    () => addEventListener("message", event => { if (window.deaf) event.stopImmediatePropagation(); }));
  await answerSearch(page.context());
  await page.getByRole("button", { name: "Weather", exact: true }).click();
  const [found] = await Promise.all([page.context().waitForEvent("page"), page.getByRole("link", { name: "Find a city" }).click()]);
  await found.getByPlaceholder("City or postal code").fill("Fogbay");
  await found.getByRole("button", { name: "Search" }).click();
  await found.locator("#places button").click();
  await page.evaluate(() => { window.deaf = true; });
  const address = found.url(), send = found.getByRole("button", { name: "Send Fogbay to InkPanel" });
  await send.click();
  await found.getByText("No answer from InkPanel").waitFor();
  assert.equal(found.url(), address);
  assert.ok(await found.locator("#copy").isEnabled());
  await page.evaluate(() => { window.deaf = false; });
  const closed = found.waitForEvent("close");
  await send.click();
  await closed;
  await page.locator("#placeName", { hasText: "Fogbay" }).waitFor();

  // With the first page gone, the device opens again with the code.
  const [again] = await Promise.all([page.context().waitForEvent("page"), page.getByRole("link", { name: "Find a city" }).click()]);
  await again.getByPlaceholder("City or postal code").fill("Fogbay");
  await again.getByRole("button", { name: "Search" }).click();
  await again.locator("#places button").click();
  // Closing the page for real would also end the test browser.
  await again.evaluate(() => { window.opener = { closed: true, postMessage() {} }; });
  await again.getByRole("button", { name: "Send Fogbay to InkPanel" }).click();
  await again.waitForURL(lan.address + "/**");
  await again.locator("#placeName", { hasText: "Fogbay" }).waitFor();
  assert.deepEqual(problems, []);
  await page.close();
});

test("the pretend device uses the date of its time zone, and a sample until it has a network", async () => {
  const fresh = await pretend({ ...asNew });
  const month = async (device, calendarZone) => {
    const config = await fetch(device.address + "/api/config");
    const { revision } = await config.json();
    const answer = await fetch(device.address + "/api/preview", { method: "POST", body: JSON.stringify({ panel: "calendar", calendarZone }),
      headers: { "x-inkpanel-setup": config.headers.get("x-inkpanel-setup"), "x-inkpanel-revision": String(revision) } });
    return [answer.headers.get("x-inkpanel-sample"), Buffer.from(await answer.arrayBuffer()).toString("hex")];
  };
  await devices();
  // These two zones are 26 hours apart, so their dates always differ.
  const [west, east] = [await month(lan, "Etc/GMT+12"), await month(lan, "Etc/GMT-14")];
  assert.equal(west[0], "0");
  assert.notEqual(west[1], east[1]);
  const [first, second] = [await month(fresh, "Etc/GMT+12"), await month(fresh, "Etc/GMT-14")];
  assert.equal(first[0], "1");
  assert.equal(first[1], second[1]);
  fresh.close();
});

test("the calendar can use any time zone of the phone, and keeps one the phone does not know", async () => {
  const device = await pretend({ website: site(), settings: { panel: "calendar", calendarZone: "Etc/GMT-14" } });
  const { page, problems } = await open(device.address, { viewport: { width: 390, height: 844 } });
  await drawn(page);
  assert.equal(await page.inputValue("#calendarZone"), "Etc/GMT-14");
  await page.selectOption("#calendarZone", { label: "London" });
  assert.equal(await sideways(page), false);
  await page.getByRole("button", { name: "Save & apply" }).click();
  await page.waitForFunction(() => document.querySelector("#saved").textContent === "Saved");
  assert.equal(device.saves.at(-1).calendarZone, "Europe/London");
  assert.deepEqual(problems, []);
  await page.close();
  device.close();
});

test("the device link reveals the code if copying is denied and lets the user retry", async () => {
  const { page, problems } = await open("location.html#to=http://inkpanel.local");
  await answerSearch(page.context());
  await page.fill("#query", "Fogbay");
  await page.click("#find");
  await page.locator("#places button").click();
  const expected = "INKLOC1|34.57|138.12|Asia/Tokyo|Fogbay";
  assert.ok(await page.locator("#code").isHidden());
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new DOMException("Denied", "NotAllowedError"); };
  });
  await page.click("#copy");
  await page.getByText("Copy the selected code.").waitFor();
  assert.equal(await page.locator("#code:focus").evaluate(code =>
    code.value.slice(code.selectionStart, code.selectionEnd)), expected);
  assert.equal(await page.textContent("#copy"), "Copy code");

  await page.evaluate(() => {
    navigator.clipboard.writeText = async value => { window.copied = value; };
  });
  await page.click("#copy");
  await page.getByRole("button", { name: "Copied" }).waitFor();
  assert.equal(await page.evaluate(() => window.copied), expected);
  assert.equal(await page.textContent("#copy-status"), "");
  assert.ok(await page.locator("#code").isHidden());
  assert.deepEqual(problems, []);
  await page.close();
});

test("an unfinished countdown or number does not clear the picture", async () => {
  await devices();
  const { page, problems } = await open(lan.address);
  const pixels = () => page.evaluate(() => document.querySelector("#screen").toDataURL());
  const drawn = act => Promise.all([page.waitForResponse(answer => answer.url().endsWith("/api/preview")), act()])
    .then(([answer]) => { assert.equal(answer.status(), 200); return page.waitForTimeout(100); });
  await drawn(() => page.getByRole("button", { name: "Calendar", exact: true }).click());
  const month = await pixels();
  await drawn(() => page.getByRole("button", { name: "+ Add event" }).click());
  assert.equal(await pixels(), month);
  await drawn(() => page.fill("[data-title]", "Trip"));
  assert.equal(await pixels(), month);
  const day = await page.evaluate(() => { const at = new Date(Date.now() + 5 * 864e5); return at.toISOString().slice(0, 10); });
  await drawn(() => page.fill("#eventList input[type=date]", day));
  assert.notEqual(await pixels(), month);
  await page.getByRole("button", { name: "Remove" }).last().click();
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "Weather", exact: true }).click();
  if (await page.locator("#discardSwitch").isVisible()) await page.click("#discardSwitch");
  await page.waitForTimeout(700);
  const weather = await pixels();
  await page.getByText("Location code, name and coordinates").click();
  await page.fill("#latitude", "");
  await page.getByText("Check settings").waitFor();
  assert.equal(await pixels(), weather);
  assert.deepEqual(problems, []);
  await page.close();
});

test("without the first tab, the website opens the settings page again with the city", async () => {
  await devices();
  const { page, problems } = await open(`location.html#to=${lan.address}`);
  await answerSearch(page.context());
  await page.fill("#query", "Fogbay");
  await page.click("#find");
  await page.locator("#places button").click();
  await page.getByRole("button", { name: "Send Fogbay to InkPanel" }).click();
  await page.waitForURL(`${lan.address}/`);
  await page.locator("#placeHint", { hasText: "Location updated" }).waitFor();
  assert.deepEqual(problems, []);
  await page.close();
});

test("the website sends a location only to a device on a home network", async () => {
  for (const to of ["https://example.com", "http://example.com", "http://192.168.1.5.example.com", "http://user@example.com", "javascript:alert(1)", "https://192.168.1.5"]) {
    const { page } = await open(`location.html#to=${to}`);
    await page.locator("#copy").waitFor();
    assert.ok(await page.locator("#send").isHidden(), to);
    await page.close();
  }
  const { page } = await open("location.html#to=http://inkpanel.local");
  assert.ok(await page.locator("#send").isVisible());
  await page.close();
});
