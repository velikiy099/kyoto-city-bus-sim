import assert from "node:assert/strict";
import fs from "node:fs";
import { Scene } from "three";
import { createRouteRuntime } from "../src/route/routeData.js";
import { centerMarkingGaps, junctionMarkingGaps, roadMarkingGaps, routeBoundaryMarkings, routeBoundaryRows } from "../src/route/roadMarkings.js";
import { PlateauWorldRenderer } from "../src/world/declarative/PlateauWorldRenderer.js";
import { loadPipelineContext } from "./lib/pipeline-context.mjs";

const { paths } = loadPipelineContext("kyoto-18");
const network = JSON.parse(fs.readFileSync(paths.drivingNetwork, "utf8"));
const { nodes, routeReferencePath } = network;
const { route } = createRouteRuntime({}, network);
// The frontage streets on both sides of Ōmiya-dōri and the eastbound
// driveway on Kujō-dōri have their own junctions, beside this service.
const boundaryGaps = [...roadMarkingGaps(network), ...junctionMarkingGaps(network, s => {
  const i = nodes.findIndex(node => node.s >= s);
  return (nodes[i] ?? nodes.at(-1)).y;
})];
for (const [kind, s, nearbyJunction] of [
  ["center", 3991.1, "osm:2090717801"], ["center", 3997.7, "osm:306332352"],
  ["lane", 4753.4, "osm:1712604651"],
]) {
  assert.ok(network.overlays.roads.junctionMarkings.some(j => j.node === nearbyJunction));
  assert.ok(network.junctionMarkingVisits.every(j => j.node !== nearbyJunction));
  assert.ok(routeBoundaryMarkings(network).some(m => m.kind === kind && s >= m.from && s <= m.to &&
    [...routeBoundaryRows(m, nodes, boundaryGaps)].some(row => row.marked && Math.abs(s - row.s) < 1)),
  `The service carriageway must retain its ${kind} marking beside ${nearbyJunction}`);
}
const scene = new Scene();
// Encode route distance in the height of each vertex. The same renderer and
// triangle indices as the game determine which strips actually have paint.
const renderer = new PlateauWorldRenderer(scene, {
  routeData: route, routePath: route.path, routeHeightAtS: s => s, terrainHeightAtWorld: () => 0,
});
await renderer.load({ layers: [{ id: "transportation", url: "data:application/json,%7B%22features%22%3A%5B%5D%7D" }] });

function paintedSegments(kind) {
  const geometry = scene.getObjectByName(`plateau-lane-markings:${kind}`).geometry;
  const vertex = geometry.attributes.position, indices = geometry.index.array;
  const offset = kind === "edge" ? 0.05 : 0.052;
  const middle = i => [(vertex.getX(i) + vertex.getX(i + 1)) / 2, (vertex.getZ(i) + vertex.getZ(i + 1)) / 2];
  const segments = [];
  for (let i = 0; i < indices.length; i += 6) {
    const first = indices[i], last = indices[i + 2];
    const from = vertex.getY(first) - offset, to = vertex.getY(last) - offset;
    if (to > from + 0.001) segments.push({ from, to, a: middle(first), b: middle(last) });
  }
  return segments;
}

const marks = { center: paintedSegments("center"), edge: paintedSegments("edge"), lane: paintedSegments("lane") };
for (const gap of roadMarkingGaps(network, route)) {
  for (const [kind, segments] of Object.entries(marks)) {
    assert.ok(!segments.some(row => row.from < gap.to - 0.01 && row.to > gap.from + 0.01),
      `Rendered ${kind} stripe crosses a marking gap at ${gap.from.toFixed(1)} m`);
  }
}
const lanes = network.trafficPaths.filter(lane => lane.role === "main");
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
  return { left, right, t: (s - nodes[left].s) / (nodes[right].s - nodes[left].s) };
}

function referenceAt(s) {
  const { left, right, t } = nodeSpan(s);
  return interpolate(routeReferencePath[left], routeReferencePath[right], t);
}

// Use a road's reference direction only where the road itself is straight.
// A legitimate corner should survive this test; a spike in the stripe should not.
function angleOnStraight(segment) {
  const { from, to, a, b } = segment;
  const start = referenceAt(from), end = referenceAt(to);
  if (degreesBetween(heading(referenceAt(from - 4), start), heading(end, referenceAt(to + 4))) >= 2) return 0;
  return degreesBetween(heading(a, b), heading(start, end));
}

