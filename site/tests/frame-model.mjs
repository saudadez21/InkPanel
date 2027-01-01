import { readFile } from "node:fs/promises";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";

const bytes = await readFile(new URL("../src/model/frame.glb", import.meta.url));
const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
export const {scene: frame} = await loader.parseAsync(Uint8Array.from(bytes).buffer, "");
frame.updateMatrixWorld();
