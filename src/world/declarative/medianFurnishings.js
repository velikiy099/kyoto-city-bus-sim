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
  const MEDIAN_CHUNK_SIZE = 400;
  const chunks = new Map();
  for (const tr of transforms) {
    const key = `${Math.floor(tr.x / MEDIAN_CHUNK_SIZE)},${Math.floor(tr.z / MEDIAN_CHUNK_SIZE)}`;
    let list = chunks.get(key);
    if (!list) {
      list = [];
      chunks.set(key, list);
    }
    list.push(tr);
  }

  templateRoot.updateWorldMatrix(true, true);
  const invRoot = new THREE.Matrix4().copy(templateRoot.matrixWorld).invert();
  const childLocal = new THREE.Matrix4();
  const instMat = new THREE.Matrix4();
  const dummy = new THREE.Object3D();

  templateRoot.traverse((obj) => {
    if (!obj.isMesh) return;
    childLocal.multiplyMatrices(invRoot, obj.matrixWorld);
    for (const cellTransforms of chunks.values()) {
      const inst = new THREE.InstancedMesh(obj.geometry, obj.material, cellTransforms.length);
      for (let i = 0; i < cellTransforms.length; i++) {
        const tr = cellTransforms[i];
        dummy.position.set(tr.x, tr.y, tr.z);
        dummy.rotation.set(0, tr.ry ?? 0, 0);
        dummy.scale.set(tr.sx ?? 1, tr.sy ?? 1, tr.sz ?? 1);
        dummy.updateMatrix();
        instMat.multiplyMatrices(dummy.matrix, childLocal);
        inst.setMatrixAt(i, instMat);
      }
      inst.instanceMatrix.needsUpdate = true;
      inst.computeBoundingSphere();
      parent.add(inst);
    }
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

const DEFAULT_MEDIAN_STYLE = {
  curbH: 0.18,
  isNarrowFlush: false,
  grassTop: false,
  hasHazardNoses: false,
  noseHazardLengthM: 3.6,
  furnishing: null,
};

function medianMatchesRule(medianName, avgW, avgX, match = {}) {
  if (match.name !== undefined && medianName !== match.name) return false;
  if (Array.isArray(match.names) && !match.names.includes(medianName)) return false;
  if (Number.isFinite(match.minAvgW) && !(avgW >= match.minAvgW)) return false;
  if (Number.isFinite(match.maxAvgW) && !(avgW < match.maxAvgW)) return false;
  if (Number.isFinite(match.minAvgX) && !(avgX >= match.minAvgX)) return false;
  if (Number.isFinite(match.maxAvgX) && !(avgX < match.maxAvgX)) return false;
  return true;
}

export function resolveMedianStyle(median, metrics, medianDefs = null) {
  const defaults = { ...DEFAULT_MEDIAN_STYLE, ...(medianDefs?.defaults ?? {}) };
  const medianName = median?.name ?? "";
  const avgW = metrics?.avgW ?? 0;
  const avgX = metrics?.avgX ?? 0;
  for (const rule of medianDefs?.rules ?? []) {
    if (medianMatchesRule(medianName, avgW, avgX, rule.match)) {
      return { ...defaults, ...(rule.style ?? {}), ruleId: rule.id ?? null };
    }
  }
  return { ...defaults, ruleId: null };
}

export function createMedianFurnishingsGroup(network, medianDefs = null, collisions = null) {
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
    if (span < 1.2 || !queues[key]) return;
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
    if (!queues[key]) return;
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
        ry: (treeIdx * 1.73) % (Math.PI * 2),
        sx: sc,
        sy: sc,
        sz: sc,
      });
    }
  };

  for (const median of medians) {
    const line = buildMedianPolyline(median.rows);
    if (!line || line.totalLen < 2.0) continue;
    const style = resolveMedianStyle(median, line, medianDefs);
    const curbH = style.curbH ?? 0.18;
    const f = style.furnishing;
    if (!f) continue;

    if (f.noseDelineators) {
      const { model, inset = 0.65, lateralFracs = [0] } = f.noseDelineators;
      for (const sNose of [inset, line.totalLen - inset]) {
        const sp = samplePolylineAt(line, sNose);
        for (const frac of lateralFracs) {
          const lat = frac * sp.w;
          queues[model]?.push({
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
    }

    if (f.doubleHedge) {
      const h = f.doubleHedge;
      const inset = h.inset ?? 3.5;
      const latDist = Math.min(h.lateralOffsetMax ?? 2.2, line.avgW * (h.lateralWidthFactor ?? 0.24));
      const sxFn = (w) => clamp(w * (h.widthFactor ?? 0.14), h.minScaleX ?? 1.0, h.maxScaleX ?? 1.55);
      for (const side of [-1, 1]) {
        pushTiled(h.model, line, inset, line.totalLen - inset, curbH, sxFn, h.scaleY ?? 1.08, side * latDist);
      }
    }

    if (f.centerTile) {
      const c = f.centerTile;
      const inset = c.inset ?? 2.0;
      const sxFn = Number.isFinite(c.widthDiv)
        ? (w) => clamp((w - (c.widthMinus ?? 0)) / c.widthDiv, c.minScaleX ?? 0.55, c.maxScaleX ?? 1.35)
        : (c.scaleX ?? 1.0);
      pushTiled(c.model, line, inset, line.totalLen - inset, curbH, sxFn, c.scaleY ?? 1.0);
    }

    if (f.shrubLine && line.totalLen >= (f.shrubLine.minLen ?? 10.0)) {
      const sh = f.shrubLine;
      const inset = sh.inset ?? 4.5;
      const sc = sh.scale ?? 0.65;
      for (let s = inset; s <= line.totalLen - inset; s += sh.spacing ?? 8.5) {
        const sp = samplePolylineAt(line, s);
        queues[sh.model]?.push({
          x: sp.x,
          y: sp.y + curbH - 0.02,
          z: sp.z,
          ry: s * 0.9,
          sx: sc,
          sy: sc,
          sz: sc,
        });
      }
    }

    if (f.delineatorLine) {
      const dl = f.delineatorLine;
      const inset = dl.inset ?? 1.0;
      const count = Math.max(2, Math.floor((line.totalLen - inset * 2) / (dl.spacing ?? 4.0)) + 1);
      const step = (line.totalLen - inset * 2) / Math.max(1, count - 1);
      for (let i = 0; i < count; i++) {
        const sp = samplePolylineAt(line, inset + i * step);
        queues[dl.model]?.push({ x: sp.x, y: sp.y + curbH, z: sp.z, ry: sp.yaw, sx: 1, sy: 1, sz: 1 });
      }
    }

    if (f.trees) {
      const tr = f.trees;
      pushTrees(line, curbH, tr.spacing ?? 18.0, tr.inset ?? 9.0, tr.minScale ?? 0.85, tr.maxScale ?? 1.05, tr.minWidth ?? 2.0);
    }

    if (f.lights) {
      const lt = f.lights;
      pushLightRuns(lt.model, line, curbH, lt.spacing ?? 34.0, lt.inset ?? 6.0, lt.phaseOffset ?? 0);
    }

    if (f.tipDelineators) {
      const td = f.tipDelineators;
      const inset = td.inset ?? 0.8;
      for (const sTip of [inset, line.totalLen - inset]) {
        if (Number.isFinite(td.minLenBoth) && line.totalLen < td.minLenBoth && sTip > line.totalLen * 0.5) continue;
        const sp = samplePolylineAt(line, sTip);
        queues[td.model]?.push({ x: sp.x, y: sp.y + curbH, z: sp.z, ry: sp.yaw, sx: 1, sy: 1, sz: 1 });
      }
    }

    if (f.noseBollards && line.totalLen >= (f.noseBollards.minLen ?? 5.0)) {
      const nb = f.noseBollards;
      const inset = nb.inset ?? 1.5;
      for (const sZ of [inset, line.totalLen - inset]) {
        const sp = samplePolylineAt(line, sZ);
        queues[nb.model]?.push({ x: sp.x, y: sp.y + curbH, z: sp.z, ry: sp.yaw, sx: 1, sy: 1, sz: 1 });
      }
    }

    if (f.highwayNoses) {
      const hn = f.highwayNoses;
      const dIn = hn.delineatorInset ?? 0.7;
      const sIn = hn.signInset ?? 2.0;
      for (const [sDel, sSign, outwardFlip] of [
        [dIn, sIn, Math.PI],
        [line.totalLen - dIn, line.totalLen - sIn, 0],
      ]) {
        if (line.totalLen < (hn.minLenBoth ?? 5.0) && outwardFlip === 0) continue;
        const spD = samplePolylineAt(line, sDel);
        queues[hn.delineatorModel]?.push({ x: spD.x, y: spD.y + curbH, z: spD.z, ry: spD.yaw, sx: 1, sy: 1, sz: 1 });
        const spS = samplePolylineAt(line, sSign);
        queues[hn.signModel]?.push({ x: spS.x, y: spS.y + curbH, z: spS.z, ry: spS.yaw + outwardFlip, sx: 1, sy: 1, sz: 1 });
      }
    }
  }

  loadMedianAssets().then(([propsLib, treesLib]) => {
    for (const [key, list] of Object.entries(queues)) {
      if (!list.length) continue;
      const lib = key === "TreeKeyaki" || key === "TreeGinkgo" || key === "Shrub" ? treesLib : propsLib;
      addInstancedTemplate(group, lib.getObjectByName(key), list);
    }
    collisions?.addStaticObject(group);
  });

  return group;
}