// The minimum lengths are metres of indexed triangles, summed over the lanes
// and sides. Check coverage separately so deleting a damaged line cannot pass.
const areas = [
  { name: "千本御池", range: [425, 600], minimum: [65, 105, 205], junction: "千本御池" },
  { name: "二条駅前", range: [570, 825], minimum: [140, 150, 285], junction: "二条駅東口" },
  { name: "千本三条", range: [840, 995], minimum: [85, 35, 175], junction: "千本三条" },
  { name: "四条大宮", range: [1650, 1790], minimum: [60, 3, 120], junction: "四条大宮" },
  { name: "大宮跨線橋北端", range: [3410, 3580], minimum: [105, 105, 80] },
  { name: "大宮跨線橋南端", range: [3960, 4085], minimum: [75, 100, 40] },
  { name: "九条大宮", range: [4320, 4530], minimum: [45, 60, 170], junction: "九条大宮" },
  { name: "千本十条", range: [5720, 5905], minimum: [45, 30, 160] },
  { name: "城南宮道", range: [8340, 8585], minimum: [45, 35, 260] },
];

const centerZebraGaps = centerMarkingGaps(network, s => {
  const i = nodes.findIndex(node => node.s >= s);
  return (nodes[i] ?? nodes.at(-1)).y;
});
for (const { name, range: [start, end], minimum, junction } of areas) {
  const light = network.signals.find(s => s.name === junction);
  const turn = light && network.turnIntersections.find(t => Math.abs(t.s - light.s) < 22);
  const junctionS = turn ? route.path.closestS([turn.x, turn.z], light.s, 50).s : light?.s;
  for (const [index, kind] of ["center", "lane", "edge"].entries()) {
    const segments = marks[kind].filter(row => row.from >= start && row.to <= end);
    let length = segments.reduce((sum, { a, b }) => sum + Math.hypot(a[0] - b[0], a[1] - b[1]), 0);
    if (kind === "center") {
      for (const gap of centerZebraGaps) {
        const overlap = Math.min(end, gap.to) - Math.max(start, gap.from);
        if (overlap > 0) length += overlap;
      }
    }
    assert.ok(length > minimum[index], `${name}: only ${length.toFixed(1)} m of visible ${kind} paint`);
    const maxAngle = Math.max(...segments.map(angleOnStraight));
    assert.ok(maxAngle < (kind === "edge" ? 22 : 10), `${name}: ${kind} deviates ${maxAngle.toFixed(1)}° on a straight road`);
    if (junctionS != null) {
      assert.ok(!segments.some(row => row.to > junctionS - 2 && row.from < junctionS + 2),
        `${name}: ${kind} is painted inside the junction`);
    }
  }
}

function crossSectionAt(node, segments) {
  const [tx, tz] = route.path.getTangent(node.s);
  const lateral = ([x, z]) => (node.x - x) * tz + (z - node.z) * tx;
  const paint = segments.filter(row => row.from <= node.s && node.s < row.to)
    .map(row => lateral(interpolate(row.a, row.b, (node.s - row.from) / (row.to - row.from))));
  return { lateral, paint };
}

// Each rendered dash must belong to a physically adjacent pair. Check its
// actual position, so even overlapping strokes from two different pairs fail.
const paintedPairs = new Set();
for (const { from, to, a, b } of marks.lane) {
  const s = (from + to) / 2;
  const { left, right, t } = nodeSpan(s);
  const [tx, tz] = route.path.getTangent(s);
  const lateral = ([x, z]) => z * tx - x * tz;
  const stripe = lateral(interpolate(a, b, 0.5));
  const expected = [];
  for (const direction of [1, -1]) {
    const active = lanes.filter(lane => lane.direction === direction && lane.active[left] && lane.active[right])
      .map(lane => ({ lane, position: lateral(interpolate(lane.points[left], lane.points[right], t)) }))
      .sort((a, b) => a.position - b.position);
    for (let i = 1; i < active.length; i++) {
      const prev = active[i - 1], curr = active[i];
      if (Math.abs((prev.position + curr.position) / 2 - stripe) < 0.2) {
        expected.push(`${prev.lane.id}/${curr.lane.id}`);
      }
    }
  }
  assert.equal(expected.length, 1, `At ${s.toFixed(1)} m the stripe must separate exactly one pair of adjacent lanes`);
  const key = `${from}/${to}/${expected[0]}`;
  assert.ok(!paintedPairs.has(key), `At ${s.toFixed(1)} m the divider for ${expected[0]} is painted twice`);
  paintedPairs.add(key);
}

