import assert from "node:assert/strict";
import fs from "node:fs";
import { createRouteRuntime } from "../src/route/routeData.js";
import { createGraphRuntime, RouteCursor } from "../src/world/traffic/graph.js";
import { createJunctionPriority } from "../src/world/traffic/junctionPriority.js";
import { idmAcceleration, SIGNAL_STOP_GAP } from "../src/world/traffic/dynamics.js";
import { bindTrafficStopLines, npcRedStopGap, resolveRoadStopLines } from "../src/world/traffic/stopLines.js";
import { loadPipelineContext, resolveRoot } from "./lib/pipeline-context.mjs";

// Legacy JSON has only quads, including a second graph bar well inside the junction.
function marking(id, kind, x, z, heading, y = 0) {
  const tx = Math.sin(heading), tz = Math.cos(heading);
  const quad = [[-3, -0.225], [3, -0.225], [3, 0.225], [-3, 0.225]].map(([lateral, along]) => [
    x - lateral * tz + along * tx, y, z + lateral * tx + along * tz,
  ]);
  return { id, kind, routeS: z, quad };
}
const legacyLines = [
  marking("main", "route", 0, 15, 0),
  marking("duplicate", "graph", 0, 32, 0),
  marking("crossing", "graph", 0, 32, Math.PI / 2),
  marking("opposing", "graph", 0, 32, Math.PI),
  marking("parallel-road", "graph", 8, 32, 0),
  marking("overpass", "graph", 0, 32, 0, 6),
];
const legacy = { signals: [{ s: 35 }], overlays: { roads: { stopLines: legacyLines } } };
assert.deepEqual(resolveRoadStopLines(legacy, { getPoint: s => [0, s] }), legacyLines.filter(l => l.id !== "duplicate"));

const ctx = loadPipelineContext("kyoto-18");
const network = JSON.parse(fs.readFileSync(resolveRoot(ctx.paths.drivingNetwork), "utf8"));
const originalLines = network.overlays.roads.stopLines;
const world = createRouteRuntime({}, network);
const path = world.route.path;
const lines = world.drivingNetwork.overlays.roads.stopLines;
const runtime = createGraphRuntime(network.trafficGraph);
bindTrafficStopLines(runtime, world.drivingNetwork, path);
const red = { shouldNpcStop: () => true };
const green = { shouldNpcStop: () => false };

assert.deepEqual(resolveRoadStopLines(network, path), lines, "loading a newly compiled map must preserve its markings");

// The northbound approach to Kujō-Shinsenbon meets the painted pedestrian
// crossing at the exit of the bus's left turn. A red queue must stay behind it.
const northbound = runtime.paths.get("way-968070110-0-r-lane-0");
const [kujoStop] = northbound.signalStops;
const kujoPaint = lines.find(line => line.signalNode === northbound.edge.to);
assert.equal(kujoStop.node, northbound.edge.to);
const north = runtime.sample(northbound, kujoStop.distance);
const crossingPaint = network.overlays.roads.crosswalks.find(c => c.id === "crosswalk-sidewalk-466050450-5");
const ahead = ([x, , z]) => (x - north.x) * Math.sin(kujoStop.heading) + (z - north.z) * Math.cos(kujoStop.heading);
assert.ok(crossingPaint.stripes.flat().every(vertex => ahead(vertex) > 1), "the entire crossing is ahead of the bar");
assert.ok(Math.abs(kujoPaint.quad.reduce((sum, point) => sum + ahead(point), 0) / 4) < 0.01);
for (const id of ["stop-line-graph-9", "stop-line-graph-124", "stop-line-route-23"]) {
  assert.deepEqual(lines.find(l => l.id === id), originalLines.find(l => l.id === id));
}

