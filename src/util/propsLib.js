import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { lambertize } from "./lambertize.js";

let propsPromise = null;
let treesPromise = null;

function loadGlb(url) {
  return new Promise((resolve, reject) => {
    new GLTFLoader().load(
      url,
      (gltf) => {
        lambertize(gltf.scene);
        resolve(gltf.scene);
      },
      undefined,
      reject,
    );
  });
}

/** props.glb(Passenger / TreeA / TreeB)を一度だけロードして共有する */
export function loadProps() {
  return (propsPromise ??= loadGlb("models/props.glb"));
}

/** trees.glb(4樹種 + Shrub)を一度だけロードして共有する */
export function loadTrees() {
  return (treesPromise ??= loadGlb("models/trees.glb"));
}
