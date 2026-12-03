import * as THREE from "three";
import { CFG } from "../../config.js";
import {
  BUS_FRONT_OFFSET,
  SIGNAL_STOP_GAP,
  signalStopLineS,
} from "./dynamics.js";

const DEFAULT_SIGNAL_TIMING = {
  cycleS: 42,
  greenS: 22,
  yellowS: 3,
  crossAllRedLeadS: 1,
  crossYellowS: 2,
};
const mat = (color) => new THREE.MeshLambertMaterial({ color });
const signalMat = (color) => new THREE.MeshBasicMaterial({ color });
// Keep the light in view for a gentle stop even from maximum speed. A fixed
// horizon also keeps it in view as the bus slows down.
const BUS_SIGNAL_LOOKAHEAD = CFG.bus.maxSpeed * CFG.bus.throttleTau + CFG.bus.maxSpeed ** 2 / (2 * 0.9);
const YELLOW_BRAKING = 2; // m/s², the strongest routine stop considered on yellow

function makeCylinderBetween(a, b, radius, color) {
  const start = new THREE.Vector3(...a);
  const end = new THREE.Vector3(...b);
  const delta = end.clone().sub(start);
  const mesh = new THREE.Mesh(
    new THREE.CylinderGeometry(radius, radius, delta.length(), 8),
    mat(color),
  );
  mesh.position.copy(start.add(end).multiplyScalar(0.5));
  mesh.quaternion.setFromUnitVectors(
    new THREE.Vector3(0, 1, 0),
    delta.normalize(),
  );
  return mesh;
}

export const nodePhase = (id, cycleS = DEFAULT_SIGNAL_TIMING.cycleS) =>
  [...String(id ?? "")].reduce(
    (hash, character) => (hash * 33 + character.charCodeAt(0)) % cycleS,
    0,
  );

export const isNpcStopPhase = (nodeId, simulationTime, timing = DEFAULT_SIGNAL_TIMING) =>
  ((simulationTime + nodePhase(nodeId, timing.cycleS)) % timing.cycleS) >= timing.greenS;

const mainStateAtPhase = (ph, timing) =>
  ph < timing.greenS
    ? "green"
    : ph < timing.greenS + timing.yellowS
      ? "yellow"
      : "red";

const crossStateAtPhase = (ph, timing) =>
  ph >= timing.greenS + timing.yellowS + timing.crossAllRedLeadS
    && ph < timing.cycleS - timing.crossYellowS
    ? "green"
    : ph >= timing.cycleS - timing.crossYellowS
      ? "yellow"
      : "red";

function fallbackSignalPositions(path, stops, fallbackDef) {
  if (!fallbackDef?.stops?.length) return [];
  return fallbackDef.stops.map((name) => {
    const s0 = stops.find((st) => st.name === name)?.s ?? null;
    return s0 == null ? null : { s: s0 + (fallbackDef.offsetM ?? 32), name };
  }).filter((sig) => sig && sig.s <= path.length - (fallbackDef.endMarginM ?? 30));
}

function approachUsesCrossPhase(signal, heading) {
  let alignment = 0.7;
  let cross = Math.abs(Math.cos(heading - signal.mainHeading)) < 0.7;
  for (const head of signal.faces) {
    const dot = Math.cos(heading - head.face);
    if (dot > alignment) {
      alignment = dot;
      cross = head.kind === "cross";
    }
  }
  return cross;
}

