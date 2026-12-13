import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { terrainHeightAtWorld } from "../world/declarative/continuousTerrain.js";
import { lambertize } from "../util/lambertize.js";
import { loadProps } from "../util/propsLib.js";

let stopsLibPromise = null;

/** bus-stops.glb (BusStopPole / BusStopShelter) を一度だけロードして共有する */
function loadBusStops() {
  stopsLibPromise ??= new Promise((resolve, reject) => {
    new GLTFLoader().load(
      "models/bus-stops.glb",
      (gltf) => {
        lambertize(gltf.scene);
        resolve(gltf.scene);
      },
      undefined,
      reject,
    );
  });
  return stopsLibPromise;
}

function makeCanvasTex(width, height, draw) {
  const cv = document.createElement("canvas");
  cv.width = width;
  cv.height = height;
  draw(cv.getContext("2d"), width, height);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.flipY = false;
  return tex;
}

/** 縦長白地の停留所名カプセル看板 (PoleSignBoard, approaching `-X` & `+X`) */
function makePoleVerticalSignTexture(name, nextName, operatorName = "京都市バス") {
  return makeCanvasTex(192, 512, (ctx, w, h) => {
    ctx.fillStyle = "#f3f4f0";
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = "#4a4e52";
    ctx.lineWidth = 6;
    ctx.strokeRect(4, 4, w - 8, h - 8);

    // 緑の市バスヘッダー
    ctx.fillStyle = "#1b7a43";
    ctx.fillRect(10, 14, w - 20, 48);
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 26px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(operatorName === "京都市バス" ? "市バス" : operatorName, w / 2, 38, w - 28);

    // 縦書き停留所名
    const chars = Array.from(name || "");
    const availH = h - 145;
    const step = chars.length > 0 ? Math.min(54, availH / chars.length) : 48;
    const fontSize = Math.round(Math.max(18, Math.min(38, step * 0.78)));
    const startY = 88 + (availH - step * (chars.length - 1)) * 0.42;
    const colX = nextName ? w * 0.42 : w * 0.5;
    ctx.fillStyle = "#16181a";
    ctx.font = `bold ${fontSize}px sans-serif`;
    chars.forEach((ch, idx) => {
      const cy = startY + idx * step;
      if (ch === "ー" || ch === "・") {
        ctx.save();
        ctx.translate(colX, cy);
        if (ch === "ー") ctx.rotate(Math.PI / 2);
        ctx.fillText(ch, 0, 0);
        ctx.restore();
      } else {
        ctx.fillText(ch, colX, cy);
      }
    });

    // 右側の次停留所矢印・表記
    if (nextName) {
      ctx.fillStyle = "#dc2626";
      ctx.font = "bold 24px sans-serif";
      ctx.fillText("↓", w * 0.78, 128);
      const nextChars = Array.from(nextName).slice(0, 6);
      const nStep = Math.min(24, 150 / Math.max(1, nextChars.length));
      ctx.fillStyle = "#2b3036";
      ctx.font = `bold ${Math.round(Math.max(13, nStep * 0.72))}px sans-serif`;
      nextChars.forEach((ch, idx) => {
        ctx.fillText(ch, w * 0.78, 162 + idx * nStep);
      });
    }

    // フッター帯
    ctx.fillStyle = "#e6e9e2";
    ctx.fillRect(12, h - 54, w - 24, 38);
    ctx.fillStyle = "#2b3036";
    ctx.font = "bold 16px sans-serif";
    ctx.fillText("KYOTO CITY BUS", w / 2, h - 35, w - 32);
  });
}

/** 道路正面向けコンパクト停留所名プレート (PoleSignFront, `+Z`) */
function makePoleFrontSignTexture(name, operatorName = "京都市バス") {
  return makeCanvasTex(256, 96, (ctx, w, h) => {
    ctx.fillStyle = "#f3f4f0";
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = "#1b7a43";
    ctx.fillRect(0, 0, w, 28);
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 16px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(operatorName, w / 2, 14, w - 16);
    ctx.fillStyle = "#141618";
    const size = name.length > 9 ? 21 : 27;
    ctx.font = `bold ${size}px sans-serif`;
    ctx.fillText(name, w / 2, 62, w - 18);
  });
}

