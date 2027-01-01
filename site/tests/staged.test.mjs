// Inspect the generated documents before client scripts can change them.
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { test } from "node:test";
import { open, site } from "./browser.mjs";

test("all five published pages work under the project subpath", async () => {
  const entries = new Map();
  for (const name of ["index", "assembly", "configurator", "firmware", "location"]) {
    const { page, problems } = await open(name === "index" ? "" : name + ".html", { javaScriptEnabled: false });
    try {
      const documentInfo = await page.evaluate(() => {
        const all = selector => Array.from(document.querySelectorAll(selector));
        const ids = all("[id]").map(el => el.id);
        const refs = all('a[href^="#"]').map(el => el.hash.slice(1));
        for (const key of ["for", "list", "aria-labelledby", "aria-describedby", "aria-controls"]) {
          for (const el of all("[" + key + "]")) refs.push(...el.getAttribute(key).split(/\s+/));
        }
        return {
          ids, refs,
          scripts: all('script[type="module"][src]').map(el => el.src),
          urls: all("[src], [href]").map(el => el.src || el.href)
            .filter(url => typeof url === "string" && url.startsWith(location.origin + "/")),
          policy: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content,
        };
      });
      const { ids, refs, scripts, urls, policy } = documentInfo;
      assert.equal(new Set(ids).size, ids.length, name + " has duplicate IDs");
      assert.deepEqual(refs.filter(id => !ids.includes(id)), [], name);
      assert.match(policy, /default-src 'self'/);
      for (const url of urls) {
        assert.ok(url.startsWith(site()), url);
        const path = new URL(url).pathname.slice(new URL(site()).pathname.length);
        await access(new URL("../dist/" + (path || "index.html"), import.meta.url));
      }
      assert.ok(scripts.length, name);
      for (const url of scripts) assert.match(url, /\/_astro\/.+\.[\w-]{8,}\.js$/);
      entries.set(name, scripts);
      assert.deepEqual(problems, []);
    } finally {
      await page.close();
    }
  }
  for (const name of ["configurator", "firmware"]) {
    const other = name === "configurator" ? "firmware" : "configurator";
    assert.ok(entries.get(name).some(url => !entries.get(other).includes(url)), name);
  }
});
