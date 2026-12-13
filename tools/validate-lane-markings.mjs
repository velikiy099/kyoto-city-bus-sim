import assert from "node:assert/strict";
import fs from "node:fs";
import { Scene } from "three";
import { createRouteRuntime } from "../src/route/routeData.js";
import { centerMarkingGaps, routeBoundaryMarkings, routeBoundaryRows } from "../src/route/roadMarkings.js";
import { barCrossesStripe } from "../src/world/traffic/roadStopLines.js";
import { buildRoadLaneMarkings } from "../src/world/traffic/roadLaneMarkings.js";
import { PlateauWorldRenderer } from "../src/world/declarative/PlateauWorldRenderer.js";
import { loadPipelineContext } from "./lib/pipeline-context.mjs";

// ---------------------------------------------------------------------------
// 1. Unit tests for route-independent World road lane markings
// ---------------------------------------------------------------------------
{
  const mkEdge = (id, wayId, segmentIndex, direction, lane, laneCount, from, to, points, extra = {}) => ({
    id, wayId, segmentIndex, direction, lane, laneCount, roadWidth: 14, highway: "secondary",
    oneway: false, from, to, points, length: 40, ...extra,
  });

  // 1a. 2-way 2+2 road: centerline midway, dashed dividers both sides, outer edge lines outside lane 1
  const twoWay2x2 = {
    nodes: [{ id: "n0", signal: false }, { id: "n1", signal: false }],
    edges: [
      mkEdge("f0", 1, 0, 1, 0, 2, "n0", "n1", [[1.575, 0, 0], [1.575, 0, 40]]),
      mkEdge("f1", 1, 0, 1, 1, 2, "n0", "n1", [[4.725, 0, 0], [4.725, 0, 40]]),
      mkEdge("r0", 1, 0, -1, 0, 2, "n1", "n0", [[-1.575, 0, 40], [-1.575, 0, 0]]),
      mkEdge("r1", 1, 0, -1, 1, 2, "n1", "n0", [[-4.725, 0, 40], [-4.725, 0, 0]]),
    ],
  };
  const m2x2 = buildRoadLaneMarkings(twoWay2x2, {});
  const centers = m2x2.filter((m) => m.kind === "center");
  const lanes2x2 = m2x2.filter((m) => m.kind === "lane");
  const edges2x2 = m2x2.filter((m) => m.kind === "edge");
  assert.equal(centers.length, 1);
  assert.ok(centers[0].points.every((p) => Math.abs(p[0]) < 1e-6), "Centerline must sit at x=0 midway between f0 and r0");
  assert.equal(lanes2x2.length, 2);
  assert.deepEqual(lanes2x2.map((l) => Math.round(l.points[0][0] * 100) / 100).sort((a, b) => a - b), [-3.15, 3.15]);
  assert.equal(edges2x2.length, 2);
  assert.ok(edges2x2.every((e) => Math.abs(e.points[0][0]) > 6.0), "Outer edge lines must enclose lane 1 at +-4.725");

  // 1b. Curved 2-way road with unequal inner vs outer arc length keeps centerline centered
  const arcPts = (r, rev = false) => {
    const pts = [];
    for (let i = 0; i <= 10; i++) {
      const a = (Math.PI * 0.5) * (rev ? 1 - i / 10 : i / 10);
      pts.push([Math.cos(a) * r, 0, Math.sin(a) * r]);
    }
    return pts;
  };
  const curved = {
    nodes: [{ id: "c0", signal: false }, { id: "c1", signal: false }],
    edges: [
      mkEdge("cf0", 2, 0, 1, 0, 1, "c0", "c1", arcPts(22, false)),
      mkEdge("cr0", 2, 0, -1, 0, 1, "c1", "c0", arcPts(18, true)),
    ],
  };
  const mCurved = buildRoadLaneMarkings(curved, {});
  const cMid = mCurved.find((m) => m.kind === "center");
  assert.ok(cMid && cMid.points.length >= 4);
  for (const p of cMid.points) {
    const r = Math.hypot(p[0], p[2]);
    assert.ok(Math.abs(r - 20) < 0.25, `Curved centerline radius should stay ~20m, got ${r.toFixed(2)}`);
  }

  // 1c. Narrow <5.5m residential street has zero center and zero edge markings
  const narrow = {
    nodes: [{ id: "s0", signal: false }, { id: "s1", signal: false }],
    edges: [
      mkEdge("nf0", 3, 0, 1, 0, 1, "s0", "s1", [[1.2, 0, 0], [1.2, 0, 30]], { roadWidth: 4.2, highway: "residential" }),
      mkEdge("nr0", 3, 0, -1, 0, 1, "s1", "s0", [[-1.2, 0, 30], [-1.2, 0, 0]], { roadWidth: 4.2, highway: "residential" }),
    ],
  };
  assert.equal(buildRoadLaneMarkings(narrow, {}).length, 0, "Narrow <5.5m residential street must have no longitudinal markings");

  // 1d. 2-arm collinear continuation node is bridged even if listed as empty junctionMarkings
  const contGraph = {
    nodes: [{ id: "a", signal: false }, { id: "mid", signal: false }, { id: "b", signal: false }],
    edges: [
      mkEdge("fA", 4, 0, 1, 0, 1, "a", "mid", [[1.575, 0, 0], [1.575, 0, 20]]),
      mkEdge("rA", 4, 0, -1, 0, 1, "mid", "a", [[-1.575, 0, 20], [-1.575, 0, 0]]),
      mkEdge("fB", 5, 0, 1, 0, 1, "mid", "b", [[1.575, 0, 28], [1.575, 0, 48]]),
      mkEdge("rB", 5, 0, -1, 0, 1, "b", "mid", [[-1.575, 0, 48], [-1.575, 0, 28]]),
    ],
  };
  const mCont = buildRoadLaneMarkings(contGraph, {
    junctionMarkings: [{ node: "mid", point: [0, 0, 24], radius: 6, markings: [] }],
  });
  const bridges = mCont.filter((m) => m.id.startsWith("bridge-") && m.kind === "center");
  assert.equal(bridges.length, 1, "2-arm continuation node must bridge across mid-block split");
  const bridgeZs = bridges[0].points.map((p) => p[2]);
  assert.ok(Math.min(...bridgeZs) <= 20.1 && Math.max(...bridgeZs) >= 27.9);

  // 1e. Stop-line trimming, crosswalk/island clipping, and parallel frontage preservation
  const clipGraph = {
    nodes: [
      { id: "p0", signal: false },
      { id: "jEnd", signal: true },
      { id: "f0", signal: false },
      { id: "f1", signal: false },
    ],
    edges: [
      mkEdge("mainF", 6, 0, 1, 0, 1, "p0", "jEnd", [[1.575, 0, 0], [1.575, 0, 40]]),
      mkEdge("mainR", 6, 0, -1, 0, 1, "jEnd", "p0", [[-1.575, 0, 40], [-1.575, 0, 0]]),
      mkEdge("frontF", 7, 0, 1, 0, 1, "f0", "f1", [[12, 0, 0], [12, 0, 60]]),
      mkEdge("frontR", 7, 0, -1, 0, 1, "f1", "f0", [[9, 0, 60], [9, 0, 0]]),
    ],
  };
  const mClip = buildRoadLaneMarkings(clipGraph, {
    stopLines: [{
      id: "sl-1", kind: "graph", signalNode: "jEnd", approachEdges: ["mainF"],
      quad: [[0, 0, 34], [3, 0, 34], [3, 0, 34.4], [0, 0, 34.4]],
    }],
    crosswalks: [{
      id: "cw-1",
      stripes: [
        [[-3, 0, 14], [-3, 0, 18], [-2.5, 0, 18], [-2.5, 0, 14]],
        [[3, 0, 14], [3, 0, 18], [2.5, 0, 18], [2.5, 0, 14]],
      ],
    }],
    channelizingIslands: [{
      id: "isl-1", kind: "zebra-island",
      polygon: [[-1, 0, 24], [1, 0, 24], [1, 0, 28], [-1, 0, 28]],
    }],
    junctionMarkings: [{ node: "jEnd", point: [0, 0, 40], radius: 8, markings: [] }],
  });
  const mainCenters = mClip.filter((m) => m.kind === "center" && m.wayId === 6);
  for (const seg of mainCenters) {
    for (const p of seg.points) {
      assert.ok(!(p[2] > 14.0 && p[2] < 18.0), "Centerline must not enter crosswalk");
      assert.ok(!(p[2] > 24.2 && p[2] < 27.8), "Centerline must not enter channelizing island");
      assert.ok(p[2] <= 34.1, "Centerline must stop before signal junction/stop line");
    }
  }
  const frontageAtJ = mClip.filter((m) => m.kind === "center" && m.wayId === 7 && m.points.some((p) => p[2] >= 36 && p[2] <= 44));
  assert.ok(frontageAtJ.length > 0, "Parallel frontage road must retain centerline beside jEnd");

  // 1f. Pinched 3-lane segment (<2.0m spacing) emits 1 clean divider, not 2 cramped dividers
  const pinched = {
    nodes: [{ id: "q0", signal: false }, { id: "q1", signal: false }],
    edges: [
      mkEdge("pf0", 8, 0, 1, 0, 3, "q0", "q1", [[1.5, 0, 0], [1.5, 0, 30]]),
      mkEdge("pf1", 8, 0, 1, 1, 3, "q0", "q1", [[2.7, 0, 0], [2.7, 0, 30]]),
      mkEdge("pf2", 8, 0, 1, 2, 3, "q0", "q1", [[4.2, 0, 0], [4.2, 0, 30]]),
    ],
  };
  assert.equal(buildRoadLaneMarkings(pinched, {}).filter((m) => m.kind === "lane").length, 1);
}

