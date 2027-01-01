import assert from "node:assert/strict";
import { test } from "node:test";
import { open, sideways, site } from "./browser.mjs";

for (const [name, viewport] of [["desktop", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }]]) {
  test(`${name}: the film plays from the title to the last chapter`, async () => {
    const { page, problems } = await open("", { viewport });
    await page.locator("#film.ready").waitFor();
    for (const [heading, screens] of [["Image", 1.8], ["Weather", 2.7], ["Calendar", 3.6], ["Build one", 6]]) {
      await page.evaluate(s => scrollTo(0, s * document.querySelector("#top").offsetHeight / 7), screens);
      const words = page.locator("section", { has: page.getByRole("heading", { name: heading }) });
      await assert.doesNotReject(words.evaluate(el => new Promise((done, fail) => {
        const end = performance.now() + 8000;
        (function look() {
          if (Number(getComputedStyle(el).opacity) > .99) return done();
          performance.now() > end ? fail(Error("Still hidden")) : requestAnimationFrame(look);
        })();
      })), `${heading} should be visible at ${screens} screens`);
    }
    await page.waitForFunction(() => [...document.querySelectorAll("nav > *")].every(el => getComputedStyle(el).color === "rgb(255, 255, 255)"), null, { timeout: 8000 });
    assert.equal(await sideways(page), false, "The page scrolls sideways");
    assert.deepEqual(problems, []);
    await page.close();
  });
}

test("the film also shows without video decoding, and with data saving on", async () => {
  const { page, problems } = await open("", {}, () => {
    delete globalThis.ImageDecoder;
    Object.defineProperty(navigator, "connection", { value: { saveData: true } });
  });
  await page.locator("#film.ready").waitFor();
  await page.waitForLoadState("networkidle");
  assert.deepEqual(problems, []);
  await page.close();
});

test("reduced motion: the film still shows, one picture for each chapter", async () => {
  const { page, problems } = await open("", { reducedMotion: "reduce" });
  await page.locator("#film.ready").waitFor();
  assert.deepEqual(problems, []);
  await page.close();
});

test("without JavaScript every chapter can be read", async () => {
  const { page } = await open("", { javaScriptEnabled: false });
  for (const heading of ["Image", "Weather", "Calendar", "Build one"]) {
    assert.equal(await page.getByRole("heading", { name: heading }).locator("..").evaluate(el => getComputedStyle(el).opacity), "1", heading);
  }
  await page.close();
});

/** Turns off WebGL 2, which the film needs. */
function noWebGL() {
  const get = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (kind, ...rest) { return kind === "webgl2" ? null : get.call(this, kind, ...rest); };
}

const failures = [["WebGL 2"], ["the data of the film", /film.*\.json/], ["the film", /film.*\.webp/], ["a panel picture", /weather.*\.png/]];
for (const [name, blocked] of failures) {
  test(`without ${name} the page can still be read to the end`, async () => {
    const { page, problems } = await open("firmware.html", { viewport: { width: 1200, height: 750 } }, blocked ? undefined : noWebGL);
    if (blocked) await page.route(blocked, route => route.abort());
    problems.length = 0;
    await page.goto(site());
    await page.keyboard.press("End");
    await page.waitForSelector("main:not(.film)");
    await page.getByRole("link", { name: "Assembly guide" }).waitFor();
    await page.keyboard.press("End");
    await page.waitForFunction(() => scrollY + innerHeight >= document.documentElement.scrollHeight - 2);
    for (const words of ["Build one", "GitHub"]) {
      const box = await page.getByText(words).boundingBox();
      assert.ok(box.y > 0 && box.y < 750, words);
    }
    for (const heading of ["Image", "Weather", "Calendar", "Build one"]) {
      assert.equal(await page.getByRole("heading", { name: heading }).locator("..").evaluate(el => getComputedStyle(el).opacity), "1", heading);
    }
    assert.deepEqual(problems.filter(problem => !/ERR_FAILED/.test(problem)), []);
    await page.close();
  });
}

test("losing the graphics context turns the film into the readable page", async () => {
  const { page } = await open("", { viewport: { width: 1200, height: 750 } });
  await page.locator("#film.ready").waitFor();
  await page.keyboard.press("End");
  await page.waitForFunction(() => scrollY + innerHeight >= document.documentElement.scrollHeight - 2);
  await page.evaluate(() => document.querySelector("#film").getContext("webgl2").getExtension("WEBGL_lose_context").loseContext());
  await page.waitForSelector("main:not(.film)");
  const box = await page.locator("footer").boundingBox();
  assert.ok(box.y < 750, "The end is out of view");
  await page.close();
});

test("the keyboard never lands on a hidden link", async () => {
  const { page } = await open("");
  await page.locator("#film.ready").waitFor();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.className), "brand");
  await page.waitForFunction(() => getComputedStyle(document.activeElement).opacity === "1");
  await page.close();
});

// The title is part of the picture, so look for its dark pixels at the edges of the window.
for (const [width, height] of [[320, 780], [360, 800], [390, 664], [820, 820], [820, 900], [1024, 900], [2560, 1080]]) {
  test(`${width} x ${height}: the title is not cut off`, async () => {
    const { page } = await open("", { viewport: { width, height } });
    await page.locator("#film.ready").waitFor();
    await page.evaluate(() => { document.querySelector("#cue").style.display = "none"; });
    await page.waitForTimeout(700);
    const shot = (await page.screenshot({ clip: { x: 0, y: height * .6, width, height: height * .4 } })).toString("base64");
    const [left, right, bottom] = await page.evaluate(async data => {
      const image = new Image();
      image.src = "data:image/png;base64," + data;
      await image.decode();
      const context = new OffscreenCanvas(image.width, image.height).getContext("2d");
      context.drawImage(image, 0, 0);
      const { data: pixels } = context.getImageData(0, 0, image.width, image.height);
      let left = 1, right = 0, bottom = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i] > 60) continue;
        const x = i / 4 % image.width / image.width, y = Math.floor(i / 4 / image.width) / image.height;
        // On wide windows the shore on the left is as dark as the words.
        if (image.width / image.height > 2.6 && x < .3) continue;
        [left, right, bottom] = [Math.min(left, x), Math.max(right, x), Math.max(bottom, y)];
      }
      return [left, right, bottom];
    }, shot);
    assert.ok(right > .5, "No title");
    assert.ok(left > .02 && right < .98 && bottom < .97, `${left} ${right} ${bottom}`);
    await page.close();
  });
}
