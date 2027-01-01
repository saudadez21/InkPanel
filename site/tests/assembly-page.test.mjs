import assert from "node:assert/strict";
import { test } from "node:test";
import { open, sideways } from "./browser.mjs";

const settled = (page, step) => page.waitForFunction(n => document.querySelector("#model").dataset.settled === n, String(step));
const cuttingFiles = /\/hardware\/enclosure\/laser\/README\.md$/;

for (const [name, viewport] of [["desktop", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }]]) {
  test(`${name}: the guide goes from the first step to the last`, async () => {
    const { page, problems } = await open("assembly.html", { viewport });
    await settled(page, 1);
    assert.equal(await page.textContent("#title"), "Carrier plate");
    assert.match(await page.locator(".more a", { hasText: "Cutting files" }).getAttribute("href"), cuttingFiles);
    assert.equal(await page.isDisabled("#previous"), true);
    for (let step = 2; step <= 13; step++) {
      await page.click("#next");
      await settled(page, step);
      assert.equal(await sideways(page), false, `Step ${step} scrolls sideways`);
    }
    assert.equal(await page.textContent("#title"), "Set it in place");
    await page.fill("#explode input", "100");
    await page.getByRole("button", { name: "Install firmware" }).click();
    await page.getByRole("heading", { name: "Firmware" }).waitFor();
    assert.deepEqual(problems, []);
    await page.close();
  });
}

test("a link to a step opens it, and the keyboard, step list and wiring table work", async () => {
  const { page, problems } = await open("assembly.html#step-8", { reducedMotion: "reduce" });
  await settled(page, 8);
  assert.equal(await page.textContent("#title"), "Wire the display");
  assert.equal(await page.isVisible("#wiring"), true);
  await page.click('[data-signal="DIN"]');
  assert.equal(await page.getAttribute('[data-signal="DIN"]', "aria-pressed"), "true");
  await page.keyboard.press("ArrowRight");
  assert.equal(await page.textContent("#title"), "Corner posts");
  assert.match(page.url(), /#step-9$/);
  await page.click("#contents");
  await page.click("#list button:nth-child(3)");
  assert.equal(await page.textContent("#title"), "Terminal block and XIAO");
  assert.equal(await page.isVisible("#picker"), false);
  await page.click('[data-view="back"]');
  assert.equal(await page.getAttribute('[data-view="back"]', "aria-pressed"), "true");
  assert.deepEqual(problems, []);
  await page.close();
});

test("the header button switches between light and dark and the choice is kept", async () => {
  const { page, problems } = await open("assembly.html", { colorScheme: "light" });
  const paper = () => page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
  const pressed = () => page.getAttribute("#theme", "aria-pressed");
  const light = await paper();
  assert.equal(await pressed(), "false");
  await page.click("#theme");
  const dark = await paper();
  assert.notEqual(dark, light);
  assert.equal(await pressed(), "true");
  await page.reload();
  assert.equal(await paper(), dark);
  // Back to what the computer uses, so the page follows it again.
  await page.click("#theme");
  assert.equal(await paper(), light);
  await page.emulateMedia({ colorScheme: "dark" });
  assert.equal(await paper(), dark);
  await page.waitForSelector('#theme[aria-pressed="true"]', { timeout: 2000 });
  assert.deepEqual(problems, []);
  await page.close();
});

test("without JavaScript every step can be read", async () => {
  const { page } = await open("assembly.html", { javaScriptEnabled: false });
  assert.equal(await page.locator(".plain li").count(), 13);
  assert.equal(await page.isVisible(".plain li:last-child p"), true);
  await page.close();
});

test("the skip link keeps the step, and without JavaScript the wiring and parts lists remain", async () => {
  const { page } = await open("assembly.html#step-8", { reducedMotion: "reduce" });
  await settled(page, 8);
  await page.locator(".skip").focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.textContent("#title"), "Wire the display");
  assert.match(page.url(), /#step-8$/);
  assert.equal(await page.evaluate(() => document.activeElement.id), "title");
  await page.reload();
  await settled(page, 8);
  await page.keyboard.press("ArrowRight");
  assert.match(page.url(), /#step-9$/);
  await page.close();
  const { page: text } = await open("assembly.html", { javaScriptEnabled: false });
  assert.equal(await text.locator(".plain tbody tr").count(), 8);
  assert.ok(await text.getByRole("cell", { name: "BUSY" }).isVisible());
  for (const name of ["Parts and wiring", "cutting files"]) assert.ok(await text.getByRole("link", { name }).last().isVisible(), name);
  assert.match(await text.locator(".plain a", { hasText: "cutting files" }).getAttribute("href"), cuttingFiles);
  await text.close();
});