export function buildSignals(group, path, options = {}) {
  const world = options?.world ?? {};
  const signalCfg = options?.signalDefs ?? world.definitions?.signals ?? {};
  const timing = { ...DEFAULT_SIGNAL_TIMING, ...(signalCfg.TIMING ?? {}) };
  const elevationAt = world.elevationAt ?? (() => 0);
  const laneCenterAt = world.laneCenterAt ?? (() => 0);
  const halfWidthAt = world.halfWidthAt ?? (() => 4);
  const stops = options?.stops ?? [];
  const compiledSignals = options?.signals ?? world.signals ?? [];

  // ================= 信号 =================
  const CYCLE = timing.cycleS;
  const mainStateOf = (ph) => mainStateAtPhase(ph, timing);
  const crossStateOf = (ph) => crossStateAtPhase(ph, timing);

  const OFF = { green: 0x1c3a24, yellow: 0x4a3d14, red: 0x451818 };
  const ON = { green: 0x2ee86a, yellow: 0xffd23c, red: 0xff4433 };

  const lampGeo = new THREE.SphereGeometry(0.28, 12, 8);
  const housingGeo = new THREE.BoxGeometry(2.25, 0.75, 0.38);
  const poleGeo = new THREE.CylinderGeometry(0.09, 0.09, 5.4, 6);

  /** 横型3灯の灯器。faceHeading 方向に進む車から見える(-z面)。左=青・右=赤(日本式) */
  function makeHead(x, y, z, faceHeading, withHoods = false) {
    const housing = new THREE.Mesh(housingGeo, signalMat(0x23282d));
    housing.position.set(x, y, z);
    housing.rotation.y = faceHeading;
    group.add(housing);
    const lamps = {};
    for (const [key, lx] of [
      ["green", 0.72],
      ["yellow", 0],
      ["red", -0.72],
    ]) {
      const lamp = new THREE.Mesh(lampGeo, signalMat(OFF[key]));
      lamp.position.set(lx, 0, -0.24);
      housing.add(lamp);
      lamps[key] = lamp;
      if (withHoods) {
        const hood = new THREE.Mesh(
          new THREE.CylinderGeometry(0.34, 0.34, 0.12, 16, 1, true),
          signalMat(0x11161a),
        );
        hood.rotation.x = Math.PI / 2;
        hood.position.set(lx, 0, -0.2);
        housing.add(hood);
      }
    }
    return lamps;
  }

  function paintHead(lamps, st) {
    lamps.green.material.color.setHex(st === "green" ? ON.green : OFF.green);
    lamps.yellow.material.color.setHex(
      st === "yellow" ? ON.yellow : OFF.yellow,
    );
    lamps.red.material.color.setHex(st === "red" ? ON.red : OFF.red);
  }

  const signals = [];
  const signalDefs = compiledSignals.length
    ? compiledSignals
    : fallbackSignalPositions(path, stops, signalCfg.FALLBACK);
  /** 柱を立て、必要ならアームを渡し、灯器を付ける */
  let activeSignalElevation = 0;
  function buildSignalGroupHeads(def) {
    const heads = def.heads ?? [];
    const poleHeights = new Map();
    const poleBaseY = new Map();
    const getPoleKey = (h) =>
      h.poleId ? String(h.poleId) : `${Math.round(h.pole[0] * 4)},${Math.round(h.pole[1] * 4)}`;

    for (const h of heads) {
      const pk = getPoleKey(h);
      const armY = Number.isFinite(h.armY) ? h.armY : 5.1;
      poleHeights.set(pk, Math.max(poleHeights.get(pk) ?? 5.1, armY));
      if (!poleBaseY.has(pk) && Number.isFinite(h.poleY)) poleBaseY.set(pk, h.poleY);
    }

    const placedPoles = new Map();
    const placedArms = new Set();
    const headList = [];
    for (const h of heads) {
      const pk = getPoleKey(h);
      const baseY = poleBaseY.get(pk) ?? (Number.isFinite(h.poleY) ? h.poleY : activeSignalElevation);
      if (!placedPoles.has(pk)) {
        const maxArmY = poleHeights.get(pk) ?? 5.1;
        const poleH = Math.max(5.4, maxArmY + 0.3);
        const geo = Math.abs(poleH - 5.4) < 0.05
          ? poleGeo
          : new THREE.CylinderGeometry(0.09, 0.09, poleH, 6);
        const pole = new THREE.Mesh(geo, mat(0x8a8f94));
        pole.position.set(h.pole[0], baseY + poleH / 2, h.pole[1]);
        group.add(pole);
        placedPoles.set(pk, true);
      }

      const armY = Number.isFinite(h.armY) ? h.armY : 5.1;
      const headY = Number.isFinite(h.headY) ? h.headY : armY - 0.25;
      const span = Math.hypot(h.head[0] - h.pole[0], h.head[1] - h.pole[1]);
      if (span >= 0.25 && h.arm !== 0 && h.arm !== false) {
        const armKey = `${pk}:${Math.round(h.head[0] * 10)},${Math.round(h.head[1] * 10)},${Math.round(armY * 10)}`;
        if (!placedArms.has(armKey)) {
          placedArms.add(armKey);
          const radius = span > 1.8 ? 0.06 : 0.045;
          group.add(
            makeCylinderBetween(
              [h.pole[0], baseY + armY, h.pole[1]],
              [h.head[0], baseY + armY, h.head[1]],
              radius,
              0x8a8f94,
            ),
          );
        }
      }

      headList.push({
        kind: h.kind,
        lamps: makeHead(h.head[0], baseY + headY, h.head[1], h.face, !!h.hoods),
      });
    }
    return headList;
  }

  function buildHead(h) {
    const pole = new THREE.Mesh(poleGeo, mat(0x8a8f94));
    pole.position.set(h.pole[0], activeSignalElevation + 2.7, h.pole[1]);
    group.add(pole);
    if (h.arm)
      group.add(
        makeCylinderBetween(
          [h.pole[0], activeSignalElevation + 5.1, h.pole[1]],
          [h.head[0], activeSignalElevation + 5.1, h.head[1]],
          0.06,
          0x8a8f94,
        ),
      );
    return makeHead(h.head[0], activeSignalElevation + 4.85, h.head[1], h.face, !!h.hoods);
  }

  for (const def of signalDefs) {
    const s = def.s;
    if (s > path.length - 30) continue;
    activeSignalElevation = elevationAt(s);
    const mainHeads = [];
    const crossHeads = [];

    if (def.heads?.length) {
      // 設置座標はビルド時に計算済み。共有柱・複数アームをまとめて配置
      for (const built of buildSignalGroupHeads(def)) {
        (built.kind === "cross" ? crossHeads : mainHeads).push(built.lamps);
      }
    } else {
      // フォールバック(--fallback データ等で heads がない場合): ルート接線基準の簡易配置
      const [px, pz] = path.getPoint(s);
      const [tx, tz] = path.getTangent(s);
      const nx = -tz,
        nz = tx; // lateral 正(右)方向
      const HW = halfWidthAt(s);
      const theta = Math.atan2(tx, tz);
      const at = (lat, ahead) => [
        px + nx * lat + tx * ahead,
        pz + nz * lat + tz * ahead,
      ];
      mainHeads.push(
        buildHead({
          pole: at(-(HW + 1.7), -5.2),
          head: at(laneCenterAt(s) - 0.2, -5.2),
          face: theta,
          arm: 1,
          hoods: 1,
        }),
      );
      mainHeads.push(
        buildHead({
          pole: at(HW + 1.7, 5.2),
          head: at(-laneCenterAt(s) + 0.2, 5.2),
          face: theta + Math.PI,
          arm: 1,
        }),
      );
      const ch = theta + Math.PI / 2;
      const cd = [Math.sin(ch), Math.cos(ch)];
      for (const dir of [1, -1]) {
        const ax = px - cd[0] * dir * (HW + 2.2) + cd[1] * dir * 4.0;
        const az = pz - cd[1] * dir * (HW + 2.2) - cd[0] * dir * 4.0;
        crossHeads.push(
          buildHead({
            pole: [ax, az],
            head: [ax + cd[0] * dir * 0.6, az + cd[1] * dir * 0.6],
            face: dir === 1 ? ch : ch + Math.PI,
          }),
        );
      }
    }

    const [tx, tz] = path.getTangent(Math.max(0, (def.stopLineS ?? s - 10) - 2));
    const heading = Math.atan2(tx, tz);
    const faces = (def.heads ?? []).filter(head => Number.isFinite(head.face));
    const phases = { faces, mainHeading: faces.find(head => head.kind === "main")?.face ?? heading };
    signals.push({
      s, signalNodes: def.signalNodes, ...phases, busCrossPhase: approachUsesCrossPhase(phases, heading),
      stopLineS: def.stopLineS != null && Number.isFinite(Number(def.stopLineS)) ? Number(def.stopLineS) : null,
      phase: Math.random() * CYCLE,
      mainHeads,
      crossHeads,
      state: null,
      crossState: null,
    });
  }

  options.collisions?.addStaticObject(group);

  const nodeSignalMap = new Map();
  const attachNodes = (runtime) => {
    nodeSignalMap.clear();
    const signalNodes = [...(runtime?.nodeById?.values() ?? [])]
      .filter((node) => node.signal === true);
    for (const node of signalNodes) {
      const [nx, nz] = node.point ?? [];
      if (!Number.isFinite(nx) || !Number.isFinite(nz)) continue;
      const candidates = signals.filter(sig => sig.signalNodes?.includes(node.id) || !sig.signalNodes);
      let best = null;
      for (const sig of candidates) {
        const [sx, sz] = path.getPoint(sig.s);
        const distance = Math.hypot(nx - sx, nz - sz);
        if ((sig.signalNodes || distance <= 25) && (!best || distance < best.distance)) best = { sig, distance };
      }
      if (best) nodeSignalMap.set(node.id, best.sig);
    }
    console.debug("signal nodes mapped:", nodeSignalMap.size, "/", signalNodes.length);
  };

  const shouldNpcStop = (nodeId, approachHeading, simulationTime) => {
    const mapping = nodeSignalMap.get(nodeId);
    if (!mapping) {
      const ph = (simulationTime + nodePhase(nodeId, CYCLE)) % CYCLE;
      const isMainAxis = Math.abs(Math.cos(approachHeading ?? 0)) > 0.7;
      return (isMainAxis ? mainStateOf(ph) : crossStateOf(ph)) !== "green";
    }
    return (approachUsesCrossPhase(mapping, approachHeading) ? mapping.crossState : mapping.state) !== "green";
  };

  const clearOnYellow = new Map();
  let lastBusFrontS = null;
  const update = (dt, busS = 0, busV = 0, onRedLight) => {
    const busFrontS = busS + BUS_FRONT_OFFSET;
    for (const sig of signals) {
      const startPhase = sig.phase;
      sig.phase = (startPhase + dt) % CYCLE;
      const state = mainStateOf(sig.phase);
      if (state !== sig.state) {
        if (!sig.busCrossPhase) clearOnYellow.delete(sig);
        sig.state = state;
        for (const head of sig.mainHeads) paintHead(head, state);
      }
      const crossState = crossStateOf(sig.phase);
      if (crossState !== sig.crossState) {
        if (sig.busCrossPhase) clearOnYellow.delete(sig);
        sig.crossState = crossState;
        for (const head of sig.crossHeads) paintHead(head, crossState);
      }
      const lineS = sig.stopLineS ?? signalStopLineS(sig.s);
      if (lastBusFrontS != null && lastBusFrontS <= lineS && busFrontS > lineS && busV > 1.5) {
        const crossing = (lineS - lastBusFrontS) / (busFrontS - lastBusFrontS);
        if ((sig.busCrossPhase ? crossStateOf : mainStateOf)((startPhase + crossing * dt) % CYCLE) === "red") onRedLight?.();
      }
    }
    lastBusFrontS = busFrontS;
  };

  const nextSignal = (busS) => {
    let best = null;
    for (const sig of signals) {
      const d = sig.s - busS;
      if (d > -5 && (!best || d < best.d)) best = { d, state: sig.busCrossPhase ? sig.crossState : sig.state };
    }
    return best;
  };

  const redStopTarget = (busS, busV = 0) => {
    let nearest = null;
    for (const sig of signals) {
      const state = sig.busCrossPhase ? sig.crossState : sig.state;
      if (state !== "red" && state !== "yellow") continue;
      const line = sig.stopLineS ?? signalStopLineS(sig.s);
      const toLine = line - (busS + BUS_FRONT_OFFSET);
      const target = line - BUS_FRONT_OFFSET - SIGNAL_STOP_GAP;
      // The desired stopping point leaves a gap. Keep holding the light if
      // the bus rolls into that gap, until its nose actually crosses the line.
      if (toLine < 0 || target - busS > BUS_SIGNAL_LOOKAHEAD) continue;
      if (state === "yellow") {
        // Decide once per yellow so that changing distance during braking
        // cannot turn a stop decision into a last-second acceleration.
        if (!clearOnYellow.has(sig) || busV <= 0) {
          const yellowLeft = (sig.busCrossPhase ? CYCLE : timing.greenS + timing.yellowS) - sig.phase;
          const brakingDistance = busV * CFG.bus.throttleTau + busV ** 2 / (2 * YELLOW_BRAKING);
          clearOnYellow.set(sig, busV > 0 && toLine < brakingDistance && toLine < busV * yellowLeft);
        }
        if (clearOnYellow.get(sig)) continue;
      }
      if (nearest == null || target < nearest) nearest = target;
    }
    return nearest;
  };

  return {
    signals,
    paintHead,
    update,
    reset() {
      lastBusFrontS = null;
      clearOnYellow.clear();
    },
    isNpcStopPhase: (nodeId, simulationTime) => isNpcStopPhase(nodeId, simulationTime, timing),
    attachNodes,
    sameSignal: (a, b) => nodeSignalMap.has(a) && nodeSignalMap.get(a) === nodeSignalMap.get(b),
    shouldNpcStop,
    nextSignal,
    redStopTarget,
  };
}