// Keep synthetic route-centric central-bus-lane unit check from roadMarkings.js
{
  const points = (x) => [[x, 0], [x, 20]];
  const oneWay = {
    nodes: [{ s: 0 }, { s: 20 }],
    path: points(0),
    sections: [{ from: 0, to: 20, lanesF: 3, lanesB: 0 }],
    trafficPaths: [0, -3.2, 3.2].map((x, lane) => ({ role: "main", direction: 1, lane, points: points(x) })),
  };
  const painted = routeBoundaryMarkings(oneWay).filter((marking) =>
    [...routeBoundaryRows(marking, oneWay.nodes, [])].some((row) => row.paint));
  assert.deepEqual(
    painted.map(({ first, second }) => (first.points[0][0] + second.points[0][0]) / 2).sort((a, b) => a - b),
    [-1.6, 1.6],
    "Paint a divider on each side of a central one-way bus lane",
  );
}

// ---------------------------------------------------------------------------
// 2. Full kyoto-18 rendered World scene verification
// ---------------------------------------------------------------------------
const { paths } = loadPipelineContext("kyoto-18");
const network = JSON.parse(fs.readFileSync(paths.drivingNetwork, "utf8"));
const { nodes, routeReferencePath } = network;
const { route } = createRouteRuntime({}, network);

