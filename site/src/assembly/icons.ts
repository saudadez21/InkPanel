/** Line drawings for the parts list, in a 32 x 26 box. */
export const icons = {
  carrier: "M5 5H27Q29 5 29 7V10H26V16H29V19Q29 21 27 21H5Q3 21 3 19V7Q3 5 5 5ZM6 8h.3m0 10H6M25 8h.3m0 10H25",
  strip: "M12 3H18V23H12ZM15 6h.1M15 20h.1",
  board: "M7 2h18v22H7zM10 5h12v4H10zM10 17h12v4H10zM11 12h10M11 14h10",
  screw: "M7 11h20l2 2-2 2H7M3 10q0-2 2-2h2v10H5q-2 0-2-2zM20 11l-2 4m6-4-2 4m5-4-2 4",
  nut: "M6 13l5-8h10l5 8-5 8H11zM20 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0",
  washer: "M25 13a9 9 0 1 1-18 0 9 9 0 1 1 18 0M20 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0",
  xiao: "M5 4h22v18H5zM8 8h9v10H8zM22 10h7v6h-7zM9 6h.2m4 0h.2m4 0h.2m4 0h.2M9 20h.2m4 0h.2m4 0h.2m4 0h.2",
  rail: "M12 2h8v4h-4v14h4v4h-8zM18 4h.1m0 18H18",
  screen: "M2 3h28v20H2zM5 5h22v16H5zM11 23v2h8v-2",
  stud: "M3 9h18v8H3zM3 12h18M3 15h18M21 11h8v4h-8M25 11l-2 4m5-4-2 4",
  post: "M6 9h20v8H6zM6 12h20M6 15h20",
  bezel: "M4 3h24q2 0 2 2v16q0 2-2 2H4q-2 0-2-2V5q0-2 2-2zM6 6h20v13H6z",
  rear: "M4 3h24q2 0 2 2v5h-6v6h6v5q0 2-2 2h-4v-2h-2v2H10v-2H8v2H4q-2 0-2-2V5q0-2 2-2z",
  foot: "M2 20v-6l3-3h2v3h4v2h2v-2h6v2h2v-2h2V6h3l4 5v9z",
  brace: "M2 10h28v6h-3v-3h-2v3H7v-3H5v3H2z",
  cable: "M3 9h5v8H3zM8 11c8 0 5 7 12 7h9M8 13c6 0 5-5 12-5h9M8 15c5 0 6-2 12-2h9",
};

export type Icon = keyof typeof icons;
