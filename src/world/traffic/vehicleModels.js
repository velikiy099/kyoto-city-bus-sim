import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { lambertize } from "../../util/lambertize.js";

// ===== 交通車両(Blender製 glb)を共有ロードし、クローンで量産 =====
const loader = new GLTFLoader();
let vehicleLib = null; // vehicles.glb: 'Sedan' / 'Truck'
const pendingVehicle = [];
loader.load("models/vehicles.glb", (gltf) => {
  lambertize(gltf.scene);
  vehicleLib = gltf.scene;
  for (const fill of pendingVehicle.splice(0)) fill();
});

const WHEEL_SLOTS = [
  ["FL", true],
  ["FR", true],
  ["RL", false],
  ["RR", false],
];

/** glbノードをクローンし、塗装マテリアル(paintName)色替えと車輪回転フックを付与して返す(非同期充填) */
export function makeVehicle(nodeName, paintName, color, wheelRadius = 0.34) {
  const holder = new THREE.Group();
  const wheelState = {
    spin: 0,
    steer: 0,
    radius: wheelRadius > 0 ? wheelRadius : 0.34,
    wheels: [],
  };

  const applyWheelPose = () => {
    for (const w of wheelState.wheels) {
      if (w.steered) w.pivot.rotation.y = wheelState.steer;
      w.tire.rotation.x = wheelState.spin;
    }
  };

  holder.userData.updateWheels = (speed, dt, steer = 0) => {
    if (!Number.isFinite(speed) || !Number.isFinite(dt) || dt <= 0) return;
    wheelState.spin =
      (wheelState.spin + (speed * dt) / wheelState.radius) % (Math.PI * 2);
    wheelState.steer = Number.isFinite(steer) ? steer : 0;
    applyWheelPose();
  };

  holder.userData.resetWheels = () => {
    wheelState.spin = 0;
    wheelState.steer = 0;
    applyWheelPose();
  };

  const fill = () => {
    const node = vehicleLib.getObjectByName(nodeName).clone(true);
    node.position.set(0, 0, 0);
    const paint = new THREE.MeshLambertMaterial({ color });
    node.traverse((o) => {
      if (o.isMesh && o.material.name === paintName) o.material = paint;
    });
    wheelState.wheels = [];
    for (const [code, steered] of WHEEL_SLOTS) {
      const pivot = node.getObjectByName(`${nodeName}WheelPivot${code}`);
      const tire =
        node.getObjectByName(`${nodeName}Wheel${code}`) ?? pivot?.children[0];
      if (pivot && tire) {
        wheelState.wheels.push({ pivot, tire, steered });
      }
    }
    applyWheelPose();
    holder.add(node);
  };
  if (vehicleLib) fill();
  else pendingVehicle.push(fill);
  return holder;
}

/** 対向車・一般車のモデル(トヨタ プリウス 50系後期、前方=+z、タイヤ半径=0.315m) */
export const makeCar = (color) => makeVehicle("Sedan", "CarPaint", color, 0.315);

/** トラック(三菱ふそう キャンター 9代目、前方=+z、タイヤ半径=0.37m) */
export const makeTruck = (cabColor) =>
  makeVehicle("Truck", "TruckCab", cabColor, 0.37);