// Frontage streets beside Ōmiya-dōri and Kujō-dōri retain World markings alongside separate junctions
for (const [kind, s, nearbyJunction] of [
  ["center", 3991.1, "osm:2090717801"],
  ["center", 3997.7, "osm:306332352"],
  ["lane", 4753.4, "osm:1712604651"],
]) {
  assert.ok(network.overlays.roads.junctionMarkings.some((j) => j.node === nearbyJunction));
  assert.ok(network.junctionMarkingVisits.every((j) => j.node !== nearbyJunction));
  const node = nodes.find((n) => n.s >= s);
  const retained = (network.overlays.roads.laneMarkings ?? []).some((m) =>
    m.kind === kind && m.points.some((p) => Math.hypot(p[0] - node.x, p[2] - node.z) < 20 && Math.abs(p[1] - node.y) < 2.5));
  assert.ok(retained, `World markings must retain frontage ${kind} marking beside ${nearbyJunction}`);
}

const scene = new Scene();
const renderer = new PlateauWorldRenderer(scene, {
  routeData: route,
  routePath: route.path,
  routeHeightAtS: (s) => route.elevationAtS(s),
  terrainHeightAtWorld: () => 0,
});
await renderer.load({ layers: [{ id: "transportation", url: "data:application/json,%7B%22features%22%3A%5B%5D%7D" }] });

