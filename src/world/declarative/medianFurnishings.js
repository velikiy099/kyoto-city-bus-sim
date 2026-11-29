import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { lambertize } from "../../util/lambertize.js";

const loader = new GLTFLoader();
let assetsPromise = null;

function loadMedianAssets() {
  assetsPromise ??= Promise.all(
    ["models/median-props.glb", "models/trees.glb"].map(
      (url) =>
        new Promise((resolve, reject) => {
          loader.load(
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
  return assetsPromise;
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
    inst.frustumCulled = false;
    for (let i = 0; i < transforms.length; i++) {
      const tr = transforms[i];
      dummy.position.set(tr.x, tr.y, tr.z);
      dummy.rotation.set(0, tr.ry ?? 0, 0);
      dummy.scale.set(tr.sx ?? 1, tr.sy ?? 1, tr.sz ?? 1);
      dummy.updateMatrix();
      instMat.multiplyMatrices(dummy.matrix, childLocal);
      inst.setMatrixAt(i, instMat);
    }
    inst.instanceMatrix.needsUpdate = true;
    parent.add(inst);
  });
}

function buildMedianPolyline(rows) {
  if (!rows || rows.length < 2) return null;
  const pts = [];
  let totalLen = 0;
  let wSum = 0;
  let xSum = 0;
  for (let i = 0; i < rows.length; i++) {
    const [a, b] = rows[i];
    const x = (a[0] + b[0]) * 0.5;
    const y = (a[1] + b[1]) * 0.5;
    const z = (a[2] + b[2]) * 0.5;
    const w = Math.hypot(b[0] - a[0], b[2] - a[2]);
    if (i > 0) {
      const prev = pts[i - 1];
      totalLen += Math.hypot(x - prev.x, z - prev.z);
    }
    pts.push({ x, y, z, w, s: totalLen });
    wSum += w;
    xSum += x;
  }
  return {
    pts,
    totalLen,
    avgW: wSum / rows.length,
    avgX: xSum / rows.length,
  };
}

function samplePolylineAt(line, sTarget) {
  const { pts, totalLen } = line;
  const s = Math.max(0, Math.min(totalLen, sTarget));
  let idx = 0;
  while (idx < pts.length - 2 && pts[idx + 1].s < s) idx++;
  const p0 = pts[idx];
  const p1 = pts[idx + 1];
  const span = Math.max(1e-4, p1.s - p0.s);
  const t = Math.max(0, Math.min(1, (s - p0.s) / span));
  const dx = p1.x - p0.x;
  const dz = p1.z - p0.z;
  const hLen = Math.hypot(dx, dz) || 1;
  const tx = dx / hLen;
  const tz = dz / hLen;
  return {
    x: p0.x + dx * t,
    y: p0.y + (p1.y - p0.y) * t,
    z: p0.z + dz * t,
    w: p0.w + (p1.w - p0.w) * t,
    tx,
    tz,
    yaw: Math.atan2(tx, tz),
  };
}

function collectSignalPoles(network) {
  const poles = [];
  for (const sig of network?.signals ?? []) {
    if (Number.isFinite(sig.x) && Number.isFinite(sig.z)) {
      poles.push([sig.x, sig.z]);
    }
    for (const head of sig.heads ?? []) {
      const p = head.pole ?? head.pos;
      if (Array.isArray(p) && p.length >= 2) {
        poles.push([p[0], p[p.length === 3 ? 2 : 1]]);
      }
    }
  }
  return poles;
}

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

function medianStyleInfo(median, line) {
  const name = median.name ?? "";
  const isNarrowFlush =
    (name === "御池通" && line.avgW < 1.35) ||
    (name === "京阪国道" && line.avgW < 0.85);
  return {
    name,
    curbH: isNarrowFlush ? 0.06 : 0.18,
    isNarrowFlush,
  };
}

export function createMedianFurnishingsGroup(network) {
  const group = new THREE.Group();
  group.name = "osm-median-furnishings";
  if (typeof window === "undefined") return group;

  const medians = network?.overlays?.roads?.medians ?? [];
  if (!medians.length) return group;

  const signalPoles = collectSignalPoles(network);
  const nearSignal = (x, z) =>
    signalPoles.some(([sx, sz]) => (sx - x) ** 2 + (sz - z) ** 2 < 7.5 ** 2);

  const queues = {
    MedianLightBrownDual: [],
    MedianLightSilverDual: [],
    MedianFenceBrown: [],
    MedianGuardrailSilver: [],
    MedianHedge: [],
    MedianDelineatorOrange: [],
    MedianDelineatorGreen: [],
    MedianNoseZebra: [],
    MedianSignKeepLeft: [],
    TreeKeyaki: [],
    TreeGinkgo: [],
    Shrub: [],
  };

  const pushTiled = (key, line, sFrom, sTo, curbH, sxFn, sy = 1, latOff = 0) => {
    const span = sTo - sFrom;
    if (span < 1.2) return;
    const count = Math.max(1, Math.round(span / 2.0));
    const step = span / count;
    const sz = step / 2.0;
    for (let i = 0; i < count; i++) {
      const sp = samplePolylineAt(line, sFrom + (i + 0.5) * step);
      const lx = sp.tz * latOff;
      const lz = -sp.tx * latOff;
      queues[key].push({
        x: sp.x + lx,
        y: sp.y + curbH,
        z: sp.z + lz,
        ry: sp.yaw,
        sx: typeof sxFn === "function" ? sxFn(sp.w) : sxFn,
        sy,
        sz,
      });
    }
  };

  const pushLightRuns = (key, line, curbH, spacing, insetEnd, phaseOffset = 0) => {
    if (line.totalLen < insetEnd * 2.1) {
      if (line.totalLen >= 10) {
        const sp = samplePolylineAt(line, line.totalLen * 0.5);
        if (!nearSignal(sp.x, sp.z)) {
          queues[key].push({ x: sp.x, y: sp.y + curbH, z: sp.z, ry: sp.yaw, sx: 1, sy: 1, sz: 1 });
        }
      }
      return;
    }
    const usable = line.totalLen - insetEnd * 2;
    const count = Math.max(1, Math.floor(usable / spacing) + 1);
    const step = count > 1 ? usable / (count - 1) : 0;
    for (let i = 0; i < count; i++) {
      const s = clamp(insetEnd + i * step + phaseOffset, insetEnd * 0.6, line.totalLen - insetEnd * 0.6);
      const sp = samplePolylineAt(line, s);
      if (nearSignal(sp.x, sp.z)) continue;
      queues[key].push({ x: sp.x, y: sp.y + curbH, z: sp.z, ry: sp.yaw, sx: 1, sy: 1, sz: 1 });
    }
  };

  let treeIdx = 0;
  const pushTrees = (line, curbH, spacing, insetEnd, minScale, maxScale, minWidth = 2.0) => {
    if (line.totalLen < insetEnd * 2 + 2) return;
    const usable = line.totalLen - insetEnd * 2;
    const count = Math.max(1, Math.floor(usable / spacing) + 1);
    const step = count > 1 ? usable / (count - 1) : 0;
    for (let i = 0; i < count; i++) {
      const s = insetEnd + (count > 1 ? i * step : usable * 0.5);
      const sp = samplePolylineAt(line, s);
      if (sp.w < minWidth) continue;
      const species = (treeIdx++ & 1) === 0 ? "TreeKeyaki" : "TreeGinkgo";
      const sc = minScale + (((treeIdx * 37) % 10) / 10) * (maxScale - minScale);
      queues[species].push({
        x: sp.x,
        y: sp.y + curbH - 0.02,
        z: sp.z,
        ry: ((treeIdx * 1.73) % (Math.PI * 2)),
        sx: sc,
        sy: sc,
        sz: sc,
      });
    }
  };

  for (const median of medians) {
    const line = buildMedianPolyline(median.rows);
    if (!line || line.totalLen < 2.0) continue;
    const { name, curbH, isNarrowFlush } = medianStyleInfo(median, line);

    if (name === "五条通") {
      // Both hazard noses ringed by 3 orange delineators
      for (const sNose of [0.65, line.totalLen - 0.65]) {
        const sp = samplePolylineAt(line, sNose);
        for (const f of [-0.30, 0, 0.30]) {
          const lat = f * sp.w;
          queues.MedianDelineatorOrange.push({
            x: sp.x + sp.tz * lat,
            y: sp.y + curbH,
            z: sp.z - sp.tx * lat,
            ry: sp.yaw,
            sx: 1,
            sy: 1,
            sz: 1,
          });
        }
      }
      // Double-row tall box-trimmed hedges + deciduous median trees + dark-brown dual streetlights
      for (const side of [-1, 1]) {
        pushTiled("MedianHedge", line, 3.5, line.totalLen - 3.5, curbH, (w) => clamp(w * 0.14, 1.0, 1.55), 1.08, side * Math.min(2.2, line.avgW * 0.24));
      }
      pushTrees(line, curbH, 18.0, 9.0, 0.92, 1.08, 4.0);
      pushLightRuns("MedianLightBrownDual", line, curbH, 32.0, 4.2);
    } else if (name === "九条通り") {
      if (line.avgX >= 100) {
        // East / Toji South Gate to Kujo-Omiya: low shrubs where wider, brown fence where narrower, silver dual lights
        if (line.avgW >= 2.3) {
          pushTiled("MedianHedge", line, 2.5, line.totalLen - 2.5, curbH, (w) => clamp((w - 0.9) / 1.2, 0.55, 1.35), 0.65);
        } else {
          pushTiled("MedianFenceBrown", line, 2.0, line.totalLen - 2.0, curbH, 1.0, 1.0);
        }
      } else {
        // West / Rajomon: continuous dark-brown pedestrian guardrail fence + zebra & orange nose posts
        pushTiled("MedianFenceBrown", line, 2.0, line.totalLen - 2.0, curbH, 1.0, 1.0);
        if (line.totalLen >= 5.0) {
          for (const sZ of [1.5, line.totalLen - 1.5]) {
            const sp = samplePolylineAt(line, sZ);
            queues.MedianNoseZebra.push({ x: sp.x, y: sp.y + curbH, z: sp.z, ry: sp.yaw, sx: 1, sy: 1, sz: 1 });
          }
        }
      }
      pushLightRuns("MedianLightSilverDual", line, curbH, 34.0, 6.0);
      for (const sTip of [0.8, line.totalLen - 0.8]) {
        if (line.totalLen < 3.0 && sTip > line.totalLen * 0.5) continue;
        const sp = samplePolylineAt(line, sTip);
        queues.MedianDelineatorOrange.push({ x: sp.x, y: sp.y + curbH, z: sp.z, ry: sp.yaw, sx: 1, sy: 1, sz: 1 });
      }
    } else if (name === "御池通") {
      if (isNarrowFlush) {
        // Directly in front of Nijo Station West Exit: green flexible delineators every ~3.5m
        const count = Math.max(2, Math.floor((line.totalLen - 2.0) / 3.5) + 1);
        const step = (line.totalLen - 2.0) / Math.max(1, count - 1);
        for (let i = 0; i < count; i++) {
          const sp = samplePolylineAt(line, 1.0 + i * step);
          queues.MedianDelineatorGreen.push({ x: sp.x, y: sp.y + curbH, z: sp.z, ry: sp.yaw, sx: 1, sy: 1, sz: 1 });
        }
      } else {
        // Wider raised median west toward Shichihonmatsu: box-trimmed hedges + dark-brown dual lights + orange nose posts
        pushTiled("MedianHedge", line, 2.5, line.totalLen - 2.5, curbH, (w) => clamp((w - 0.65) / 1.2, 0.6, 1.2), 0.95);
        pushLightRuns("MedianLightBrownDual", line, curbH, 32.0, 5.0);
        for (const sTip of [0.8, line.totalLen - 0.8]) {
          const sp = samplePolylineAt(line, sTip);
          queues.MedianDelineatorOrange.push({ x: sp.x, y: sp.y + curbH, z: sp.z, ry: sp.yaw, sx: 1, sy: 1, sz: 1 });
        }
      }
    } else if (name === "久世橋通") {
      // Grassy top + sparse shrubs + median deciduous trees + silver lights + orange tip + zebra nose bollard
      if (line.totalLen >= 10) {
        for (let s = 4.5; s <= line.totalLen - 4.5; s += 8.5) {
          const sp = samplePolylineAt(line, s);
          queues.Shrub.push({ x: sp.x, y: sp.y + curbH - 0.02, z: sp.z, ry: s * 0.9, sx: 0.65, sy: 0.65, sz: 0.65 });
        }
      }
      pushTrees(line, curbH, 22.0, 9.0, 0.78, 0.90, 2.0);
      pushLightRuns("MedianLightSilverDual", line, curbH, 34.0, 6.5, 9.0);
      for (const sTip of [0.6, line.totalLen - 0.6]) {
        const sp = samplePolylineAt(line, sTip);
        queues.MedianDelineatorOrange.push({ x: sp.x, y: sp.y + curbH, z: sp.z, ry: sp.yaw, sx: 1, sy: 1, sz: 1 });
      }
      if (line.totalLen >= 5.0) {
        for (const sZ of [1.8, line.totalLen - 1.8]) {
          const sp = samplePolylineAt(line, sZ);
          queues.MedianNoseZebra.push({ x: sp.x, y: sp.y + curbH, z: sp.z, ry: sp.yaw, sx: 1, sy: 1, sz: 1 });
        }
      }
    } else if (name === "京阪国道" || name === "南インター竹田線") {
      if (isNarrowFlush) {
        const count = Math.max(2, Math.floor((line.totalLen - 2.0) / 4.5) + 1);
        const step = (line.totalLen - 2.0) / Math.max(1, count - 1);
        for (let i = 0; i < count; i++) {
          const sp = samplePolylineAt(line, 1.0 + i * step);
          queues.MedianDelineatorOrange.push({ x: sp.x, y: sp.y + curbH, z: sp.z, ry: sp.yaw, sx: 1, sy: 1, sz: 1 });
        }
      } else {
        // Divided highway: silver W-beam guardrail + tall silver dual lights + orange tip & keep-left sign at noses
        pushTiled("MedianGuardrailSilver", line, 3.0, line.totalLen - 3.0, curbH, 1.0, 1.0);
        pushLightRuns("MedianLightSilverDual", line, curbH, 36.0, 6.0);
        for (const [sDel, sSign, outwardFlip] of [
          [0.7, 2.0, Math.PI],
          [line.totalLen - 0.7, line.totalLen - 2.0, 0],
        ]) {
          if (line.totalLen < 5.0 && outwardFlip === 0) continue;
          const spD = samplePolylineAt(line, sDel);
          queues.MedianDelineatorOrange.push({ x: spD.x, y: spD.y + curbH, z: spD.z, ry: spD.yaw, sx: 1, sy: 1, sz: 1 });
          const spS = samplePolylineAt(line, sSign);
          queues.MedianSignKeepLeft.push({ x: spS.x, y: spS.y + curbH, z: spS.z, ry: spS.yaw + outwardFlip, sx: 1, sy: 1, sz: 1 });
        }
      }
    }
  }

  loadMedianAssets().then(([propsLib, treesLib]) => {
    for (const [key, list] of Object.entries(queues)) {
      if (!list.length) continue;
      const lib = key === "TreeKeyaki" || key === "TreeGinkgo" || key === "Shrub" ? treesLib : propsLib;
      addInstancedTemplate(group, lib.getObjectByName(key), list);
    }
  });

  return group;
}