// The side street at Hishizuma crosses Fushimi-Muko before its graph connector.
// Its stop bar, signal phase and reservation must agree about where vehicles wait.
const skew = runtime.paths.get("way-770934613-10-f-lane-0");
const skewExit = "way-118264772-10-r-lane-0";
const bar = lines.find(line => line.approachEdge === skew.id);
const start = runtime.sample(skew, skew.junctionEntryDistance);
assert.ok(Math.hypot(start.x - (bar.quad[0][0] + bar.quad[2][0]) / 2,
  start.z - (bar.quad[0][2] + bar.quad[2][2]) / 2) < 0.01);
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
for (const id of ["stop-line-graph-78", "stop-line-graph-79", "stop-line-graph-94"]) {
  assert.ok(!lines.some(line => line.id === id), `duplicate route marking ${id}`);
}
for (const [name, edgeId] of [
  ["四条大宮", "way-296684661-3-f-lane-0"],
  ["五条大宮", "way-531155907-0-f-lane-0"],
  ["大宮七条", "way-296206310-9-f-lane-0"],
]) {
  const signal = network.signals.find(signal => signal.name === name);
  const stripe = lines.find(line => line.kind === "route" && line.routeS === signal.stopLineS);
  const item = runtime.paths.get(edgeId);
  assert.equal(item.signalStops.length, 1);
  const distance = item.signalStops[0].distance;
  const cut = runtime.sample(item, distance);
  // Both endpoints of the paint's centre segment are midpoints of its short sides.
  const [a, b, c, d] = stripe.quad;
  const ax = (a[0] + d[0]) / 2, az = (a[2] + d[2]) / 2;
  const dx = (b[0] + c[0]) / 2 - ax, dz = (b[2] + c[2]) / 2 - az;
  const paintError = Math.abs((cut.x - ax) * dz - (cut.z - az) * dx) / Math.hypot(dx, dz);
  assert.ok(paintError < 0.005, `${name} NPC arc position must touch the paint`);
  const vehicleLength = 4.5;
  const cursor = new RouteCursor(runtime, item, distance - vehicleLength / 2 - 40);
  let speed = 8;
  for (let step = 0; step < 2400; step++) {
    const gap = npcRedStopGap(cursor, vehicleLength, red, step / 60);
    speed = Math.max(0, speed + idmAcceleration(speed, 10, gap, 0) / 60);
    cursor.advance(speed / 60);
  }
  assert.equal(speed, 0);
  assert.ok(Math.abs(npcRedStopGap(cursor, vehicleLength, red, 40) - SIGNAL_STOP_GAP) < 0.3);
  assert.equal(npcRedStopGap(cursor, vehicleLength, green, 40), Infinity);
  cursor.distance = distance - vehicleLength / 2 + 0.01;
  assert.equal(npcRedStopGap(cursor, vehicleLength, red, 40), Infinity, `passed stripe at ${name}`);
}
const median = runtime.paths.get("way-531155903-0-f-lane-0");
assert.equal(median.signalStops, undefined, "no second red-light stop in the Gojō-Ōmiya median");

// Every approach that previously obeyed a signal still has a stop point on
// its edge or on every permitted movement from that edge, including service roads.
for (const item of runtime.paths.values()) {
  const node = item.edge && runtime.nodeById.get(item.edge.to);
  if (!node?.signal || item.length < 12 || item.signalStops?.length) continue;
  const choices = runtime.connectorsByEdge.get(item.id) ?? [];
  assert.ok(choices.length && choices.every(c => runtime.paths.get(c.id).signalStops?.length), item.id);
}
const service = runtime.paths.get("way-162566115-0-f-lane-0");
assert.equal(service.signalStops[0].distance, service.length - 9);

const approach = runtime.paths.get("way-63124503-2-f-lane-0");
const choices = runtime.connectorsByEdge.get(approach.id).map(c => runtime.paths.get(c.id));
const straight = choices.find(c => c.signalStops[0].distance > 0);
const turning = choices.find(c => c.signalStops[0].distance < 0);
assert.ok(straight && turning, "respect the real bar on the connector and the unmarked turning movement");
const crossing = { entries: [{ item: approach }, { item: straight }], distance: approach.length - 10 };
const gap = npcRedStopGap(crossing, 4, red, 0);
assert.ok(Math.abs(gap - (8 + straight.signalStops[0].distance)) < 0.001);
assert.equal(npcRedStopGap({ entries: [{ item: straight }], distance: 0 }, 4, red, 0), gap - 10);

console.log("NPC stop-line alignment, divided intersections and unmarked approaches passed.");
