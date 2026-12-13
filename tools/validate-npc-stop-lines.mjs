import assert from "node:assert/strict";
import fs from "node:fs";
import { Scene } from "three";
import { createRouteRuntime } from "../src/route/routeData.js";
import { createGraphRuntime, RouteCursor } from "../src/world/traffic/graph.js";
import { createJunctionPriority } from "../src/world/traffic/junctionPriority.js";
import { idmAcceleration, SIGNAL_STOP_GAP } from "../src/world/traffic/dynamics.js";
import { bindPaintedStopSigns, bindTrafficStopLines, npcRedStopGap, projectRouteStopLines } from "../src/world/traffic/stopLines.js";
import { buildRoadStopLines } from "../src/world/traffic/roadStopLines.js";
import { buildSignals } from "../src/world/traffic/signals.js";
import { RoutePath } from "../src/route/path.js";
import { loadPipelineContext, resolveRoot } from "./lib/pipeline-context.mjs";

// The same World intersection serves two perpendicular routes. Crossing it
// changes only the service's distance and chosen approach, never the lines.
const centerNode = { id: "center", point: [0, 0], signal: true, incoming: [], outgoing: [] };
const fixture = { nodes: [centerNode], edges: [] };
for (const [id, x, z] of [["south", 0, -50], ["west", -50, 0]]) {
  const points = [[x, 0, z], [0, 0, 0]];
  const edge = { id, wayId: id, segmentIndex: 0, direction: 1, lane: 0, points,
    roadWidth: 6.4, length: 50, from: id, to: "center" };
  fixture.nodes.push({ id, point: [x, z], incoming: [], outgoing: [id] });
  fixture.edges.push(edge);
  centerNode.incoming.push(id);
}
const testBars = buildRoadStopLines(fixture, []), unchanged = structuredClone(testBars);
for (const edge of fixture.edges) {
  const route = new RoutePath(edge.points.map(([x, , z]) => [x, z]));
  const service = [{ s: 50 }];
  projectRouteStopLines(service, route, testBars, fixture);
  assert.equal(service[0].stopLineId, "stop-" + edge.id);
  assert.equal(service[0].stopLineS, 41);
  const overpass = [{ s: 50 }];
  projectRouteStopLines(overpass, route, testBars, fixture, [6, 6]);
  assert.equal(overpass[0].stopLineId, undefined, "a bus on a different deck does not obey paint below it");
}
assert.deepEqual(testBars, unchanged);

// An upstream stop sign on a lateral road has a real stripe on its own
// approach only. Its target on the independently trimmed NPC lane touches it.
const signed = structuredClone(fixture);
signed.nodes[0].signal = false;
Object.assign(signed.edges[0], { junctionControl: "stop", junctionStopDistance: 29 });
const signLines = buildRoadStopLines(signed, []);
assert.deepEqual(signLines.map(l => l.approachEdges), [["south"]]);
assert.equal(signLines[0].kind, "stop");
const trimmed = { edges: [{ ...signed.edges[0], points: [[0, 0, -45], [0, 0, -3]], length: 42 }] };
bindPaintedStopSigns(trimmed, signLines);
assert.equal(trimmed.edges[0].junctionStopDistance, 24);

const ctx = loadPipelineContext("kyoto-18");
const network = JSON.parse(fs.readFileSync(process.argv[2] ?? resolveRoot(ctx.paths.drivingNetwork), "utf8"));
const world = createRouteRuntime({}, network);
const path = world.route.path;
const lines = world.drivingNetwork.overlays.roads.stopLines;
const runtime = createGraphRuntime(network.trafficGraph);
bindTrafficStopLines(runtime, world.drivingNetwork);
const red = { shouldNpcStop: () => true };
const green = { shouldNpcStop: () => false };

assert.deepEqual(lines, network.overlays.roads.stopLines);
assert.ok(network.signals.every(signal => lines.some(l => l.id === signal.stopLineId)),
  "every service stop target is a painted physical line");
const internal = new Set(network.trafficGraph.edges.filter(edge => edge.insideSignalJunction).map(edge => edge.id));
assert.ok(internal.size > 0);
assert.ok(lines.every(line => !line.approachEdges.some(id => internal.has(id))), "no bar between the two carriageways");
const approachesWithPaint = lines.flatMap(l => l.approachEdges);
assert.equal(new Set(approachesWithPaint).size, approachesWithPaint.length, "each approach has one painted bar");

