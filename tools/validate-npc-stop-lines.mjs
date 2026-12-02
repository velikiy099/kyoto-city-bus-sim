import assert from "node:assert/strict";
import fs from "node:fs";
import { createRouteRuntime } from "../src/route/routeData.js";
import { createGraphRuntime, RouteCursor } from "../src/world/traffic/graph.js";
import { createJunctionPriority } from "../src/world/traffic/junctionPriority.js";
import { idmAcceleration, SIGNAL_STOP_GAP } from "../src/world/traffic/dynamics.js";
import { bindPaintedStopSigns, bindTrafficStopLines, npcRedStopGap, projectRouteStopLines } from "../src/world/traffic/stopLines.js";
import { buildRoadStopLines } from "../src/world/traffic/roadStopLines.js";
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
  ["四条大宮", "way-296684661-3-f-lane-0"],
  ["五条大宮", "way-531155907-0-f-lane-0"],
  ["大宮七条", "way-296206310-9-f-lane-0"],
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

const approach = runtime.paths.get("way-117159107-0-f-lane-0");
const choices = runtime.connectorsByEdge.get(approach.id).map(c => runtime.paths.get(c.id));
const straight = choices.find(c => c.signalStops[0].distance > 0);
const turning = choices.find(c => c.signalStops[0].distance < 0);
assert.ok(straight && turning, "respect the real bar on the connector and the unmarked turning movement");
const crossing = { entries: [{ item: approach }, { item: straight }], distance: approach.length - 10 };
const gap = npcRedStopGap(crossing, 4, red, 0);
assert.ok(Math.abs(gap - (8 + straight.signalStops[0].distance)) < 0.001);
assert.ok(Math.abs(npcRedStopGap({ entries: [{ item: straight }], distance: 0 }, 4, red, 0) - (gap - 10)) < 1e-9);

console.log("NPC stop-line alignment, divided intersections and unmarked approaches passed.");
