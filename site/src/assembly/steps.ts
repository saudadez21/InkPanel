import type { Icon } from "./icons.ts";

export type View = "start" | "reverse" | "board" | "secure" | "rails" | "display" | "wire" | "posts" | "bezel" | "rear" | "stand" | "complete";

export interface Step {
  title: string;
  /** Camera position, from the table in viewer.ts. */
  view: View;
  /** Names of the model parts that this step adds. */
  match?: RegExp;
  text: string;
  /** Name, quantity and icon. */
  parts: [string, number, Icon][];
}

// Coordinates are baked into the GLB. Groups only describe the sequence.
export const steps: Step[] = [
  {
    title: "Carrier plate", view: "start",
    match: /^carrier$/,
    text: "Position the carrier plate with the shallow notch on the right.",
    parts: [["Carrier plate", 1, "carrier"]],
  },
  {
    title: "Short spacers", view: "reverse",
    match: /^bff_rail_/,
    text: "Flip the plate over. Align one short spacer with each pair of holes beside the notch.",
    parts: [["Short spacer", 2, "strip"]],
  },
  {
    title: "Terminal block and XIAO", view: "board",
    match: /^(bff|xiao)$/,
    text: "Plug the XIAO into the BFF. Set them on the spacers with the 3V terminal in the top row and USB-C toward the notch.",
    parts: [
      ["Terminal Block BFF", 1, "board"],
      ["XIAO ESP32-C6", 1, "xiao"],
    ],
  },
  {
    title: "Secure the BFF", view: "secure",
    match: /^bff_(screw|nut)_x4$/,
    text: "Insert the screws from the rear. Hold them in place and tighten the nuts on the front.",
    parts: [
      ["M2 x 12 mm screw", 4, "screw"],
      ["M2 nut", 4, "nut"],
    ],
  },
  {
    title: "Display spacers", view: "rails",
    match: /^display_rail_/,
    text: "On the front, stack four long spacers per side, open edges facing out.",
    parts: [["Long spacer", 8, "rail"]],
  },
  {
    title: "E-paper display", view: "rails",
    match: /^(display_PCB|panel|flex)$/,
    text: "Place the display on the spacers with the ribbon at the bottom and the socket toward the notch.",
    parts: [["4.2-inch e-paper module", 1, "screen"]],
  },
  {
    title: "Secure the display", view: "display",
    match: /^display_(screw|washer|nut)_x4$/,
    text: "Fit the screws and washers from the front. Keep the washers clear of the glass as you tighten the rear nuts evenly.",
    parts: [
      ["M2 x 20 mm screw", 4, "screw"],
      ["M2 flat washer", 4, "washer"],
      ["M2 nut", 4, "nut"],
    ],
  },
  {
    title: "Wire the display", view: "wire",
    match: /^(display_plug$|lead_)/,
    text: "With USB disconnected, plug the 100 mm harness into the display. Route the leads through the notch to the BFF.",
    parts: [["8-wire harness", 1, "cable"]],
  },
  {
    title: "Corner posts", view: "posts",
    match: /^(front_FF|rear_MF)_x4$/,
    text: "Fit the 25 mm posts from the rear. Thread the 18 mm posts onto their studs from the front.",
    parts: [
      ["M3 male-female post, 25 mm", 4, "stud"],
      ["M3 female-female post, 18 mm", 4, "post"],
    ],
  },
  {
    title: "Front bezel", view: "bezel",
    match: /^(front|front_screw_x4)$/,
    text: "Fasten the bezel to the front posts with the narrow edge at the top.",
    parts: [
      ["Front bezel", 1, "bezel"],
      ["M3 x 8 mm screw", 4, "screw"],
    ],
  },
  {
    title: "Rear plate", view: "rear",
    match: /^(rear|rear_screw_x4)$/,
    text: "Fit the rear plate with the cutout over USB-C and the slots at the bottom. Avoid pinching the wires.",
    parts: [
      ["Rear plate", 1, "rear"],
      ["M3 x 8 mm screw", 4, "screw"],
    ],
  },
  {
    title: "Desk stand", view: "stand",
    match: /^(foot_|brace_)/,
    text: "Point the short lips forward. Slide both braces into the feet, slots down.",
    parts: [
      ["Foot", 2, "foot"],
      ["Cross brace", 2, "brace"],
    ],
  },
  {
    title: "Set it in place", view: "complete",
    text: "Lower the frame onto the stand until the tabs engage the rear slots. Then connect USB-C.",
    parts: [
      ["Assembled frame", 1, "screen"],
      ["Desk stand", 1, "foot"],
    ],
  },
];

/** Display signal and the BFF terminal it goes to. */
export const terminals = [
  ["GND", "GND"], ["VCC", "3V"], ["DIN", "MO"], ["CLK", "SCK"],
  ["BUSY", "A0"], ["RST", "A1"], ["DC", "A2"], ["CS", "A3"]
];

export function stageOf(part: string) {
  const index = steps.findIndex(step => step.match?.test(part));
  if (index < 0) throw Error("Unassigned part " + part);
  return index;
}