function onStripe(line, point) {
  const [a, b, c] = line.quad;
  const dx = b[0] - a[0], dz = b[2] - a[2], length = Math.hypot(dx, dz);
  const x = point.x - (a[0] + c[0]) / 2, z = point.z - (a[2] + c[2]) / 2;
  return Math.abs(x * dz - z * dx) / length < 0.005 && Math.abs(x * dx + z * dz) / length < length / 2 + 0.05;
}

// The northbound approach to Kujō-Shinsenbon meets the painted pedestrian
// crossing at the exit of the bus's left turn. A red queue must stay behind it.
const northbound = runtime.paths.get("way-968070110-0-r-lane-0");
const [kujoStop] = northbound.signalStops;
const kujoPaint = lines.find(line => line.approachEdges.includes(northbound.id));
assert.equal(kujoStop.node, northbound.edge.to);
const north = runtime.sample(northbound, kujoStop.distance);
const crossingPaint = network.overlays.roads.crosswalks.find(c => c.id === "crosswalk-sidewalk-466050450-5");
const ahead = ([x, , z]) => (x - north.x) * Math.sin(kujoStop.heading) + (z - north.z) * Math.cos(kujoStop.heading);
assert.ok(crossingPaint.stripes.flat().every(vertex => ahead(vertex) > 1), "the entire crossing is ahead of the bar");
assert.ok(onStripe(kujoPaint, north));

// The side street at Hishizuma crosses Fushimi-Muko before its graph connector.
// Its stop bar, signal phase and reservation must agree about where vehicles wait.
const skew = runtime.paths.get("way-770934613-10-f-lane-0");
const skewExit = "way-118264772-10-r-lane-0";
const bar = lines.find(line => line.approachEdges.includes(skew.id));
const start = runtime.sample(skew, skew.junctionEntryDistance);
assert.ok(onStripe(bar, start));
assert.ok(path.closestS([start.x, start.z]).lateral < -3.4, "stop before crossing the bus lane");
assert.equal(skew.signalStops[0].heading, runtime.edgeEndHeading.get(skew.id));
function skewPriority(busS, carDistance) {
  const priority = createJunctionPriority(runtime, path, green, world.elevationAt);
  const cursor = new RouteCursor(runtime, skew, carDistance, [skew.id, skewExit], 0, true);
  cursor.ensureHorizon(60);
  const car = { active: true, v: 2, cursor, length: 4.5 };
  const [x, z] = path.getPoint(busS), [tx, tz] = path.getTangent(busS);
  priority.update([car], { x, z, s: busS, speed: 4, heading: Math.atan2(tx, tz) }, 0);
  return { carStop: priority.npc(car)?.stopDistance, busStop: priority.busTarget(busS) };
}
const busFirst = skewPriority(10409.6, 0);
assert.ok(busFirst.carStop >= 0 && busFirst.carStop + 2.25 < skew.junctionEntryDistance);
assert.equal(busFirst.busStop, null);
const carFirst = skewPriority(10385, 12);
assert.equal(carFirst.carStop, undefined);
assert.ok(carFirst.busStop >= 10385 && carFirst.busStop < 10397);
for (const [name, edgeId] of [
  ["四条大宮", "way-296684661-4-f-lane-0"],
  ["五条大宮", "way-531155907-1-f-lane-0"],
  ["大宮七条", "way-296206310-11-f-lane-0"],
]) {
  const signal = network.signals.find(signal => signal.name === name);
  const stripe = lines.find(line => line.id === signal.stopLineId);
  const item = runtime.paths.get(edgeId);
  assert.equal(item.signalStops.length, 1);
  const distance = item.signalStops[0].distance;
  const cut = runtime.sample(item, distance);
  assert.ok(onStripe(stripe, cut), `${name} NPC arc position must touch the paint`);
  const [x, z] = path.getPoint(signal.stopLineS);
  assert.ok(onStripe(stripe, { x, z }), `${name} bus arc position must touch the same paint`);
  const vehicleLength = 4.5;
  const startDist = distance - vehicleLength / 2 - 40;
  let cursor;
  if (startDist >= 0) {
    cursor = new RouteCursor(runtime, item, startDist);
  } else {
    const prevEdge = [...runtime.edgeById.values()].find(
      (e) => e.wayId === item.edge.wayId && e.direction === item.edge.direction && e.lane === 0
        && (runtime.connectorsByEdge.get(e.id) ?? []).some((c) => c.to === edgeId),
    );
    const prevPath = prevEdge && runtime.paths.get(prevEdge.id);
    const conn = prevEdge && (runtime.connectorsByEdge.get(prevEdge.id) ?? []).find((c) => c.to === edgeId);
    const connLen = conn ? (runtime.paths.get(conn.id)?.length ?? 0) : 0;
    cursor = new RouteCursor(runtime, prevPath, Math.max(0, prevPath.length + connLen + startDist), [prevEdge.id, edgeId], 0, true);
    cursor.ensureHorizon(80);
  }
  let speed = 8;
  for (let step = 0; step < 2400; step++) {
    const gap = npcRedStopGap(cursor, vehicleLength, red, step / 60);
    speed = Math.max(0, speed + idmAcceleration(speed, 10, gap, 0) / 60);
    cursor.advance(speed / 60);
  }
  assert.equal(speed, 0);
  assert.ok(Math.abs(npcRedStopGap(cursor, vehicleLength, red, 40) - SIGNAL_STOP_GAP) < 0.3);
  assert.equal(npcRedStopGap(cursor, vehicleLength, green, 40), Infinity);
  const pastCursor = new RouteCursor(runtime, item, distance - vehicleLength / 2 + 0.01);
  assert.equal(npcRedStopGap(pastCursor, vehicleLength, red, 40), Infinity, `passed stripe at ${name}`);
}
const median = runtime.paths.get("way-531155903-0-f-lane-0");
assert.equal(median.signalStops, undefined, "no second red-light stop in the Gojō-Ōmiya median");
for (const direction of ["f", "r"]) {
  const inside = runtime.paths.get(`way-296206310-6-${direction}-lane-0`);
  assert.equal(inside.signalStops, undefined, "no stop in the 15 m link between the side streets at Ōmiya-Hanayachō");
}

