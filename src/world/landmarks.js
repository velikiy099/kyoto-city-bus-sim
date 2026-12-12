import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { isNearRouteCorridor } from "../route/corridor.js";
import { lambertize } from "../util/lambertize.js";
import { snapHierarchyToTerrain, terrainHeightAtWorld } from "./declarative/continuousTerrain.js";

const mat = (color, opts = {}) =>
  new THREE.MeshLambertMaterial({ color, ...opts });

const gltfLoader = new GLTFLoader();

// ===== 駐機バス(bus.glb を共有ロードし、静止状態でクローンして量産) =====
let busLib = null;
const pendingBus = [];
if (typeof window !== "undefined") {
  gltfLoader.load("models/bus.glb", (gltf) => {
    lambertize(gltf.scene);
    const blankSignMat = new THREE.MeshLambertMaterial({ color: 0x0e1217 });
    gltf.scene.traverse((o) => {
      if (!o.isMesh || !o.material) return;
      const blank = (m) => (m.name === "BusSignDisplay" ? blankSignMat : m);
      o.material = Array.isArray(o.material)
        ? o.material.map(blank)
        : blank(o.material);
    });
    busLib = gltf.scene;
    for (const fill of pendingBus.splice(0)) fill();
  });
}

/** 駐機中のバス(前方=+z)。走行させないので update() は呼ばない */
function makeParkedBus(collisions) {
  const holder = new THREE.Group();
  holder.name = "parked-bus";
  const fill = () => {
    const node = busLib.clone(true);
    node.position.set(0, 0, -1.765); // bus.glb は原点=後軸中心(Z=-3.48..+7.01, 中点+1.765)なので車体中心を holder 原点へ
    holder.add(node);
  };
  if (busLib) fill();
  else pendingBus.push(() => {
    fill();
    collisions?.addStaticObject(holder);
  });
  return holder;
}

// 五重塔・三門・金堂・築地塀の実測GLB(Blender製)。一度だけロードして共有する。
let tojiModelsPromise = null;
function loadTojiModels() {
  tojiModelsPromise ??= Promise.all(
    [
      "models/toji-pagoda.glb",
      "models/toji-gates.glb",
      "models/toji-kondo.glb",
      "models/toji-walls.glb",
    ].map(
      (url) =>
        new Promise((resolve, reject) => {
          gltfLoader.load(
            url,
            (gltf) => {
              lambertize(gltf.scene);
              resolve(gltf.scene);
            },
            undefined,
            reject,
          );
        }),
    ),
  );
  return tojiModelsPromise;
}

function addInstancedTemplate(parent, templateRoot, transforms) {
  if (!templateRoot || !transforms.length) return;
  templateRoot.updateWorldMatrix(true, true);
  const invRoot = new THREE.Matrix4().copy(templateRoot.matrixWorld).invert();
  const childLocal = new THREE.Matrix4();
  const instMat = new THREE.Matrix4();
  const dummy = new THREE.Object3D();

  templateRoot.traverse((obj) => {
    if (!obj.isMesh) return;
    childLocal.multiplyMatrices(invRoot, obj.matrixWorld);
    const inst = new THREE.InstancedMesh(obj.geometry, obj.material, transforms.length);
    for (let i = 0; i < transforms.length; i++) {
      const tr = transforms[i];
      dummy.position.set(tr.x, tr.y, tr.z);
      dummy.rotation.set(0, tr.ry ?? 0, 0);
      dummy.scale.set(tr.sx ?? 1, 1, tr.sz ?? 1);
      dummy.updateMatrix();
      instMat.multiplyMatrices(dummy.matrix, childLocal);
      inst.setMatrixAt(i, instMat);
    }
    inst.instanceMatrix.needsUpdate = true;
    inst.computeBoundingSphere();
    parent.add(inst);
  });
}

