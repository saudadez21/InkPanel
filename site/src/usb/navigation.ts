import { link } from "../site.ts";

const pages = [link("configurator.html"), link("firmware.html")];

/** While a board is connected, links open in a new tab, so that this page keeps the connection.
    The link to the other USB page is off, because only one page can use the port. */
export function keepPage(active: boolean) {
  const here = location.pathname.replace(/\.html$/, "");
  for (const a of document.querySelectorAll<HTMLAnchorElement>("a[href]:not([download], .skip), a[data-href]")) {
    const href = a.dataset.href ?? a.getAttribute("href")!;
    if (pages.includes(href) && href.replace(/\.html$/, "") !== here) {
      if (active) {
        a.dataset.href = href;
        a.removeAttribute("href");
        a.setAttribute("aria-disabled", "true");
        a.title = "Disconnect first to open this page";
      } else if (a.dataset.href) {
        a.href = href;
        delete a.dataset.href;
        a.removeAttribute("aria-disabled");
        a.removeAttribute("title");
      }
    } else a.target = active ? "_blank" : "";
  }
}