// Every approach that previously obeyed a signal still has a stop point on
// its edge or on every permitted movement from that edge, including service roads.
for (const item of runtime.paths.values()) {
  const node = item.edge && runtime.nodeById.get(item.edge.to);
  if (!node?.signal || internal.has(item.id) || item.length < 12 || item.signalStops?.length) continue;
  const choices = runtime.connectorsByEdge.get(item.id) ?? [];
  assert.ok(choices.length && choices.every(c => runtime.paths.get(c.id).signalStops?.length), item.id);
}
const service = runtime.paths.get("way-162566115-0-f-lane-0");
assert.equal(service.signalStops[0].distance, service.length - 9);

// Wide intersections must place approach stop bars on the approach edge upstream of
// their crosswalks rather than spilling onto connectors inside the junction.
for (const [edgeId, cwId] of [
  ["way-117159107-0-f-lane-0", "crosswalk-907636921-1"],
  ["way-64515548-8-f-lane-0", "crosswalk-466074121-1"],
  ["way-531152683-4-f-lane-0", "crosswalk-五条大宮-2"],
]) {
  const approach = runtime.paths.get(edgeId);
  const [stop] = approach.signalStops ?? [];
  assert.ok(stop && stop.distance > 0 && stop.distance < approach.length, `${edgeId} stop must lie on approach edge`);
  const barSample = runtime.sample(approach, stop.distance);
  const cw = network.overlays.roads.crosswalks.find(c => c.id === cwId);
  assert.ok(cw, `missing crosswalk ${cwId}`);
  const aheadMin = Math.min(...cw.stripes.flat().map(([x, , z]) =>
    (x - barSample.x) * Math.sin(stop.heading) + (z - barSample.z) * Math.cos(stop.heading)));
  assert.ok(aheadMin > 1, `${edgeId} stop bar must precede ${cwId}`);
}
// Gojō-Ōmiya crosswalks must frame the outside of the intersection rather than
// overlapping the Ōmiya-dōri median road surface.
const gojoMedian = runtime.paths.get("way-531155903-0-f-lane-0");
const [medXs, medZs] = [gojoMedian.points.map(p => p[0]), gojoMedian.points.map(p => p[2])];
const [mx0, mx1, mz0, mz1] = [Math.min(...medXs) - 1.5, Math.max(...medXs) + 1.5, Math.min(...medZs), Math.max(...medZs)];
for (const cw of network.overlays.roads.crosswalks) {
  assert.equal(cw.stripes.flat().some(([x, , z]) => x >= mx0 && x <= mx1 && z >= mz0 && z <= mz1), false,
    `${cw.id} overlaps Gojō-Ōmiya median`);
}

