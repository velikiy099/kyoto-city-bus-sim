import { buildZebraIslandGeometry } from "./channelization-geometry.mjs";

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

function easeValue(t, mode = "linear") {
  const q = clamp(t, 0, 1);
  return mode === "smoothstep" ? q * q * (3 - 2 * q) : q;
}

export function wayCumDistances(points) {
  const cum = [0];
  for (let i = 1; i < points.length; i++) {
    cum.push(cum.at(-1) + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]));
  }
  return cum;
}

export function sampleWayAt(points, cum, offsetM) {
  const total = cum.at(-1) ?? 0;
  const s = clamp(offsetM, 0, total);
  let i = 0;
  while (i < cum.length - 2 && cum[i + 1] < s) i++;
  const span = Math.max(1e-6, cum[i + 1] - cum[i]);
  const t = clamp((s - cum[i]) / span, 0, 1);
  const a = points[i];
  const b = points[Math.min(points.length - 1, i + 1)];
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const len = Math.hypot(dx, dz) || 1;
  const tx = dx / len;
  const tz = dz / len;
  return {
    offsetM: s,
    x: a[0] + dx * t,
    z: a[1] + dz * t,
    tx,
    tz,
    nx: -tz,
    nz: tx,
  };
}

export function projectPointToWay(points, cum, x, z) {
  let bestD2 = Infinity;
  let bestIdx = 0;
  let bestT = 0;
  let bestX = points[0][0];
  let bestZ = points[0][1];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len2 = dx * dx + dz * dz || 1;
    const t = clamp(((x - a[0]) * dx + (z - a[1]) * dz) / len2, 0, 1);
    const cx = a[0] + dx * t;
    const cz = a[1] + dz * t;
    const d2 = (x - cx) ** 2 + (z - cz) ** 2;
    if (d2 < bestD2) {
      bestD2 = d2;
      bestIdx = i;
      bestT = t;
      bestX = cx;
      bestZ = cz;
    }
  }
  const a = points[bestIdx];
  const b = points[Math.min(points.length - 1, bestIdx + 1)];
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const len = Math.hypot(dx, dz) || 1;
  const tx = dx / len;
  const tz = dz / len;
  const nx = -tz;
  const nz = tx;
  const offsetM = cum[bestIdx] + (cum[Math.min(cum.length - 1, bestIdx + 1)] - cum[bestIdx]) * bestT;
  return {
    offsetM,
    dist: Math.sqrt(bestD2),
    x: bestX,
    z: bestZ,
    tx,
    tz,
    nx,
    nz,
    lateral: (x - bestX) * nx + (z - bestZ) * nz,
  };
}

function directionSlotWidths(baseCount, transitions, direction, offsetM, laneWidth) {
  const slots = Array(baseCount).fill(laneWidth);
  const matching = (transitions ?? [])
    .filter((tr) => Number(tr.direction) === direction)
    .sort((a, b) => Number(a.fromOffsetM) - Number(b.fromOffsetM));

  for (const tr of matching) {
    const from = Number(tr.fromOffsetM);
    const to = Number(tr.toOffsetM);
    const span = Math.max(1e-6, to - from);
    const rawT = offsetM <= from ? 0 : offsetM >= to ? 1 : (offsetM - from) / span;
    const p = easeValue(rawT, tr.easing ?? "linear");
    const side = tr.side ?? "inner";

    if (tr.kind === "drop") {
      if (side === "outer") {
        const idx = slots.findIndex((w) => w > 1e-4);
        if (idx >= 0) slots[idx] *= 1 - p;
      } else {
        let idx = slots.length - 1;
        while (idx >= 0 && slots[idx] <= 1e-4) idx--;
        if (idx >= 0) slots[idx] *= 1 - p;
      }
    } else if (tr.kind === "add") {
      const w = laneWidth * p;
      const zeroIdx = side === "outer"
        ? slots.findIndex((sw) => sw <= 1e-4)
        : slots.findLastIndex((sw) => sw <= 1e-4);
      if (zeroIdx >= 0) slots[zeroIdx] = w;
      else if (side === "outer") slots.unshift(w);
      else slots.push(w);
    }
  }
  return slots;
}

export function profileMaxLanes(profile) {
  const baseF = Number(profile.baseLanes?.forward) || 1;
  const baseB = Number(profile.baseLanes?.backward) || 0;
  const addF = (profile.transitions ?? []).filter((t) => Number(t.direction) === 1 && t.kind === "add").length;
  const addB = (profile.transitions ?? []).filter((t) => Number(t.direction) === -1 && t.kind === "add").length;
  return { forward: baseF + addF, backward: baseB + addB };
}