function buildTerrainConformingRectGeometry(cx, cz, w, d, stepM = 8, yOffset = 0.08) {
  const segX = Math.max(1, Math.ceil(w / stepM));
  const segZ = Math.max(1, Math.ceil(d / stepM));
  const cols = segX + 1;
  const positions = [];
  const indices = [];
  for (let iz = 0; iz <= segZ; iz++) {
    const lz = -d / 2 + (iz / segZ) * d;
    for (let ix = 0; ix <= segX; ix++) {
      const lx = -w / 2 + (ix / segX) * w;
      positions.push(lx, terrainHeightAtWorld(cx + lx, cz + lz) + yOffset, lz);
    }
  }
  for (let iz = 0; iz < segZ; iz++) {
    for (let ix = 0; ix < segX; ix++) {
      const a = iz * cols + ix;
      const b = a + 1;
      const c = a + cols;
      const dIdx = c + 1;
      indices.push(a, c, b, b, c, dIdx);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

/**
 * 寺院ランドマーク(境内・五重塔・金堂・三門)。
 * 地域共通ワールド座標と境界定義から配置し、経路コリドー外では生成しない。
 */
function buildToji(scene, path, defs, collisions) {
  const pos = defs?.TOJI_POS;
  const refs = defs?.TOJI_REFS;
  if (!pos || !refs?.bounds) return [];

  const { nandaimon, todaimon, keigamon } = pos;
  const northZ = Math.min(refs.bounds.northRefZ, keigamon.z - keigamon.halfGap - 2);
  const eastNorthZ = Math.min(northZ, refs.bounds.eastNorthZ ?? northZ);
  const gravelNorthZ = refs.bounds.gravelNorthZ ?? northZ;
  const eastX = todaimon.x;
  const southZ = nandaimon.z;
  const westX = refs.bounds.westX;
  const w = eastX - westX;
  const d = southZ - northZ;
  const gravelD = southZ - gravelNorthZ;
  const cx = (eastX + westX) / 2;
  const cz = (northZ + southZ) / 2;
  const gravelCz = (gravelNorthZ + southZ) / 2;
  if (!isNearRouteCorridor(path, cx, cz, refs.corridorRadiusM ?? 450)) {
    return [];
  }

  const g = new THREE.Group();
  g.position.set(cx, 0, cz);

  // 境内(砂利色: 地形メッシュに沿わせて北東側の埋没を防ぎ、庭園芝生(+0.08)の下に収める)
  const ground = new THREE.Mesh(
    buildTerrainConformingRectGeometry(cx, gravelCz, w, gravelD, 8, 0.04),
    mat(0xcabfa5, { polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }),
  );
  ground.position.set(0, 0, gravelCz - cz);
  ground.name = "toji-gravel-ground";
  ground.userData.driveSurface = true;
  ground.userData.terrainConforming = true;
  g.add(ground);

  // 五重塔・三門・金堂・築地塀(Blender製GLB)
  loadTojiModels().then(([pagodaLib, gatesLib, kondoLib, wallsLib]) => {
    const place = (lib, name, itemPos, ry) => {
      const node = lib.getObjectByName(name).clone(true);
      node.position.set(itemPos.x - cx, 0, itemPos.z - cz);
      node.rotation.y = ry;
      g.add(node);
      node.updateWorldMatrix(true, true);
      snapHierarchyToTerrain(node);
    };
    place(pagodaLib, "TojiPagoda", pos.pagoda, 0);
    place(gatesLib, "NandaiMon", nandaimon, 0);
    place(gatesLib, "TodaiMon", todaimon, Math.PI / 2);
    place(gatesLib, "KeigaMon", keigamon, Math.PI / 2);
    place(kondoLib, "TojiKondo", pos.kondo, 0);

    // 築地塀モジュール(コーナー4隅・4m標準スパン・控柱付きスパン・妻端キャップ)をインスタンス配置
    const baseY = g.position.y;
    const localYAt = (wx, wz) => terrainHeightAtWorld(wx, wz) - baseY;
    const cornerTransforms = [
      { x: westX - cx, y: localYAt(westX, southZ), z: southZ - cz, ry: Math.PI / 2 },
      { x: eastX - cx, y: localYAt(eastX, southZ), z: southZ - cz, ry: Math.PI },
    ];
    const bayTransforms = [];
    const buttressTransforms = [];
    const endTransforms = [];

    const queueWallRun = (horizontal, fixed, from, to, outwardRy, useButtress, startIsCorner, endIsCorner) => {
      const start = from + (startIsCorner ? 1.0 : 0.0);
      const end = to - (endIsCorner ? 1.0 : 0.0);
      const len = end - start;
      if (len < 0.2) return;
      const count = Math.max(1, Math.round(len / 4.0));
      const step = len / count;
      const sx = step / 4.0;
      const targetList = useButtress ? buttressTransforms : bayTransforms;
      for (let i = 0; i < count; i++) {
        const mid = start + (i + 0.5) * step;
        const wx = horizontal ? mid : fixed;
        const wz = horizontal ? fixed : mid;
        targetList.push({
          x: wx - cx,
          y: localYAt(wx, wz),
          z: wz - cz,
          ry: outwardRy,
          sx,
        });
      }
      const endRy = horizontal ? 0 : Math.PI / 2;
      if (!startIsCorner) {
        const wx = horizontal ? start : fixed;
        const wz = horizontal ? fixed : start;
        endTransforms.push({ x: wx - cx, y: localYAt(wx, wz), z: wz - cz, ry: endRy });
      }
      if (!endIsCorner) {
        const wx = horizontal ? end : fixed;
        const wz = horizontal ? fixed : end;
        endTransforms.push({ x: wx - cx, y: localYAt(wx, wz), z: wz - cz, ry: endRy });
      }
    };

    queueWallRun(false, westX, northZ, southZ, -Math.PI / 2, false, false, true);
    queueWallRun(true, southZ, westX, nandaimon.x - nandaimon.halfGap, 0, false, true, false);
    queueWallRun(true, southZ, nandaimon.x + nandaimon.halfGap, eastX, 0, false, false, true);
    queueWallRun(false, eastX, eastNorthZ, keigamon.z - keigamon.halfGap, Math.PI / 2, true, false, false);
    queueWallRun(false, eastX, keigamon.z + keigamon.halfGap, todaimon.z - todaimon.halfGap, Math.PI / 2, true, false, false);
    queueWallRun(false, eastX, todaimon.z + todaimon.halfGap, southZ, Math.PI / 2, true, false, true);

    addInstancedTemplate(g, wallsLib.getObjectByName("TojiWallCorner"), cornerTransforms);
    addInstancedTemplate(g, wallsLib.getObjectByName("TojiWallBay"), bayTransforms);
    addInstancedTemplate(g, wallsLib.getObjectByName("TojiWallBayButtress"), buttressTransforms);
    addInstancedTemplate(g, wallsLib.getObjectByName("TojiWallEnd"), endTransforms);
    collisions?.addStaticObject(g);
  });

  scene.add(g);
  const exclSizes = refs.buildingExclusions ?? {};
  const tojiExcl = (itemPos, key, fallbackHalfW, fallbackHalfD) => ({
    type: "obb",
    x: itemPos.x,
    z: itemPos.z,
    halfW: exclSizes[key]?.halfW ?? fallbackHalfW,
    halfD: exclSizes[key]?.halfD ?? fallbackHalfD,
  });
  const keigamonRadius = refs.keigamonExclusion?.radius;
  const tojiExclusions = [
    tojiExcl(pos.pagoda, "pagoda", 14, 14),
    tojiExcl(pos.kondo, "kondo", 25, 17),
    tojiExcl(nandaimon, "nandaimon", 14, 11),
    tojiExcl(todaimon, "todaimon", 8, 10),
    tojiExcl(keigamon, "keigamon", keigamonRadius ?? 8, keigamonRadius ?? 10),
  ];
  if (exclSizes.eastNorthWall || eastNorthZ < northZ) {
    const enw = exclSizes.eastNorthWall;
    const segEnd = keigamon.z - keigamon.halfGap;
    tojiExclusions.push({
      type: "obb",
      x: enw?.x ?? eastX,
      z: enw?.z ?? (eastNorthZ + segEnd) / 2,
      halfW: enw?.halfW ?? 5,
      halfD: enw?.halfD ?? Math.abs(segEnd - eastNorthZ) / 2 + 1,
    });
  }
  return tojiExclusions;
}

/** 遠景タワー */
function buildKyotoTower(scene, path, def) {
  if (!def?.worldPos) return null;
  const { x, z } = def.worldPos;
  if (!isNearRouteCorridor(path, x, z, def.corridorRadiusM ?? 1200)) return null;

  const g = new THREE.Group();
  g.position.set(x, 0, z);
  const base = new THREE.Mesh(new THREE.BoxGeometry(40, 30, 40), mat(0xcfd4d8));
  base.position.y = 15;
  g.add(base);
  const shaft = new THREE.Mesh(
    new THREE.CylinderGeometry(3.2, 8, 70, 12),
    mat(0xeceff1),
  );
  shaft.position.y = 65;
  g.add(shaft);
  const obs = new THREE.Mesh(
    new THREE.CylinderGeometry(7.5, 7.5, 8, 12),
    mat(0xdadfe3),
  );
  obs.position.y = 103;
  g.add(obs);
  const tip = new THREE.Mesh(
    new THREE.CylinderGeometry(0.6, 1.6, 14, 8),
    mat(0xe57339),
  );
  tip.position.y = 114;
  g.add(tip);
  scene.add(g);
  return { x, z, r: def.exclusionRadiusM ?? 60 };
}

function makeLabelTexture(text) {
  const cv = document.createElement("canvas");
  cv.width = 512;
  cv.height = 128;
  const ctx = cv.getContext("2d");
  ctx.fillStyle = "#1e2a33";
  ctx.fillRect(0, 0, 512, 128);
  ctx.fillStyle = "#fff";
  ctx.font = "bold 46px sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, 256, 64);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * 終点転回場敷地のアンカー(位置)を地域共通定義から計算する。
 */
export function terminusLotAnchor(lotDef) {
  if (!lotDef?.stopWorldPos || !lotDef?.LOT || !lotDef?.STOP_INSET) return null;
  const { x: stopX, z: stopZ } = lotDef.stopWorldPos;
  const { w: lotW, d: lotD } = lotDef.LOT;
  const inset = lotDef.STOP_INSET;
  return {
    x: stopX + lotW / 2 - inset.x,
    z: stopZ + lotD / 2 - inset.z,
    stopX,
    stopZ,
    ry: 0,
    lotW,
    lotD,
  };
}

/** 終点転回場内のバス停位置。 */
export function terminusStopAnchor(lot, lotDef = {}) {
  if (!lot) return null;
  const inset = lotDef.STOP_INSET ?? { x: 1.8, z: 2.0 };
  return {
    x: lot.stopX ?? lot.x - (lot.lotW / 2 - inset.x),
    z: lot.stopZ ?? lot.z - (lot.lotD / 2 - inset.z),
    heading: lotDef.heading ?? Math.PI,
  };
}

/**
 * 停留所に対する地域共通の転回場ポール位置オーバーライドを解決する。
 * 路線コリドーから外れた転回場には適用しない。
 */
export function resolveTerminusStopOverride(path, stop, defs) {
  if (!stop || !defs?.TERMINUS_LOTS?.length) return null;
  for (const lotDef of defs.TERMINUS_LOTS) {
    if (lotDef.stopName !== stop.name || !lotDef.stopWorldPos) continue;
    if (!isNearRouteCorridor(path, lotDef.stopWorldPos.x, lotDef.stopWorldPos.z, lotDef.corridorRadiusM ?? 250)) {
      continue;
    }
    return terminusStopAnchor(terminusLotAnchor(lotDef), lotDef);
  }
  return null;
}

function buildTerminusLot(scene, path, lotDef, collisions) {
  const lot = terminusLotAnchor(lotDef);
  if (!lot) return null;
  if (!isNearRouteCorridor(path, lot.x, lot.z, lotDef.corridorRadiusM ?? 250)) return null;

  const { lotW, lotD } = lot;
  const g = new THREE.Group();
  g.position.set(lot.x, 0, lot.z);
  const pavement = new THREE.Mesh(
    new THREE.PlaneGeometry(lotW, lotD),
    mat(0x55585a),
  );
  pavement.userData.driveSurface = true;
  pavement.rotation.x = -Math.PI / 2;
  pavement.position.y = 0.035;
  g.add(pavement);

  const bays = lotDef.waitingBays;
  if (bays) {
    const row = new THREE.Group();
    row.position.set(bays.x - lot.x, 0, bays.z - lot.z);
    row.rotation.y = bays.rotationY;
    g.add(row);

    const material = new THREE.MeshBasicMaterial({ color: 0xe8e8e8 });
    const paint = (x, z, width, length) => {
      const line = new THREE.Mesh(new THREE.PlaneGeometry(width, length), material);
      line.userData.driveSurface = true;
      line.rotation.x = -Math.PI / 2;
      line.position.set(x, 0.048, z);
      row.add(line);
    };
    const rowWidth = bays.count * bays.width;
    for (let i = 0; i <= bays.count; i++) paint(i * bays.width - rowWidth / 2, 0, 0.15, bays.length);
    for (const end of [-1, 1]) paint(0, end * bays.length / 2, rowWidth, 0.15);

    const bus = makeParkedBus(collisions);
    bus.position.x = (bays.parkedIndex + 0.5) * bays.width - rowWidth / 2;
    bus.rotation.y = Math.PI;
    row.add(bus);
  }

  // 乗務員休憩所(白いプレハブ小屋)
  const shed = new THREE.Mesh(
    new THREE.BoxGeometry(2.6, 2.5, 4.0),
    mat(0xe8eae6),
  );
  shed.position.set(-lotW / 2 + 1.6, 1.25, lotD / 2 - 2.4);
  g.add(shed);

  // 東側の入口と西側の開口には、操舵中に車体が振り出す余地を確保する。
  const fenceMat = mat(0xb4b8b4);
  const entrySetback = 3.5;
  const westFront = 3.0, westBack = 7.0;
  for (const [w, d, x, z] of [
    [lotW, 0.3, 0, lotD / 2],
    [0.3, lotD - entrySetback, lotW / 2, entrySetback / 2],
    [0.3, westFront, -lotW / 2, -(lotD - westFront) / 2],
    [0.3, westBack, -lotW / 2, (lotD - westBack) / 2],
  ]) {
    const fence = new THREE.Mesh(new THREE.BoxGeometry(w, 1.4, d), fenceMat);
    fence.position.set(x, 0.7, z);
    g.add(fence);
  }

  scene.add(g);
  return { x: lot.x, z: lot.z, r: Math.max(lotW, lotD) / 2 + 6 };
}

/**
 * バス操車場(事務所・駐車区画・駐機バス・フェンス)を構築する。
 */
function buildMibuDepot(scene, path, def, collisions) {
  if (!def?.worldPos) return null;
  const { x, z, ry = 0 } = def.worldPos;
  if (!isNearRouteCorridor(path, x, z, def.corridorRadiusM ?? 350)) return null;

  const lotW = def.lotW ?? 40;
  const lotD = def.lotD ?? 37;
  const g = new THREE.Group();
  g.position.set(x, 0, z);
  g.rotation.y = ry;

  const pavement = new THREE.Mesh(
    new THREE.PlaneGeometry(lotW, lotD),
    mat(0x55585a),
  );
  pavement.userData.driveSurface = true;
  pavement.rotation.x = -Math.PI / 2;
  pavement.position.y = 0.035;
  g.add(pavement);

  // 1. 2階建て操車場事務所
  const officeW = 20.0;
  const officeH = 6.2;
  const officeD = 10.6;
  const officeX = 9.5;
  const officeZ = -12.4;
  const office = new THREE.Mesh(
    new THREE.BoxGeometry(officeW, officeH, officeD),
    mat(0xdcd7c6),
  );
  office.position.set(officeX, officeH / 2, officeZ);
  g.add(office);
  const officeRoof = new THREE.Mesh(
    new THREE.BoxGeometry(officeW + 0.5, 0.35, officeD + 0.5),
    mat(0xeceee8),
  );
  officeRoof.position.set(officeX, officeH + 0.17, officeZ);
  g.add(officeRoof);
  const officeRoofTrim = new THREE.Mesh(
    new THREE.BoxGeometry(officeW + 0.6, 0.16, officeD + 0.6),
    mat(0x4a4f55),
  );
  officeRoofTrim.position.set(officeX, officeH + 0.05, officeZ);
  g.add(officeRoofTrim);

  const winMat = mat(0x28323c);
  for (const wy of [1.8, 4.5]) {
    const winSE = new THREE.Mesh(new THREE.PlaneGeometry(16.5, 1.3), winMat);
    winSE.position.set(officeX, wy, officeZ + officeD / 2 + 0.03);
    g.add(winSE);
    const winNE = new THREE.Mesh(new THREE.PlaneGeometry(8.2, 1.3), winMat);
    winNE.rotation.y = Math.PI / 2;
    winNE.position.set(officeX + officeW / 2 + 0.03, wy, officeZ);
    g.add(winNE);
  }
  const canopy = new THREE.Mesh(
    new THREE.BoxGeometry(17.5, 0.18, 1.1),
    mat(0x3a3e42),
  );
  canopy.position.set(officeX, 2.95, officeZ + officeD / 2 + 0.55);
  g.add(canopy);
  const sign = new THREE.Mesh(
    new THREE.PlaneGeometry(7.2, 1.4),
    new THREE.MeshBasicMaterial({
      map: makeLabelTexture(def.label ?? "バス操車場"),
      side: THREE.DoubleSide,
    }),
  );
  sign.position.set(officeX, officeH + 1.0, officeZ + officeD / 2 + 0.05);
  g.add(sign);

  const lineMat = new THREE.MeshBasicMaterial({ color: 0xe8e8e8 });
  const addBayGroup = (bx, bz, bry) => {
    const grp = new THREE.Group();
    grp.position.set(bx, 0, bz);
    grp.rotation.y = bry;
    for (const side of [-1, 1]) {
      const stripe = new THREE.Mesh(new THREE.PlaneGeometry(0.14, 11.5), lineMat);
      stripe.userData.driveSurface = true;
      stripe.rotation.x = -Math.PI / 2;
      stripe.position.set(side * 1.9, 0.045, 0);
      grp.add(stripe);
    }
    const backLine = new THREE.Mesh(new THREE.PlaneGeometry(3.8, 0.14), lineMat);
    backLine.userData.driveSurface = true;
    backLine.rotation.x = -Math.PI / 2;
    backLine.position.set(0, 0.045, -5.75);
    grp.add(backLine);
    g.add(grp);
  };

  const seXs = [9.5, 5.7, 1.9, -1.9, -5.7, -9.5];
  for (let i = 0; i < seXs.length; i++) {
    const bx = seXs[i];
    addBayGroup(bx, 12.25, Math.PI);
    if (i >= 1) {
      const bus = makeParkedBus(collisions);
      bus.position.set(bx, 0, 12.25);
      bus.rotation.y = Math.PI;
      g.add(bus);
    }
  }

  const yellowMat = new THREE.MeshBasicMaterial({ color: 0xeab308 });
  for (let k = 0; k < 5; k++) {
    const bar = new THREE.Mesh(new THREE.PlaneGeometry(5.6, 0.25), yellowMat);
    bar.userData.driveSurface = true;
    bar.rotation.x = -Math.PI / 2;
    bar.rotation.z = Math.PI / 6;
    bar.position.set(15.5, 0.044, 11.0 + k * 1.45);
    g.add(bar);
  }

  for (const bx of [-3.8, -7.6, -11.4]) {
    addBayGroup(bx, -12.25, 0);
    const bus = makeParkedBus(collisions);
    bus.position.set(bx, 0, -12.25);
    bus.rotation.y = 0;
    g.add(bus);
  }

  const wallBaseMat = mat(0xb8b8b0);
  const fenceTopMat = mat(0x2d2420);
  for (const [fw, fd, fx, fz] of [
    [39.3, 0.35, -0.15, 18.35],
    [0.35, 36.7, -19.8, 0.0],
  ]) {
    const base = new THREE.Mesh(new THREE.BoxGeometry(fw, 0.7, fd), wallBaseMat);
    base.position.set(fx, 0.35, fz);
    g.add(base);
    const top = new THREE.Mesh(new THREE.BoxGeometry(fw, 0.9, fd * 0.7), fenceTopMat);
    top.position.set(fx, 1.15, fz);
    g.add(top);
  }

  scene.add(g);
  return def.officeExclusion ?? { x, z, r: 10 };
}

/** 路線コリドー周辺の地域ランドマークのみを配置し、建物生成の除外域リストを返す */
export function buildLandmarks(scene, path, options = {}) {
  const defs = options?.defs ?? {};
  const exclusions = [];
  if (defs.TOJI_POS && defs.TOJI_REFS) {
    exclusions.push(...buildToji(scene, path, defs, options.collisions));
  }
  const tower = buildKyotoTower(scene, path, defs.KYOTO_TOWER);
  if (tower) exclusions.push(tower);
  for (const lotDef of defs.TERMINUS_LOTS ?? []) {
    const lotExcl = buildTerminusLot(scene, path, lotDef, options.collisions);
    if (lotExcl) exclusions.push(lotExcl);
  }
  const depot = buildMibuDepot(scene, path, defs.MIBU_DEPOT, options.collisions);
  if (depot) exclusions.push(depot);
  return exclusions;
}

function rectPolygon2D(cx, cz, w, d, ry = 0) {
  const hw = w / 2;
  const hd = d / 2;
  const c = Math.cos(ry);
  const s = Math.sin(ry);
  return [
    [-hw, -hd],
    [hw, -hd],
    [hw, hd],
    [-hw, hd],
  ].map(([lx, lz]) => [cx + lx * c + lz * s, cz - lx * s + lz * c]);
}

/**
 * 路線コリドー内にある地域ランドマーク上のアスファルト舗装敷地（終点転回場・操車場）の2Dポリゴンを返す。
 */
export function collectLandmarkAsphaltPolygons(path, defs = {}) {
  const polys = [];
  for (const lotDef of defs?.TERMINUS_LOTS ?? []) {
    const lot = terminusLotAnchor(lotDef);
    if (!lot) continue;
    if (!isNearRouteCorridor(path, lot.x, lot.z, lotDef.corridorRadiusM ?? 250)) continue;
    polys.push(rectPolygon2D(lot.x, lot.z, lot.lotW, lot.lotD, lot.ry ?? 0));
  }
  const depot = defs?.MIBU_DEPOT;
  if (depot?.worldPos) {
    const { x, z, ry = 0 } = depot.worldPos;
    if (isNearRouteCorridor(path, x, z, depot.corridorRadiusM ?? 350)) {
      polys.push(rectPolygon2D(x, z, depot.lotW ?? 40, depot.lotD ?? 37, ry));
    }
  }
  return polys;
}