assert.equal(scene.getObjectByName("plateau-lane-markings:center"), undefined, "Route-centric markings must stay disabled when World laneMarkings are present");
for (const name of ["world-road-markings:center", "world-road-markings:lane", "world-road-markings:edge"]) {
  const mesh = scene.getObjectByName(name);
  assert.ok(mesh && mesh.geometry.index.array.length > 0, `Expected non-empty rendered mesh ${name}`);
}

const nodeYAtS = (s) => {
  let lo = 0, hi = nodes.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (nodes[mid].s <= s) lo = mid;
    else hi = mid;
  }
  const span = Math.max(1e-6, nodes[hi].s - nodes[lo].s);
  const t = Math.max(0, Math.min(1, (s - nodes[lo].s) / span));
  return nodes[lo].y + (nodes[hi].y - nodes[lo].y) * t;
};

function paintedSegments(meshNames) {
  const segments = [];
  for (const name of meshNames) {
    const mesh = scene.getObjectByName(name);
    if (!mesh) continue;
    const vertex = mesh.geometry.attributes.position;
    const indices = mesh.geometry.index.array;
    const middle = (i) => [
      (vertex.getX(i) + vertex.getX(i + 1)) * 0.5,
      (vertex.getY(i) + vertex.getY(i + 1)) * 0.5,
      (vertex.getZ(i) + vertex.getZ(i + 1)) * 0.5,
    ];
    for (let i = 0; i < indices.length; i += 6) {
      const pA = middle(indices[i]);
      const pB = middle(indices[i + 2]);
      if (Math.hypot(pA[0] - pB[0], pA[2] - pB[2]) < 0.01) continue;
      const mx = (pA[0] + pB[0]) * 0.5;
      const my = (pA[1] + pB[1]) * 0.5;
      const mz = (pA[2] + pB[2]) * 0.5;
      const hit = route.path.closestS([mx, mz]);
      if (!hit || hit.dist > 18) continue;
      if (Math.abs(my - nodeYAtS(hit.s)) > 2.5) continue;
      const [tx, tz] = route.path.getTangent(hit.s);
      const sdx = pB[0] - pA[0];
      const sdz = pB[2] - pA[2];
      const slen = Math.hypot(sdx, sdz) || 1;
      if (Math.abs((sdx / slen) * tx + (sdz / slen) * tz) < 0.7) continue;
      const pFrom = route.path.closestS([pA[0], pA[2]], hit.s, 15).s;
      const pTo = route.path.closestS([pB[0], pB[2]], hit.s, 15).s;
      const from = Math.min(pFrom, pTo);
      const to = Math.max(pFrom, pTo);
      const ordered = pFrom <= pTo ? [[pA[0], pA[2]], [pB[0], pB[2]]] : [[pB[0], pB[2]], [pA[0], pA[2]]];
      if (to > from + 0.001) {
        segments.push({ from, to, a: ordered[0], b: ordered[1], midY: my, mesh: name });
      }
    }
  }
  return segments;
}

const marks = {
  center: paintedSegments(["world-road-markings:center", "world-junction-centerlines"]),
  lane: paintedSegments(["world-road-markings:lane", "osm-graph-lane-dividers"]),
  edge: paintedSegments(["world-road-markings:edge"]),
};

