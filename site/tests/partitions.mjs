import { createHash } from "node:crypto";

// Produce complete IDF tables independently of the installer's expected hashes.
const layouts = {
  "dual-ota": [
    ["ota_0", 0, 16, 0x10000, 0x1e0000],
    ["ota_1", 0, 17, 0x1f0000, 0x1e0000],
    ["otadata", 1, 0, 0x3d0000, 0x2000],
  ],
  "missing-userdata": [["factory", 0, 0, 0x10000, 0x3f0000]],
  factory: [
    ["factory", 0, 0, 0x10000, 0x370000],
    ["userdata", 1, 6, 0x380000, 0x80000],
  ],
};

export function table(layout = "factory") {
  const entries = [
    ["nvs", 1, 2, 0x9000, 0x6000],
    ["phy_init", 1, 1, 0xf000, 0x1000],
    ...layouts[layout],
  ];
  const data = Buffer.alloc(3072, 0xff);
  let pos = 0;
  for (const [name, type, subtype, offset, size] of entries) {
    data.fill(0, pos, pos + 32);
    data.set([0xaa, 0x50, type, subtype], pos);
    data.writeUInt32LE(offset, pos + 4);
    data.writeUInt32LE(size, pos + 8);
    data.write(name, pos + 12);
    pos += 32;
  }
  data.writeUInt16LE(0xebeb, pos);
  data.set(createHash("md5").update(data.subarray(0, pos)).digest(), pos + 16);
  return data;
}