/** 京都モデル上屋・ヘッダー看板 (`direction`: 歩道側 "left" ◀ / 車道側 "right" ▶) */
function makeShelterMainSignTexture(name, nextName, operatorName = "京都市バス", direction = "left") {
  return makeCanvasTex(512, 256, (ctx, w, h) => {
    ctx.fillStyle = "#23201e";
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = "#46403c";
    ctx.lineWidth = 6;
    ctx.strokeRect(4, 4, w - 8, h - 8);

    // 緑の市バス角バッジ
    ctx.fillStyle = "#1b7a43";
    ctx.fillRect(w * 0.42, 18, 64, 50);
    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = "bold 20px sans-serif";
    ctx.fillText(operatorName === "京都市バス" ? "市" : operatorName.slice(0, 2), w * 0.42 + 32, 34);
    ctx.font = "bold 16px sans-serif";
    ctx.fillText(operatorName === "京都市バス" ? "バス" : "BUS", w * 0.42 + 32, 56);

    // 白地の「のりば / BUS STOP」プレート
    ctx.fillStyle = "#f4f5f2";
    ctx.fillRect(26, 78, 96, 62);
    ctx.fillStyle = "#1e1c1a";
    ctx.font = "bold 22px sans-serif";
    ctx.fillText("のりば", 74, 100);
    ctx.font = "bold 15px sans-serif";
    ctx.fillText("BUS STOP", 74, 124);

    // 停留所名
    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "left";
    const titleSize = name.length > 9 ? 30 : name.length > 6 ? 38 : 44;
    ctx.font = `bold ${titleSize}px sans-serif`;
    ctx.fillText(name, 142, 108, w - 166);

    // 京都ライン細帯
    ctx.fillStyle = "#d18a9e";
    ctx.fillRect(26, 152, w - 52, 8);

    // 次停留所表示
    if (nextName) {
      ctx.fillStyle = "#f5f5f4";
      ctx.font = "bold 26px sans-serif";
      if (direction === "right") {
        ctx.textAlign = "right";
        ctx.fillText(`${nextName} ▶`, w - 28, 198, w - 56);
      } else {
        ctx.textAlign = "left";
        ctx.fillText(`◀ ${nextName}`, 28, 198, w - 56);
      }
    }
  });
}

/** 京都モデル上屋・道路沿い屋根上ブレード看板 (ShelterSignBlade, `+-X`) */
function makeShelterBladeSignTexture(name, operatorName = "京都市バス") {
  return makeCanvasTex(512, 128, (ctx, w, h) => {
    ctx.fillStyle = "#23201e";
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = "#46403c";
    ctx.lineWidth = 6;
    ctx.strokeRect(4, 4, w - 8, h - 8);

    ctx.fillStyle = "#1b7a43";
    ctx.fillRect(24, 20, 74, 88);
    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = "bold 28px sans-serif";
    ctx.fillText(operatorName === "京都市バス" ? "市" : operatorName.slice(0, 2), 61, 48);
    ctx.font = "bold 20px sans-serif";
    ctx.fillText(operatorName === "京都市バス" ? "バス" : "BUS", 61, 82);

    ctx.textAlign = "center";
    const size = name.length > 9 ? 34 : name.length > 6 ? 42 : 52;
    ctx.font = `bold ${size}px sans-serif`;
    ctx.fillText(name, 298, 66, w - 134);
  });
}

const paxColors = [0x546a7b, 0x7b5a4e, 0x4e6a52, 0x6a5a7b, 0x3d5a80, 0x8a6d3b];

function addStopFrame(group, x, z, tx, tz, baseY) {
  const nx = -tz, nz = tx;
  const halfWidth = 1.3;
  const halfLength = 6;
  const lineHalf = 0.07;
  const positions = [];
  const indices = [];
  const addBar = (l0, a0, l1, a1) => {
    const dx = nx * (l1 - l0) + tx * (a1 - a0);
    const dz = nz * (l1 - l0) + tz * (a1 - a0);
    const len = Math.hypot(dx, dz) || 1;
    const px = -dz / len, pz = dx / len;
    const cx0 = x + nx * l0 + tx * a0, cz0 = z + nz * l0 + tz * a0;
    const cx1 = x + nx * l1 + tx * a1, cz1 = z + nz * l1 + tz * a1;
    const base = positions.length / 3;
    const y = baseY + 0.055;
    positions.push(
      cx0 - px * lineHalf, y, cz0 - pz * lineHalf,
      cx0 + px * lineHalf, y, cz0 + pz * lineHalf,
      cx1 + px * lineHalf, y, cz1 + pz * lineHalf,
      cx1 - px * lineHalf, y, cz1 - pz * lineHalf,
    );
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };
  addBar(-halfWidth, -halfLength, halfWidth, -halfLength);
  addBar(halfWidth, -halfLength, halfWidth, halfLength);
  addBar(halfWidth, halfLength, -halfWidth, halfLength);
  addBar(-halfWidth, halfLength, -halfWidth, -halfLength);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  const frame = new THREE.Mesh(
    geometry,
    new THREE.MeshBasicMaterial({
      color: 0xf4f4f0,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    }),
  );
  frame.name = "bus-stop-frame";
  group.add(frame);
}

