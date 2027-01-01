import { fileURLToPath } from "node:url";
import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://saudadez21.github.io",
  base: "/InkPanel",
  trailingSlash: "ignore",
  // Pages keep the addresses of the first site, such as assembly.html. Styles stay
  // in files because the content policy in Page.astro does not allow inline ones.
  build: { format: "file", inlineStylesheets: "never" },
  devToolbar: { enabled: false },
  // Keep every asset a file of its own, so that films and fonts are cached.
  vite: {
    server: {
      fs: { allow: ["./", "../shared/"].map(dir => fileURLToPath(new URL(dir, import.meta.url))) },
    },
    build: { assetsInlineLimit: 0 },
  },
});