// Connector-bound stop bars: npcRedStopGap measures cleanly across the seam,
// and junctionPriority treats a car stopped behind the bar as not yet inside.
const connFixture = createGraphRuntime({
  nodes: [
    { id: "nS", point: [0, 60], incoming: [], outgoing: ["eS"] },
    { id: "nN", point: [0, -60], incoming: ["eN"], outgoing: [] },
    { id: "nW", point: [-60, 0], incoming: [], outgoing: ["eW"] },
    { id: "nE", point: [60, 0], incoming: ["eE"], outgoing: [] },
    { id: "nC", point: [0, 0], signal: true, incoming: ["eS", "eW"], outgoing: ["eN", "eE"] },
  ],
  edges: [
    { id: "eS", wayId: "ns", direction: 1, lane: 0, laneCount: 1, from: "nS", to: "nC", points: [[0, 0, 60], [0, 0, 14]] },
    { id: "eN", wayId: "ns", direction: 1, lane: 0, laneCount: 1, from: "nC", to: "nN", points: [[0, 0, -14], [0, 0, -60]] },
    { id: "eW", wayId: "ew", direction: 1, lane: 0, laneCount: 1, from: "nW", to: "nC", points: [[-60, 0, 0], [-14, 0, 0]] },
    { id: "eE", wayId: "ew", direction: 1, lane: 0, laneCount: 1, from: "nC", to: "nE", points: [[14, 0, 0], [60, 0, 0]] },
  ],
  connectors: [
    { id: "cNS", node: "nC", from: "eS", to: "eN", turn: false, turnDirection: "straight", points: [[0, 0, 14], [0, 0, -14]] },
    { id: "cWE", node: "nC", from: "eW", to: "eE", turn: false, turnDirection: "straight", points: [[-14, 0, 0], [14, 0, 0]] },
  ],
});
const eSItem = connFixture.paths.get("eS"), cNSItem = connFixture.paths.get("cNS");
cNSItem.signalStops = [{ distance: 4, node: "nC", heading: Math.PI }];
const connGap = npcRedStopGap({ entries: [{ item: eSItem }, { item: cNSItem }], distance: eSItem.length - 10 }, 4, red, 0);
assert.ok(Math.abs(connGap - 12) < 0.001);
assert.ok(Math.abs(npcRedStopGap({ entries: [{ item: cNSItem }], distance: 0 }, 4, red, 0) - 2) < 1e-9);

const ewPath = new RoutePath([[-60, 0], [60, 0]]);
const connSignals = { shouldNpcStop: (nodeId, heading) => nodeId === "nC" && Math.abs(Math.cos(heading)) > 0.5 };
const connPriority = createJunctionPriority(connFixture, ewPath, connSignals);
const makeConnCar = dist => ({
  active: true, v: 0, length: 4.5, width: 1.8, height: 1.8,
  cursor: new RouteCursor(connFixture, cNSItem, dist, ["cNS", "eN"], 0, true),
});
connPriority.update([makeConnCar(1.0)], { x: -30, z: 0, s: 30, speed: 5, heading: Math.PI / 2 }, 0);
assert.equal(connPriority.busTarget(30), null, "NPC stopped before connector red stop bar must not block green cross traffic");
connPriority.update([makeConnCar(6.0)], { x: -30, z: 0, s: 30, speed: 5, heading: Math.PI / 2 }, 0);
assert.ok(connPriority.busTarget(30) != null, "NPC past connector stop bar inside junction must still be cleared");

// At Fushimi-Muko / Hishizuma-jinja-mae-higashi (osm:605450262), both opposing
// cross-street approaches must share the cross signal phase and oppose the main road.
const hishiSignals = buildSignals(new Scene(), path, { world: network, signals: network.signals });
hishiSignals.attachNodes(runtime);
const hishiSig = hishiSignals.signals.find(s => s.signalNodes?.includes("osm:605450262"));
assert.ok(hishiSig, "osm:605450262 signal must be mapped");
let hishiPhaseDiffs = 0;
for (let t = 0; t < 42; t += 2) {
  hishiSig.phase = 0;
  hishiSignals.update(t === 0 ? 0.001 : t);
  const c1 = hishiSignals.shouldNpcStop("osm:605450262", runtime.edgeEndHeading.get("way-770934613-10-f-lane-0"), t);
  const c2 = hishiSignals.shouldNpcStop("osm:605450262", runtime.edgeEndHeading.get("way-770934613-11-r-lane-0"), t);
  const m1 = hishiSignals.shouldNpcStop("osm:605450262", runtime.edgeEndHeading.get("way-118264772-10-f-lane-0"), t);
  assert.equal(c1, c2, `Opposing cross approaches at osm:605450262 disagreed at t=${t}`);
  if (c1 !== m1) hishiPhaseDiffs++;
}
assert.ok(hishiPhaseDiffs > 10, "Cross approaches at osm:605450262 must run on the cross phase");

console.log("NPC stop-line alignment, divided intersections and unmarked approaches passed.");