/**
 * 停留所(Blender製 標柱/京都モデル上屋・停止枠・待ち客)を生成
 * 返り値: { setWaiting(i, n), spawnAlighting(i), updateWalkers(dt), clearWalkers() }
 */
export function buildStops(scene, path, stops, options = {}) {
  const {
    elevationAt = () => 0,
    operatorName = "京都市バス",
    resolveStopOverride = null,
    collisions,
  } = options;
  const group = new THREE.Group();
  scene.add(group);
  const waiting = []; // i -> { at, hasShelter, baseY, meshes, face }

  // 待ち客(Blender製の人物モデル。服の色は PaxBody マテリアル差し替え)
  const paxMats = paxColors.map(
    (c) => new THREE.MeshLambertMaterial({ color: c }),
  );
  function makeWaitingPax(colorIdx, heading, k) {
    const holder = new THREE.Group();
    loadProps().then((lib) => {
      // Passengers can board or be cleared before the model finishes loading.
      if (!holder.parent) return;
      const fig = lib.getObjectByName("Passenger").clone(true);
      fig.position.set(0, 0, 0);
      fig.traverse((o) => {
        if (o.isMesh && o.material.name === "PaxBody")
          o.material = paxMats[colorIdx];
      });
      holder.add(fig);
      holder.userData.removeCollider = collisions?.addMovingBox(holder, {
        halfLength: 0.18, halfWidth: 0.32, height: 1.63,
      });
    });
    holder.rotation.y = heading + (((k * 53) % 7) - 3) * 0.14; // 道路向き+ばらつき
    holder.scale.setScalar(0.92 + ((k * 37) % 5) * 0.035); // 身長ばらつき
    return holder;
  }

  function removePassenger(holder) {
    holder.userData.removeCollider?.();
    group.remove(holder);
  }

  stops.forEach((stop, i) => {
    const terminal = resolveStopOverride ? resolveStopOverride(stop) : null;
    // The stopping pose is the single source for the stop marker, pole,
    // shelter and frame. OSM platform coordinates are metadata only.
    const pose = stop.pose ?? {};
    const HW = 1.5;
    const [px, pz] = pose.x != null
      ? [pose.x, pose.z]
      : (terminal ? [terminal.x, terminal.z] : path.getPoint(stop.s));
    const [tx, tz] = pose.heading != null
      ? [Math.sin(pose.heading), Math.cos(pose.heading)]
      : (terminal
        ? [Math.sin(terminal.heading), Math.cos(terminal.heading)]
        : path.getTangent(stop.s));
    const nx = -tz,
      nz = tx; // lateral 正方向(右)
    const side = stop.anchor?.side ?? -1;
    const poleX = stop.anchor?.x ?? terminal?.x ?? px + nx * side * (HW + 0.9);
    const poleZ = stop.anchor?.z ?? terminal?.z ?? pz + nz * side * (HW + 0.9);
    const baseY = terminal
      ? terrainHeightAtWorld(poleX, poleZ)
      : (pose.y ?? elevationAt(stop.s));
    const [framePx, framePz] = stop.frame?.length === 4
      ? stop.frame[0].map((v, i) => (v + stop.frame[2][i]) / 2)
      : [px, pz];
    const face = Math.atan2(-side * nx, -side * nz); // +Z_local が車道側を向く Y 回転
    const cosF = Math.cos(face),
      sinF = Math.sin(face);
    const localToWorld = (xLocal, zLocal) => [
      poleX + xLocal * cosF + zLocal * sinF,
      poleZ - xLocal * sinF + zLocal * cosF,
    ];

    const hasShelter = Boolean(stop.shelter);
    const nextName = stops[i + 1]?.name ?? null;
    const stopHolder = new THREE.Group();
    stopHolder.name = `bus-stop:${i}:${stop.name}`;
    stopHolder.position.set(poleX, baseY, poleZ);
    stopHolder.rotation.y = face;
    group.add(stopHolder);

    loadBusStops().then((lib) => {
      const src = lib.getObjectByName(hasShelter ? "BusStopShelter" : "BusStopPole");
      if (!src) return;
      const node = src.clone(true);
      node.position.set(0, 0, 0);
      node.rotation.set(0, 0, 0);

      const signSwaps = hasShelter
        ? new Map([
            [
              "ShelterSignMain",
              (() => {
                const tex = makeShelterMainSignTexture(stop.name, nextName, operatorName, "left");
                return new THREE.MeshLambertMaterial({
                  map: tex,
                  emissive: 0x333333,
                  emissiveMap: tex,
                });
              })(),
            ],
            [
              "ShelterSignRoad",
              (() => {
                const tex = makeShelterMainSignTexture(stop.name, nextName, operatorName, "right");
                return new THREE.MeshLambertMaterial({
                  map: tex,
                  emissive: 0x333333,
                  emissiveMap: tex,
                });
              })(),
            ],
            [
              "ShelterSignBlade",
              (() => {
                const tex = makeShelterBladeSignTexture(stop.name, operatorName);
                return new THREE.MeshLambertMaterial({
                  map: tex,
                  emissive: 0x333333,
                  emissiveMap: tex,
                });
              })(),
            ],
          ])
        : new Map([
            [
              "PoleSignBoard",
              new THREE.MeshLambertMaterial({
                map: makePoleVerticalSignTexture(stop.name, nextName, operatorName),
              }),
            ],
            [
              "PoleSignFront",
              new THREE.MeshLambertMaterial({
                map: makePoleFrontSignTexture(stop.name, operatorName),
              }),
            ],
          ]);

      const swapMat = (m) => signSwaps.get(m?.name) ?? m;
      node.traverse((o) => {
        if (!o.isMesh) return;
        o.material = Array.isArray(o.material)
          ? o.material.map(swapMat)
          : swapMat(o.material);
      });
      stopHolder.add(node);
      collisions?.addStaticObject(stopHolder);
    });

    addStopFrame(group, framePx, framePz, tx, tz, pose.y ?? baseY);

    waiting.push({
      at: localToWorld,
      hasShelter,
      baseY,
      meshes: [],
      face,
    });
  });

  // ---- 降車客(ドア付近に現れ、バス停から歩いて離れていく) ----
  const walkers = []; // {mesh, vx, vz, life}
  const WALK_SPEED = 1.15; // [m/s]
  const WALK_LIFE = 6; // 消えるまでの秒数

  return {
    getWaitingCounts() { return waiting.map((stop) => stop.meshes.length); },
    /** 待ち客を n 人表示 */
    setWaiting(i, n) {
      const w = waiting[i];
      while (w.meshes.length > n) removePassenger(w.meshes.pop());
      while (w.meshes.length < n) {
        const k = w.meshes.length;
        const m = makeWaitingPax(
          (i * 3 + k) % paxMats.length,
          w.face,
          i * 7 + k,
        );
        const [x, z] = w.hasShelter
          ? w.at(-0.45 - (k % 3) * 0.72, -1.08 - Math.floor(k / 3) * 0.30)
          : w.at(-0.65 - Math.floor(k / 2) * 0.65, -0.50 - (k % 2) * 0.42);
        m.position.set(x, w.baseY ?? 0, z);
        group.add(m);
        w.meshes.push(m);
      }
    },
    /** 降車客を1人スポーンし、道路から離れる向きへ歩かせる */
    spawnAlighting(i) {
      const w = waiting[i];
      if (!w) return;
      const along = (Math.random() - 0.5) * 2.2;
      const [x, z] = w.hasShelter
        ? w.at(0.75 + (Math.random() - 0.5) * 0.6, -0.65)
        : w.at(along, -0.25);
      const awayAngle = w.face + Math.PI + (Math.random() - 0.5) * 0.7; // 車道と反対向き+ばらつき
      const holder = makeWaitingPax(
        (Math.random() * paxColors.length) | 0,
        awayAngle,
        Math.floor(Math.random() * 1000),
      );
      holder.rotation.y = awayAngle;
      holder.position.set(x, w.baseY ?? 0, z);
      group.add(holder);
      walkers.push({
        mesh: holder,
        vx: Math.sin(awayAngle) * WALK_SPEED,
        vz: Math.cos(awayAngle) * WALK_SPEED,
        life: WALK_LIFE,
      });
    },
    /** 降車客の徒歩アニメーションを進める(毎フレーム呼ぶ) */
    updateWalkers(dt) {
      for (let k = walkers.length - 1; k >= 0; k--) {
        const w = walkers[k];
        w.mesh.position.x += w.vx * dt;
        w.mesh.position.z += w.vz * dt;
        w.life -= dt;
        if (w.life <= 0) {
          removePassenger(w.mesh);
          walkers.splice(k, 1);
        }
      }
    },
    /** 再乗務時に残存する降車歩行者メッシュを全て除去する */
    clearWalkers() {
      while (walkers.length > 0) {
        const w = walkers.pop();
        removePassenger(w.mesh);
      }
    },
  };
}