// No rendered world-road-markings stripe may intersect any crosswalk OBB
for (const meshName of ["nijo-rotary-lane-divider", "world-road-markings:center", "world-road-markings:lane", "world-road-markings:edge"]) {
  const mesh = scene.getObjectByName(meshName);
  const vertex = mesh.geometry.attributes.position;
  const indices = mesh.geometry.index.array;
  const cwBoxes = (network.overlays.roads.crosswalks ?? []).map((cw) => {
    const s0 = cw.stripes?.[0];
    if (!s0) return null;
    const pts = cw.stripes.flat();
    const y = pts.reduce((sum, p) => sum + p[1], 0) / pts.length;
    const ax = s0[1][0] - s0[0][0], az = s0[1][2] - s0[0][2], alen = Math.hypot(ax, az) || 1;
    const ux = ax / alen, uz = az / alen, vx = -uz, vz = ux;
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const p of pts) {
      const u = p[0] * ux + p[2] * uz, v = p[0] * vx + p[2] * vz;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    return { id: cw.id, y, ux, uz, vx, vz, minU, maxU, minV, maxV };
  }).filter(Boolean);
  for (let i = 0; i < indices.length; i += 6) {
    const i0 = indices[i], i1 = indices[i + 2];
    const x = (vertex.getX(i0) + vertex.getX(i0 + 1) + vertex.getX(i1) + vertex.getX(i1 + 1)) * 0.25;
    const y = (vertex.getY(i0) + vertex.getY(i1)) * 0.5;
    const z = (vertex.getZ(i0) + vertex.getZ(i0 + 1) + vertex.getZ(i1) + vertex.getZ(i1 + 1)) * 0.25;
    for (const cw of cwBoxes) {
      if (Math.abs(y - cw.y) >= 2.0) continue;
      const u = x * cw.ux + z * cw.uz;
      const v = x * cw.vx + z * cw.vz;
      assert.ok(!(u > cw.minU + 0.05 && u < cw.maxU - 0.05 && v > cw.minV + 0.05 && v < cw.maxV - 0.05),
        `${meshName} stripe midpoint overlaps crosswalk ${cw.id}`);
    }
  }
}

const lanes = network.trafficPaths.filter((lane) => lane.role === "main");
const interpolate = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const heading = (a, b) => Math.atan2(b[0] - a[0], b[1] - a[1]);
const degreesBetween = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b))) * 180 / Math.PI;

function nodeSpan(s) {
  let left = 0, right = nodes.length - 1;
  while (left + 1 < right) {
    const mid = (left + right) >> 1;
    if (nodes[mid].s <= s) left = mid;
    else right = mid;
  }
  return { left, right, t: (s - nodes[left].s) / Math.max(1e-6, nodes[right].s - nodes[left].s) };
}

function referenceAt(s) {
  const { left, right, t } = nodeSpan(s);
  return interpolate(routeReferencePath[left], routeReferencePath[right], t);
}

function onMainCarriageway(segment) {
  const s = (segment.from + segment.to) * 0.5;
  const { left, right, t } = nodeSpan(s);
  const node = nodes[left];
  const [tx, tz] = route.path.getTangent(s);
  const mx = (segment.a[0] + segment.b[0]) * 0.5;
  const mz = (segment.a[1] + segment.b[1]) * 0.5;
  const latPt = (p) => (node.x - p[0]) * tz + (p[1] - node.z) * tx;
  const segLat = latPt([mx, mz]);
  const active = lanes.filter((l) => l.active[left] && l.active[right]);
  if (!active.length) return true;
  const activeLats = active.map((l) => latPt(interpolate(l.points[left], l.points[right], t)));
  const minA = Math.min(...activeLats);
  const maxA = Math.max(...activeLats);
  return segLat >= minA - 3.6 && segLat <= maxA + 3.6;
}

function surfaceAt(s) {
  const { left, right, t } = nodeSpan(s);
  return interpolate(network.surfacePath[left], network.surfacePath[right], t);
}