export function profileLaneRange(profile) {
  const baseF = Number(profile.baseLanes?.forward) || 1;
  const baseB = Number(profile.baseLanes?.backward) || 0;
  const oneWay = Boolean(profile.oneWay) || baseB === 0;
  const probe = new Set([0, 1e6]);
  for (const tr of profile.transitions ?? []) {
    const f = Number(tr.fromOffsetM);
    const t = Number(tr.toOffsetM);
    if (Number.isFinite(f)) probe.add(Math.max(0, f - 1));
    if (Number.isFinite(t)) probe.add(t + 1);
    if (Number.isFinite(f) && Number.isFinite(t)) probe.add((f + t) * 0.5);
  }
  let minF = Infinity, maxF = 0, minB = Infinity, maxB = 0;
  for (const off of probe) {
    const ev = evaluateLaneProfile(profile, off);
    minF = Math.min(minF, ev.activeCountF);
    maxF = Math.max(maxF, ev.activeCountF);
    minB = Math.min(minB, ev.activeCountB);
    maxB = Math.max(maxB, ev.activeCountB);
  }
  return {
    oneWay,
    minF: Math.max(1, minF),
    maxF: Math.max(1, maxF),
    minB: oneWay ? 0 : Math.max(1, minB),
    maxB: oneWay ? 0 : Math.max(1, maxB),
  };
}

function profileMaxWidth(profile, laneWidth) {
  if (Number.isFinite(Number(profile.totalWidth)) && Number(profile.totalWidth) > 0) {
    return Number(profile.totalWidth);
  }
  const baseF = Number(profile.baseLanes?.forward) || 1;
  const baseB = Number(profile.baseLanes?.backward) || 0;
  const probeOffsets = new Set([0]);
  for (const tr of profile.transitions ?? []) {
    const f = Number(tr.fromOffsetM);
    const t = Number(tr.toOffsetM);
    if (Number.isFinite(f)) probeOffsets.add(f);
    if (Number.isFinite(t)) probeOffsets.add(t);
    if (Number.isFinite(f) && Number.isFinite(t)) probeOffsets.add((f + t) * 0.5);
  }
  let maxSum = (baseF + baseB) * laneWidth;
  for (const off of probeOffsets) {
    const wf = directionSlotWidths(baseF, profile.transitions, 1, off, laneWidth);
    const wb = directionSlotWidths(baseB, profile.transitions, -1, off, laneWidth);
    const sum = wf.reduce((a, b) => a + b, 0) + wb.reduce((a, b) => a + b, 0);
    if (sum > maxSum) maxSum = sum;
  }
  return maxSum;
}

/**
 * Evaluate curb-anchored cross-section along a lane profile at offsetM.
 * Negative lateral is forward (left-hand traffic); positive lateral is backward (opposing).
 */
export function evaluateLaneProfile(profile, offsetM, availableWidth = null) {
  const laneWidth = Number(profile.laneWidth) || 3.15;
  const activeMinWidth = Number(profile.activeMinWidth) || 2.5;
  const baseF = Number(profile.baseLanes?.forward) || 1;
  const baseB = Number(profile.baseLanes?.backward) || 0;
  const rawF = directionSlotWidths(baseF, profile.transitions, 1, offsetM, laneWidth);
  const rawB = directionSlotWidths(baseB, profile.transitions, -1, offsetM, laneWidth);

  const nominalTotal = profileMaxWidth(profile, laneWidth);
  const scale = Number.isFinite(availableWidth) && availableWidth > 0 && availableWidth < nominalTotal
    ? availableWidth / nominalTotal
    : 1;

  const widthsF = rawF.map((w) => w * scale);
  const widthsB = rawB.map((w) => w * scale);
  const effTotal = nominalTotal * scale;
  const effActiveMin = activeMinWidth * scale;

  const lateralShift = (Number(profile.lateralShift) || 0) * scale;
  const halfLeft = effTotal * 0.5 - lateralShift;
  const halfRight = effTotal * 0.5 + lateralShift;

  const centersF = [];
  const activeF = [];
  let cursorF = -halfLeft;
  for (const w of widthsF) {
    centersF.push(cursorF + w * 0.5);
    activeF.push(w >= effActiveMin);
    cursorF += w;
  }
  const innerF = cursorF;

  const centersB = [];
  const activeB = [];
  let cursorB = halfRight;
  for (const w of widthsB) {
    centersB.push(cursorB - w * 0.5);
    activeB.push(w >= effActiveMin);
    cursorB -= w;
  }
  const innerB = cursorB;

  const centerGap = innerB - innerF;
  const centerOffset = (innerF + innerB) * 0.5;

  return {
    totalWidth: effTotal,
    halfWidthLeft: halfLeft,
    halfWidthRight: halfRight,
    widthsF,
    widthsB,
    centersF,
    centersB,
    activeF,
    activeB,
    activeCountF: activeF.filter(Boolean).length,
    activeCountB: activeB.filter(Boolean).length,
    innerF,
    innerB,
    centerGap,
    centerOffset,
  };
}

