import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { lambertize } from "../../util/lambertize.js";
import { createDestinationDisplay } from "../../bus/destinationDisplay.js";

// ===== 交通車両(Blender製 glb)を共有ロードし、クローンで量産 =====
const loader = new GLTFLoader();
let vehicleLib = null; // vehicles.glb: 'Sedan' / 'Truck'
let busLib = null; // bus.glb: 京都市バス (exterior + wheels)
const pendingVehicle = [];
const pendingBus = [];
if (typeof window !== "undefined") {
  loader.load("models/vehicles.glb", (gltf) => {
    lambertize(gltf.scene);
    vehicleLib = gltf.scene;
    for (const fill of pendingVehicle.splice(0)) fill();
  });
  loader.load("models/bus.glb", (gltf) => {
    lambertize(gltf.scene);
    busLib = gltf.scene;
    for (const fill of pendingBus.splice(0)) fill();
  });
}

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

const BUS_CENTER_OFFSET_Z = -1.765; // -(7.01 - 3.48) / 2: 後軸基準を全長中心基準へ揃える
const STRIP_INTERIOR_NAMES = new Set([
  "InteriorCockpit",
  "InteriorPoles",
  "InteriorSeats",
  "InteriorTrim",
  "SteeringColumn",
]);

/** NPC路線バス(京都市バス PDG-AA273KAN 外装クローン、方向幕を系統別に差し替え可能) */
export function makeBus(headsignConfig = null) {
  const holder = new THREE.Group();
  const display = createDestinationDisplay(headsignConfig ?? {
    routeNumber: "18",
    tariffKind: "uniform",
    oncomingHeadsign: { via: "大宮通", japanese: "四条大宮・二条駅", english: "Nijo Sta." },
    direction: "oncoming",
  });
  const signMat = new THREE.MeshBasicMaterial({ map: display.texture });
  const wheelState = {
    spin: 0,
    steer: 0,
    radius: 0.46,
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
    wheelState.spin = (wheelState.spin + (speed * dt) / wheelState.radius) % (Math.PI * 2);
    wheelState.steer = Number.isFinite(steer) ? steer : 0;
    applyWheelPose();
  };

  holder.userData.resetWheels = () => {
    wheelState.spin = 0;
    wheelState.steer = 0;
    applyWheelPose();
  };

  holder.userData.setHeadsign = (cfg) => {
    display.setHeadsign(cfg);
  };

  const fill = () => {
    const offsetGroup = new THREE.Group();
    offsetGroup.position.set(0, 0, BUS_CENTER_OFFSET_Z);

    const bodyNode = busLib.getObjectByName("Body")?.clone(true);
    if (bodyNode) {
      for (const name of STRIP_INTERIOR_NAMES) {
        const sub = bodyNode.getObjectByName(name);
        if (sub) sub.removeFromParent();
      }
      bodyNode.traverse((o) => {
        if (!o.isMesh || !o.material) return;
        const swap = (m) => (m.name === "BusSignDisplay" ? signMat : m);
        o.material = Array.isArray(o.material) ? o.material.map(swap) : swap(o.material);
      });
      offsetGroup.add(bodyNode);
    }

    wheelState.wheels = [];
    for (const [code, steered] of WHEEL_SLOTS) {
      const pivot = busLib.getObjectByName(`WheelPivot${code}`)?.clone(true);
      const tire = pivot?.children[0];
      if (pivot && tire) {
        offsetGroup.add(pivot);
        wheelState.wheels.push({ pivot, tire, steered });
      }
    }
    applyWheelPose();
    holder.add(offsetGroup);
  };

  if (busLib) fill();
  else pendingBus.push(fill);
  return holder;
}