function angleOnStraight(segment) {
  if (!onMainCarriageway(segment)) return 0;
  const { from, to, a, b } = segment;
  const start = referenceAt(from), end = referenceAt(to);
  if (degreesBetween(heading(referenceAt(from - 4), start), heading(end, referenceAt(to + 4))) >= 2) return 0;
  const surfStart = surfaceAt(from), surfEnd = surfaceAt(to);
  if (degreesBetween(heading(surfaceAt(from - 4), surfStart), heading(surfEnd, surfaceAt(to + 4))) >= 2) return 0;
  return degreesBetween(heading(a, b), heading(surfStart, surfEnd));
}

const areas = [
  { name: "千本御池", range: [425, 600], minimum: [65, 105, 205], junction: "千本御池" },
  { name: "二条駅前", range: [570, 825], minimum: [140, 150, 180], junction: "二条駅東口" },
  { name: "千本三条", range: [840, 995], minimum: [85, 35, 175], junction: "千本三条" },
  { name: "四条大宮", range: [1650, 1790], minimum: [58, 3, 115], junction: "四条大宮" },
  { name: "大宮跨線橋北端", range: [3410, 3580], minimum: [105, 105, 80] },
  { name: "大宮跨線橋南端", range: [3960, 4085], minimum: [75, 100, 40] },
  { name: "九条大宮", range: [4320, 4530], minimum: [45, 60, 170], junction: "九条大宮" },
  { name: "千本十条", range: [5720, 5905], minimum: [45, 30, 160] },
  { name: "城南宮道", range: [8340, 8585], minimum: [45, 35, 260] },
];

const centerZebraGaps = centerMarkingGaps(network, nodeYAtS);
for (const { name, range: [start, end], minimum, junction } of areas) {
  const light = network.signals.find((s) => s.name === junction);
  const turn = light && network.turnIntersections.find((t) => Math.abs(t.s - light.s) < 22);
  const junctionS = turn ? route.path.closestS([turn.x, turn.z], light.s, 50).s : light?.s;
  for (const [index, kind] of ["center", "lane", "edge"].entries()) {
    const segments = marks[kind].filter((row) => row.from >= start && row.to <= end);
    let length = segments.reduce((sum, { a, b }) => sum + Math.hypot(a[0] - b[0], a[1] - b[1]), 0);
    if (kind === "center") {
      for (const gap of centerZebraGaps) {
        const overlap = Math.min(end, gap.to) - Math.max(start, gap.from);
        if (overlap > 0) length += overlap;
      }
    }
    assert.ok(length > minimum[index], `${name}: only ${length.toFixed(1)} m of visible ${kind} paint`);
    const maxAllowedAngle = kind === "center" ? 10 : kind === "edge" ? 22 : (name === "二条駅前" ? 31 : 10);
    const maxAngle = Math.max(0, ...segments.map(angleOnStraight));
    assert.ok(maxAngle < maxAllowedAngle, `${name}: ${kind} deviates ${maxAngle.toFixed(1)}° on a straight road`);
    if (junctionS != null) {
      assert.ok(!segments.some((row) => row.to > junctionS - 2 && row.from < junctionS + 2),
        `${name}: ${kind} is painted inside the junction`);
    }
  }
}

function crossSectionAt(node, segments) {
  const [tx, tz] = route.path.getTangent(node.s);
  const lateral = ([x, z]) => (node.x - x) * tz + (z - node.z) * tx;
  const paint = segments.filter((row) => row.from <= node.s && node.s < row.to)
    .map((row) => lateral(interpolate(row.a, row.b, (node.s - row.from) / (row.to - row.from))));
  return { lateral, paint };
}

// A joint at the end of a strip is valid. Parallel paint in the same
// lane is not. Check the actual rendered through-stripes at Koga.
for (const s of [10700, 10777]) {
  const node = nodes.find(n => n.s >= s);
  const { paint } = crossSectionAt(node, marks.center);
  assert.equal(paint.length, 1, `Expected one centre stripe at ${s}m`);
  assert.ok(paint[0] > 1.35 && paint[0] < 2.3, `Centre stripe enters the lane at ${s}m`);
}
function distanceToSegment(x, z, a, b) {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz || 1)));
  return Math.hypot(a[0] + t * dx - x, a[1] + t * dz - z);
}