export function laneProfileSplitOffsets(profile, wayLength, existingSplitOffsets = [], minSpacingM = 22) {
  const candidates = [];
  const laneWidth = Number(profile.laneWidth) || 3.15;
  const activeMinWidth = Number(profile.activeMinWidth) || 2.5;
  const frac = clamp(activeMinWidth / laneWidth, 0, 1);

  for (const tr of profile.transitions ?? []) {
    const from = Number(tr.fromOffsetM);
    const to = Number(tr.toOffsetM);
    if (Number.isFinite(from) && Number.isFinite(to) && to > from) {
      // Only split at the active-lane-count boundary; smooth lateral tapering
      // within a single segment is already sampled per-vertex along the way.
      const activeSwitch = tr.kind === "drop"
        ? from + (to - from) * (1 - frac)
        : from + (to - from) * frac;
      candidates.push(activeSwitch);
    }
  }
  const newOffsets = [];
  const snapExistingOffsets = [];
  for (const rawS of candidates) {
    if (rawS <= minSpacingM || rawS >= wayLength - minSpacingM) continue;
    let nearest = null;
    let nearestDist = Infinity;
    for (const ex of existingSplitOffsets) {
      const d = Math.abs(ex - rawS);
      if (d < nearestDist) {
        nearestDist = d;
        nearest = ex;
      }
    }
    if (nearest != null && nearestDist < minSpacingM) {
      snapExistingOffsets.push(nearest);
    } else if (!newOffsets.some((s) => Math.abs(s - rawS) < minSpacingM)) {
      newOffsets.push(+rawS.toFixed(3));
    }
  }
  return { newOffsets, snapExistingOffsets };
}

/**
 * Compile center-zebra polygons directly from OSM way geometry + LANE_PROFILES (route-independent).
 */
export function buildLaneProfileZebraIslands(profiles = [], osmRoadsById, surfaceYAt) {
  const islands = [];
  const GAP_THRESHOLD = 0.35;
  for (const profile of profiles) {
    if (profile.centerGapFill !== "zebra") continue;
    const way = osmRoadsById.get(Number(profile.wayId));
    if (!way?.points?.length || way.points.length < 2) continue;
    const cum = wayCumDistances(way.points);
    const total = cum.at(-1);
    const inZebraRange = (s) => !profile.zebraRanges?.length
      || profile.zebraRanges.some(([lo, hi]) => s >= Number(lo) && s <= Number(hi));
    const samples = [];
    for (let d = 0; ; d += 2) {
      const s = Math.min(d, total);
      const ev = evaluateLaneProfile(profile, s);
      samples.push({ s, ev, gapActive: ev.centerGap >= GAP_THRESHOLD && inZebraRange(s) });
      if (s >= total) break;
    }

    let i = 0;
    let partIdx = 0;
    while (i < samples.length) {
      if (!samples[i].gapActive) {
        i++;
        continue;
      }
      let j = i;
      while (j + 1 < samples.length && samples[j + 1].gapActive) j++;
      if (j - i >= 2) {
        const leftPts = [];
        const rightPts = [];
        // Refine start/end tips slightly where gap reaches ~0.2m so ends taper neatly.
        const startS = Math.max(0, samples[i].s - 2);
        const endS = Math.min(total, samples[j].s + 2);
        const spanSamples = [];
        for (let d = startS; ; d += 2) {
          const s = Math.min(d, endS);
          spanSamples.push({ s, ev: evaluateLaneProfile(profile, s) });
          if (s >= endS) break;
        }
        for (const item of spanSamples) {
          const pt = sampleWayAt(way.points, cum, item.s);
          const gap = Math.max(0.16, item.ev.centerGap);
          const half = gap * 0.5;
          const mid = item.ev.centerOffset;
          const fLat = mid - half;
          const bLat = mid + half;
          leftPts.push([pt.x + pt.nx * fLat, pt.z + pt.nz * fLat]);
          rightPts.push([pt.x + pt.nx * bLat, pt.z + pt.nz * bLat]);
        }
        const polygonXZ = [...leftPts, ...rightPts.reverse()];
        const zebraCfg = profile.zebra ?? {};
        const island = buildZebraIslandGeometry({
          id: `center-zebra-way-${profile.wayId}-${partIdx++}`,
          kind: "center-zebra",
          polygonXZ,
          outlineWidth: Number(zebraCfg.outlineWidth) || 0.18,
          stripeWidth: Number(zebraCfg.stripeWidth) || 0.45,
          stripePitch: Number(zebraCfg.stripePitch) || 1.35,
          stripeAngleDeg: Number.isFinite(Number(zebraCfg.stripeAngleDeg)) ? Number(zebraCfg.stripeAngleDeg) : 45,
          surfaceYAt,
        });
        if (island) islands.push(island);
      }
      i = j + 1;
    }
  }
  return islands;
}
