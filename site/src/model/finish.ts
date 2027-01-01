import * as T from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

// Both viewers use the opaque PBR materials from the GLB.
export function lightStudio(renderer: T.WebGLRenderer, scene: T.Scene) {
  const room = new RoomEnvironment();
  const filter = new T.PMREMGenerator(renderer);
  try {
    const light = filter.fromScene(room, .02);
    scene.environment = light.texture;
    scene.environmentIntensity = .72;
    scene.environmentRotation.set(T.MathUtils.degToRad(-4), T.MathUtils.degToRad(37), 0);
    return light;
  } finally {
    filter.dispose();
    room.dispose();
  }
}