// The eastbound turn pocket at Senbon-Oike shares the median with
// westbound through traffic. Both directions must fit side by side.
const [east, west] = ["968042876-2", "968070115-0"].map(id =>
  network.trafficGraph.edges.find(edge => edge.id === `way-${id}-f-lane-0`).points.map(([x, , z]) => [x, z]));
for (const [x, z] of east) {
  for (let i = 1; i < west.length; i++) {
    assert.ok(distanceToSegment(x, z, west[i - 1], west[i]) > 3.2, "Senbon-Oike opposing lanes converge");
  }
}

// These samples are on the outer bus lane of a taper and the skew
// approach beside the elevated road, respectively.
for (const [kind, x, y, z] of [
  ["lane", 25.317, -0.53, -3970.594],
  ["edge", -1160.529, -21.116, 3006.73],
]) {
  for (const { a, b, midY } of marks[kind]) {
    if (Math.abs(y - midY) > 2) continue;
    assert.ok(distanceToSegment(x, z, a, b) > 1.25,
      `${kind} stripe crosses a traffic lane near ${x}, ${z}`);
  }
}
const roads = network.overlays.roads;
for (const bar of roads.stopLines) {
  for (const walk of roads.crosswalks) {
    for (const stripe of walk.stripes) {
      if (Math.abs(bar.quad[0][0] - stripe[0][0]) > 30 || Math.abs(bar.quad[0][2] - stripe[0][2]) > 30) continue;
      assert.ok(!barCrossesStripe(bar.quad, stripe), `${bar.id} overlaps ${walk.id}`);
    }
  }
}
for (const stop of network.stops) {
  const { x, z, heading } = stop.pose;
  const [a, , b] = stop.frame;
  const cx = (a[0] + b[0]) / 2, cz = (a[1] + b[1]) / 2;
  const along = (cx - x) * Math.sin(heading) + (cz - z) * Math.cos(heading);
  assert.ok(Math.abs(along + 4.335) < 0.002, `Frame not centred on docked body at ${stop.name}`);
  assert.ok(stop.anchor.side * stop.dockLateral >= 0, `Dock moves away from ${stop.name}`);
  for (const { from, to, a, b } of marks.center) {
    if (to < stop.s - 20 || from > stop.s + 10) continue;
    for (const [px, pz] of [a, b]) {
      const longitudinal = (px - cx) * Math.sin(heading) + (pz - cz) * Math.cos(heading);
      if (Math.abs(longitudinal) > 6) continue;
      const lateral = (pz - cz) * Math.sin(heading) - (px - cx) * Math.cos(heading);
      assert.ok(Math.abs(lateral) > 1.37, `Frame crosses centre stripe at ${stop.name}`);
    }
  }
}

// Check route-wide edge enclosure, route-wide centerline positioning, and Shijō-Ōmiya dividers
const edges = marks.edge.toSorted((a, b) => a.from - b.from);
let nextEdge = 0, nearby = [];
const shijoShift = (network.signals.find((s) => s.name === "四条大宮")?.s ?? 1706.951) - 1706.951;
const shijoDirections = new Set();

