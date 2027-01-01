/** Names and links used on more than one page. */
export const site = {
  name: "InkPanel",
  tagline: "A desktop e-paper display",
  description: "A desktop e-paper display built around the ESP32-C6.",
  repository: "https://github.com/saudadez21/InkPanel",
};

/** The address of a page or public file on this site, such as link("assembly.html"). */
export const link = (path = "") => import.meta.env.BASE_URL.replace(/\/?$/, "/") + path;

/** The main menu. */
export const menu = [
  { label: "Assembly", href: link("assembly.html") },
  { label: "Configure", href: link("configurator.html") },
  { label: "Firmware", href: link("firmware.html") },
];