// A one-way bus lane can be in the middle of two other lanes. Their lane
// numbers need not follow their order across the road.
{
  const points = x => [[x, 0], [x, 20]];
  const oneWay = {
    nodes: [{ s: 0 }, { s: 20 }], path: points(0), sections: [{ from: 0, to: 20, lanesF: 3, lanesB: 0 }],
    trafficPaths: [0, -3.2, 3.2].map((x, lane) => ({ role: "main", direction: 1, lane, points: points(x) })),
  };
  const painted = routeBoundaryMarkings(oneWay).filter(marking =>
    [...routeBoundaryRows(marking, oneWay.nodes, [])].some(row => row.paint));
  assert.deepEqual(painted.map(({ first, second }) => (first.points[0][0] + second.points[0][0]) / 2).sort((a, b) => a - b),
    [-1.6, 1.6], "Paint a divider on each side of a central one-way bus lane");
}

// Check the whole route: a taper that narrows a road before a junction can
// otherwise put its edge line through the middle of a live opposing lane.
const edges = marks.edge.toSorted((a, b) => a.from - b.from);
let nextEdge = 0, nearby = [];
const shijoDirections = new Set();
for (const [i, node] of nodes.entries()) {
  while (nextEdge < edges.length && edges[nextEdge].from <= node.s) nearby.push(edges[nextEdge++]);
  nearby = nearby.filter(segment => segment.to > node.s);
  const { lateral, paint } = crossSectionAt(node, nearby);
  if (node.s >= 670 && node.s <= 675) {
    assert.ok(paint.some(x => x > 0), "The Nijo Station edge line must continue along the paved shoulder after the crossing");
  }
  const active = lanes.filter(lane => lane.active[i]);
  for (const edge of paint) {
    for (const lane of active) {
      const x = lateral(lane.points[i]);
      assert.ok(edge < 0 ? x >= edge - 0.10 : x <= edge + 0.10,
        `At ${node.s.toFixed(1)} m the outer line crosses active ${lane.id} (lateral ${edge.toFixed(1)}, lane ${x.toFixed(1)})`);
    }
  }
  if (!areas.some(({ range: [from, to] }) => from <= node.s && node.s <= to)) continue;
  for (const center of crossSectionAt(node, marks.center).paint) {
    for (const lane of active) {
      assert.ok((center - lateral(lane.points[i])) * lane.direction > 0,
        `At ${node.s.toFixed(1)} m ${lane.id} is on the wrong side of the center line`);
    }
  }
  // Away from the crossing at Shijo the two active physical lanes are 0
  // and 2. A missing nominal lane 1 must not erase their common divider.
  const shijoShift = (network.signals.find(s => s.name === "四条大宮")?.s ?? 1706.951) - 1706.951;
  if (node.s < 1720 + shijoShift || node.s > 1754 + shijoShift) continue;
  const dividers = crossSectionAt(node, marks.lane).paint;
  for (const direction of [1, -1]) {
    const side = active.filter(lane => lane.direction === direction);
    if (node.s >= 1735 + shijoShift && node.s <= 1744 + shijoShift && side.length === 2) {
      const midpoint = (lateral(side[0].points[i]) + lateral(side[1].points[i])) / 2;
      if (dividers.some(x => Math.abs(midpoint - x) < 0.20)) shijoDirections.add(direction);
    }
    if (node.s < 1723 + shijoShift || node.s > 1750 + shijoShift) {
      assert.equal(side.length, 1, "The Shijo approach and exit each return to one lane per direction");
      assert.equal(dividers.length, 0, "A lane divider should end where the adjacent lane ends");
    }
  }
}
assert.equal(shijoDirections.size, 2, "Both directions must have a visible divider between the active Shijo lanes");
console.log("Rendered markings passed at nine Kyoto locations; all visible edge lines enclose the active lanes.");