for (const [i, node] of nodes.entries()) {
  while (nextEdge < edges.length && edges[nextEdge].from <= node.s) nearby.push(edges[nextEdge++]);
  nearby = nearby.filter((segment) => segment.to > node.s);
  const { lateral, paint } = crossSectionAt(node, nearby);
  if (node.s >= 674 && node.s <= 679) {
    assert.ok(paint.some((x) => x > 0), "The Nijo Station edge line must continue along the paved shoulder after the crossing");
  }
  const active = lanes.filter((lane) => lane.active[i]);
  if (!active.length) continue;
  const activeLats = active.map((lane) => lateral(lane.points[i]));
  const minActive = Math.min(...activeLats);
  const maxActive = Math.max(...activeLats);
  for (const edge of paint) {
    assert.ok(!(edge > minActive + 0.10 && edge < maxActive - 0.10),
      `At ${node.s.toFixed(1)} m the outer edge line crosses inside active lanes (edge ${edge.toFixed(2)}, range [${minActive.toFixed(2)}, ${maxActive.toFixed(2)}])`);
  }

  // Route-wide centerline positioning check (must stay strictly between forward and reverse active lanes)
  const fActive = active.filter((l) => l.direction === 1);
  const rActive = active.filter((l) => l.direction === -1);
  if (fActive.length && rActive.length) {
    const centers = crossSectionAt(node, marks.center).paint;
    for (const c of centers) {
      if (c < minActive - 1.0 || c > maxActive + 1.0) continue;
      for (const lane of active) {
        assert.ok((c - lateral(lane.points[i])) * lane.direction > -0.15,
          `At ${node.s.toFixed(1)} m ${lane.id} is on the wrong side of the centerline (center=${c.toFixed(2)}, lane=${lateral(lane.points[i]).toFixed(2)})`);
      }
    }
  }

  if (node.s >= 1720 + shijoShift && node.s <= 1754 + shijoShift) {
    const dividers = crossSectionAt(node, marks.lane).paint;
    for (const direction of [1, -1]) {
      const side = active.filter((lane) => lane.direction === direction);
      if (node.s >= 1732 + shijoShift && node.s <= 1748 + shijoShift && side.length >= 2) {
        const sLats = side.map((l) => lateral(l.points[i]));
        const lo = Math.min(...sLats), hi = Math.max(...sLats);
        if (dividers.some((x) => x > lo - 0.1 && x < hi + 0.1)) shijoDirections.add(direction);
      }
      if (node.s < 1685 || node.s > 1755 + shijoShift) {
        if (side.length === 1 && !active.some((l) => active.filter((o) => o.direction === l.direction).length >= 2)) {
          assert.ok(!dividers.some((x) => x > minActive - 0.5 && x < maxActive + 0.5),
            "A lane divider should end where the adjacent lane ends");
        }
      }
    }
  }
}
assert.equal(shijoDirections.size, 2, "Both directions must have a visible divider between the active Shijo lanes");

{
  const rawMarkings = network.overlays?.roads?.laneMarkings ?? [];
  const rawStops = network.overlays?.roads?.stopLines ?? [];
  const rawArrows = network.overlays?.roads?.pavementArrows ?? [];
  const rawIslands = network.overlays?.roads?.channelizingIslands ?? [];
  assert.ok(!rawStops.some((s) => s.id === "stop-way-1376905075-2-f-lane-0"), "Short residential oneway stop line must be suppressed");
  const hachijoBad = rawMarkings.filter(
    (m) => m.id?.startsWith("edge:27427868:0") || m.id?.startsWith("edge:27427872:0"),
  ).some((m) => (m.points ?? []).some((p) => p[2] >= -1074 && p[2] <= -1058));
  assert.ok(!hachijoBad, "Hachijo-Omiya edge lines must not penetrate the junction box");
  assert.ok(!rawMarkings.some((m) => Number(m.wayId) === 157229537), "Excluded pedestrian underpass way 157229537 must have no markings");
  assert.ok(!rawMarkings.some((m) => m.kind === "center" && Number(m.wayId) === 117085111), "Narrow T22 canal path way 117085111 must have no centerline");
  assert.ok(rawMarkings.filter((m) => m.kind === "lane" && (m.wayId === 28461363 || m.wayId === 531152683)).length >= 6, "Gojo-dori T-junction lane dividers must remain intact");
  assert.ok(rawArrows.length >= 15, `Expected compiled pavementArrows, got ${rawArrows.length}`);
  assert.ok(rawIslands.length >= 10, `Expected Phase 4 channelizingIslands, got ${rawIslands.length}`);
}
console.log("Unified World road markings passed unit tests, 9 Kyoto locations, route-wide centerline accuracy, and edge enclosure.");
