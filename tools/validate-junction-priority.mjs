import assert from "node:assert/strict";
import { createJunctionQueue } from "../src/world/traffic/junctionQueue.js";
import { Scene } from "three";
import { RoutePath } from "../src/route/path.js";
import { createGraphRuntime, RouteCursor } from "../src/world/traffic/graph.js";
import { createJunctionPriority, yieldsTo } from "../src/world/traffic/junctionPriority.js";
import { BUS_FRONT_OFFSET } from "../src/world/traffic/dynamics.js";
import { createTrafficAgents } from "../src/world/traffic/agents.js";
import { BusPhysics } from "../src/bus/busPhysics.js";

const point = (x, z) => [x, 0, z];
const edge = (id, from, to, start, end) => ({ id, from, to, points: [start, end] });
const stem = (id, start, end) => edge(id, id, "junction", start, end);
const north = stem("north", point(1.8, -65), point(1.8, -5));
const east = stem("east", point(65, 1.8), point(5, 1.8));
const west = stem("west", point(-65, -1.8), point(-5, -1.8));
const south = stem("south", point(-1.8, 65), point(-1.8, 5));
const outS = edge("exitSouth", "junction", "s", point(1.8, 5), point(1.8, 65));
const outW = edge("exitWest", "junction", "w", point(-5, 1.8), point(-65, 1.8));
const outN = edge("exitNorth", "junction", "n", point(-1.8, -5), point(-1.8, -65));
const outE = edge("exitEast", "junction", "e", point(5, -1.8), point(65, -1.8));
const connector = (from, to, turnDirection = "straight") => ({
  id: from.id + "-" + to.id, node: "junction", from: from.id, to: to.id, turnDirection,
  points: turnDirection === "straight" ? [from.points[1], to.points[0]] : [from.points[1], point(0, 0), point(0, 0), to.points[0]],
});
const links = [connector(north, outS), connector(east, outW), connector(south, outN), connector(south, outE, "right"), connector(west, outE)];
const node = { id: "junction", point: [0, 0], incoming: ["north", "east", "south", "west"], outgoing: ["exitSouth", "exitWest", "exitNorth", "exitEast"] };
const path = new RoutePath([[0, -65], [0, 65]]);
function fixture(northTags = {}, eastTags = {}, nodeTags = {}, servicePath = path) {
  const rt = createGraphRuntime({ nodes: [{ ...node, ...nodeTags }], edges: [
    { ...north, ...northTags }, { ...east, ...eastTags }, south, west, outS, outW, outN, outE,
  ], connectors: links });
  let red = null;
  const rules = createJunctionPriority(rt, servicePath, { shouldNpcStop: (_, h) => red != null && Math.abs(red - h) < 0.1 });
  function car(edge, to, v = 5, fromEnd = 12) {
    const item = rt.paths.get(edge.id);
    const cursor = new RouteCursor(rt, item, item.length - fromEnd, [edge.id, to.id], 0, true);
    cursor.ensureHorizon(50);
    return { active: true, cursor, length: 4.5, v };
  }
  function bus(distance = 10, speed = 5) {
    const s = 60 - BUS_FRONT_OFFSET - distance;
    return { x: 0, z: s - 65 + 1.765, s, speed, heading: 0 };
  }
  const away = { x: 200, z: 200, heading: 0, speed: 0, s: 0 };
  function waiting(a) { return Number.isFinite(rules.npc(a)?.stopDistance); }
  return { rt, rules, car, bus, away, waiting, light: h => { red = h; } };
}

for (const [northTags, eastTags, busShouldYield] of [
  [{}, {}, true], // equal roads: the eastbound side of the map is on the southbound driver's left
  [{ roadWidth: 9 }, { roadWidth: 7 }, true], // small width differences do not establish precedence
  [{ roadWidth: 10 }, { roadWidth: 5 }, false],
  [{ roadWidth: 5 }, { roadWidth: 10 }, true],
  [{ priorityRoad: true, roadWidth: 4 }, { roadWidth: 10 }, false],
  [{}, { junctionControl: "give_way" }, false],
]) {
  const f = fixture(northTags, eastTags);
  const eastCar = f.car(east, outW), northCar = f.car(north, outS), b = f.bus();
  f.rules.update([eastCar], b, 10);
  assert.equal(f.rules.busTarget(b.s) != null, busShouldYield, "Bus must use the same entry precedence as other vehicles");
  assert.equal(f.waiting(eastCar), !busShouldYield, "NPC should yield to the bus when the bus has precedence");
  f.rules.update([northCar, eastCar], f.away, 10);
  assert.equal(f.waiting(northCar), busShouldYield);
  assert.equal(f.waiting(eastCar), !busShouldYield);
}
// The same physical approach has two distinct visits on a loop. A stop
// served on the first lap and an NPC's precedence apply afresh on the next.
const loopPath = new RoutePath([[0, -65], [0, 65], [55, 65], [55, -65], [0, -65], [0, 65]]);
const loop = fixture({ junctionControl: "stop", junctionStopDistance: 53 }, {}, {}, loopPath);
const loopBus = loop.bus(7.6, 3);
for (const lap of [0, 370]) {
  loopBus.s = loop.bus(7.6, 3).s + lap;
  loopBus.speed = 3;
  loop.rules.update([], loopBus, lap);
  assert.ok(Math.abs(loop.rules.busTarget(loopBus.s) - loopBus.s) < 0.02, "The stop sign applies on each lap");
  loopBus.speed = 0;
  loop.rules.update([], loopBus, lap + 0.1);
  assert.equal(loop.rules.busTarget(loopBus.s), null);
  loop.rules.update([loop.car(east, outW)], loopBus, lap + 0.2);
  assert.notEqual(loop.rules.busTarget(loopBus.s), null, "An approaching priority vehicle is recognized on both laps");
}
const returnPath = new RoutePath([[0, -65], [0, 65], [3, 75], [-1.8, 65], [-1.8, -65]]);
const returning = fixture({}, {}, {}, returnPath);
const through = returning.bus(12, 5);
returning.rules.update([returning.car(east, outW)], through, 0);
assert.notEqual(returning.rules.busTarget(through.s), null);
const returnS = returnPath.length - 80, [rx, rz] = returnPath.getPoint(returnS);
returning.rules.update([returning.car(east, outW)], { x: rx, z: rz, heading: Math.PI, s: returnS, speed: 5 }, 1);
assert.equal(returning.rules.busTarget(returnS), null, "Recompute left-side priority for the opposite approach");
returning.rules.update([returning.car(west, outE)], { x: rx, z: rz, heading: Math.PI, s: returnS, speed: 5 }, 2);
assert.notEqual(returning.rules.busTarget(returnS), null);
const early = fixture(), movingBus = early.bus(35, 10);
const priorityCar = early.car(east, outW, 4, 28);
early.rules.update([priorityCar], movingBus, 1);
assert.equal(early.rules.busTarget(movingBus.s), null, "A possible future conflict is not a mandatory stop");
assert.ok(early.rules.busSpeed() < movingBus.speed, "Slow gently before the accelerating car enters the junction");
const nearlyThrough = early.bus(4, 10), distantCar = early.car(east, outW, 2, 52);
early.rules.update([distantCar], nearlyThrough, 2);
assert.equal(early.rules.busSpeed(), Infinity, "The bus can clear before the distant car arrives");
early.rules.update([early.car(east, outW, 0, 28)], movingBus, 3);
assert.equal(early.rules.busSpeed(), Infinity, "A parked car is not an approaching priority vehicle");
early.rules.update([early.car(south, outN, 4, 28)], movingBus, 4);
assert.equal(early.rules.busSpeed(), Infinity, "Opposing through lanes remain independent");
const broad = fixture({ roadWidth: 3.5 }, { roadWidth: 9 });
const slowBus = broad.bus(0);
broad.rules.update([], slowBus, 0);
assert.equal(broad.rules.busSpeed(), 2.5, "Enter an obviously wider cross street slowly even when empty");

const signed = fixture({ junctionControl: "stop", junctionStopDistance: 53 });
const b = signed.bus(7.6, 3), cross = signed.car(east, outW);
signed.rules.update([], b, 0);
assert.ok(Math.abs(signed.rules.busTarget(b.s) - b.s) < 0.01, "Use the mapped stop sign before the edge end");
b.speed = 0;
signed.rules.update([], b, 0.1);
assert.equal(signed.rules.busTarget(b.s), null);
signed.rules.update([cross], b, 0.2);
assert.notEqual(signed.rules.busTarget(b.s), null, "After stopping the bus still yields to cross traffic");
signed.rules.reset();
b.speed = 2;
signed.rules.update([], b, 0.3);
assert.notEqual(signed.rules.busTarget(b.s), null, "A checkpoint reset must clear completed stops");
const nc = signed.car(north, outS, 2, 9.85);
signed.rules.update([nc], signed.away, 0.4);
assert.equal(signed.waiting(nc), true);
nc.v = 0;
signed.rules.update([nc], signed.away, 0.5);
assert.equal(signed.waiting(nc), false);
const upstream = fixture({ junctionControl: "stop", junctionStopDistance: 6 });
const remoteSign = upstream.car(north, outS, 2, 59);
remoteSign.cursor.entries.length = 1; // ordinary route horizon ends before the junction
upstream.rules.update([remoteSign], upstream.away, 0);
assert.ok(upstream.waiting(remoteSign), "Detect a nearby stop sign even when the junction itself is beyond the horizon");

const lit = fixture({ junctionControl: "stop" }, {}, { signal: true });
const side = lit.car(east, outW), greenBus = lit.bus();
lit.light(-Math.PI / 2);
lit.rules.update([side], greenBus, 0);
assert.equal(lit.rules.busTarget(greenBus.s), null, "A green approach does not yield to a red approach or stop sign");
lit.rules.update([lit.car(east, outW, 4, 28)], lit.bus(35, 10), 0.5);
assert.equal(lit.rules.busSpeed(), Infinity, "A red approach does not cap a green bus's speed");
const turner = lit.car(south, outE);
lit.rules.update([turner], greenBus, 1);
assert.equal(lit.waiting(turner), true, "An opposing right turn yields to the through bus at green");
assert.ok(lit.rules.npc(turner).stopDistance < turner.cursor.remainingOnCurrent() - turner.length / 2,
  "At green, wait with the nose upstream of the turn while an oncoming bus passes");
const stagingTurn = lit.car(south, outE, 0, 1.95);
lit.rules.update([stagingTurn], greenBus, 2);
assert.equal(lit.waiting(stagingTurn), true, "Even after entry, wait before crossing the oncoming lane");
assert.equal(lit.rules.busTarget(greenBus.s), null, "The through driver need not stop for a staged right turn");
const greenStuck = lit.car(east, outW, 0, 2);
greenStuck.cursor.advance(4);
const signalPin = lit.bus(1.5, 0);
lit.light(-Math.PI / 2);
lit.rules.update([greenStuck], signalPin, 2.5, new Set([greenStuck]));
assert.equal(lit.rules.busTarget(signalPin.s), null, "Allow the bus to clear on green when the pinned crossing vehicle is stopped for it");
lit.light(0);
lit.rules.update([greenStuck], signalPin, 3, new Set([greenStuck]));
assert.notEqual(lit.rules.busTarget(signalPin.s), null, "Do not release a pinned turn when the bus itself has a red signal");
lit.light(-Math.PI / 2);
const crossingCar = lit.car(east, outW, 0, 12);
crossingCar.cursor.advance(15);
lit.rules.update([crossingCar], greenBus, 3);
assert.notEqual(lit.rules.busTarget(greenBus.s), null, "A crossing vehicle occupies the shared section until its tail clears");
crossingCar.cursor.advance(6.9);
lit.rules.update([crossingCar], greenBus, 4);
assert.equal(lit.rules.busTarget(greenBus.s), null, "A vehicle still on its connector can have cleared the bus's path");
assert.equal(lit.rules.busSpeed(), Infinity, "Restore road speed when the crossing car has cleared");
const base = { edge: {}, heading: 0, right: true, signal: true };
assert.equal(yieldsTo(base, { ...base, heading: Math.PI, right: false }), true);
assert.equal(yieldsTo(base, { ...base, heading: Math.PI }), false);

// Four equal approaches all have traffic on their left. Following the rule
// indefinitely leaves all four stopped. Release a single driver, then clear
// the remaining pairwise conflicts in ordinary left-side order.
const circle = fixture(), fleet = [[north, outS], [west, outE], [south, outN], [east, outW]]
  .map(([from, to]) => circle.car(from, to, 0, 3));
circle.rules.update(fleet.slice(0, 1), circle.away, 1);
circle.rules.update(fleet, circle.away, 2);
const chosen = fleet.filter(a => !circle.waiting(a));
assert.deepEqual(chosen, [fleet[0]], "Let the first arrival break a fully stopped cycle");
chosen[0].v = 0.5;
circle.rules.update(fleet, circle.away, 3);
assert.equal(circle.waiting(chosen[0]), false, "Do not revoke the decision during launch");
for (let step = 0; step < fleet.length; step++) {
  const moving = fleet.filter(a => a.active && !circle.waiting(a));
  assert.ok(moving.length, "The remaining queue must drain");
  moving.forEach(a => { a.active = false; });
  circle.rules.update(fleet, circle.away, 4 + step);
  if (!fleet.some(a => a.active)) break;
}
// One approach must yield to a clearly wider road; the three other
// dependencies are ordinary left-side priority. The wider approach can be
// waved through without releasing the earlier arrival from the narrow road.
const mixed = fixture({ roadWidth: 3.75 }, { roadWidth: 6.4 });
const mixedFleet = [[north, outS], [east, outW], [south, outN], [west, outE]]
  .map(([from, to]) => mixed.car(from, to, 0, 4.9));
mixed.rules.update(mixedFleet.slice(0, 1), mixed.away, 0);
mixed.rules.update(mixedFleet, mixed.away, 1);
assert.deepEqual(mixedFleet.filter(actor => !mixed.waiting(actor)), [mixedFleet[1]],
  "Break the cycle at a left-side wait and keep the narrower road stopped");
mixedFleet[1].v = 0.5;
mixed.rules.update(mixedFleet, mixed.away, 2);
assert.ok(mixed.waiting(mixedFleet[0]), "The narrow road still owes priority during the wider road's launch");
const pair = fixture(), lhs = pair.car(north, outS, 0, 3), rhs = pair.car(east, outW, 0, 3);
pair.rules.update([lhs, rhs], pair.away, 0);
assert.ok(pair.waiting(lhs) && !pair.waiting(rhs), "Two stopped cars use normal left-side precedence");

// Successive signed intersections are separate visits, even while the rear
// of the bus still occupies the preceding junction.
const ab = { ...edge("ab", "a", "b", point(0, 1), point(0, 6)), junctionControl: "stop" };
const na = { ...edge("na", "n", "a", point(0, -40), point(0, -2)), junctionControl: "stop" };
const beyond = edge("bs", "b", "s", point(0, 9), point(0, 50));
const js = (id, z, from, to) => ({ id, point: [0, z], incoming: [from.id], outgoing: [to.id] });
const graph = createGraphRuntime({ nodes: [js("a", 0, na, ab), js("b", 7, ab, beyond)], edges: [na, ab, beyond],
  connectors: [[na, ab], [ab, beyond]].map(([f, t]) => ({ ...connector(f, t), node: f.to, points: [f.points[1], t.points[0]] })) });
const row = createJunctionPriority(graph, path, { shouldNpcStop: () => false });
for (const [nose, speed, shouldStop] of [[-3, 1, true], [-2.7, 0, false], [0, 1, true], [5.3, 1, true], [5.3, 0, false], [12, 2, false]]) {
  const s = nose + 65 - BUS_FRONT_OFFSET;
  row.update([], { x: 0, z: s - 65 + 1.765, heading: 0, s, speed }, 0);
  assert.equal(row.busTarget(s) !== null, shouldStop, `Successive sign at bus nose z=${nose}, v=${speed}`);
}
// Run the demo pedals and rear-axle bus physics through both stop signs.
globalThis.window = { addEventListener() {} };
const { limitSignalApproach } = await import("../src/debug.js");
delete globalThis.window;
row.reset();
const drivenBus = new BusPhysics(0, -25, 0);
drivenBus.v = 4;
const haltedAt = [];
for (let f = 0; f < 3600 && drivenBus.z < 12; f++) {
  const s = drivenBus.z + 65;
  row.update([], { s, x: 0, z: drivenBus.z + 1.765, heading: 0, speed: drivenBus.v }, f / 60);
  const target = row.busTarget(s), axes = { steer: 0, throttle: 1, brake: 0 };
  if (target !== null) limitSignalApproach(drivenBus, target - s, axes, 1 / 60);
  const wasMoving = drivenBus.v > 0;
  drivenBus.step(1 / 60, axes);
  if (wasMoving && drivenBus.v === 0) haltedAt.push(drivenBus.z + BUS_FRONT_OFFSET);
}
assert.equal(haltedAt.length, 2);
for (const [i, line] of [-2, 6].entries()) assert.ok(haltedAt[i] <= line && haltedAt[i] > line - 1.6);
assert.ok(drivenBus.z > 10, "The demo must depart after the second sign");

// At Jonangumichi a stopped bus that has pulled past its yielding position
// can pin a truck in the junction. If it is still possible for the truck to
// proceed, or another incoming priority vehicle is moving, continue waiting.
const jam = fixture();
const stuckTruck = jam.car(south, outE, 0, 2);
stuckTruck.cursor.advance(4);
const deepBus = jam.bus(0.8, 0);
jam.rules.update([stuckTruck], deepBus, 0);
assert.notEqual(jam.rules.busTarget(deepBus.s), null);
jam.rules.update([stuckTruck], deepBus, 1, new Set([stuckTruck]));
assert.equal(jam.rules.busTarget(deepBus.s), null, "Allow the bus to make room if the turning truck is stopped for it");
const arriving = jam.car(east, outW, 4, 8);
jam.rules.update([stuckTruck, arriving], deepBus, 2, new Set([stuckTruck]));
assert.notEqual(jam.rules.busTarget(deepBus.s), null, "Respect newly approaching priority traffic during recovery");

// A short median like Kujo-Omiya cannot store a follower behind a right
// turner. Let traffic use the available space on wider medians and resume as
// soon as the lead vehicle clears the exit.
function medianGap(length, followerLength, destination, leadSection, sameSignal = true) {
  const outer = edge("approach", "n", "first", point(0, -30), point(0, -10));
  const middle = edge("median", "first", "second", point(0, 0), point(0, length));
  const right = edge("right", "second", "w", point(-8, length + 6), point(-40, length + 6));
  const straight = edge("straight", "second", "s", point(0, length + 10), point(0, length + 40));
  const links = [[outer, middle, "straight"], [middle, right, "right"], [middle, straight, "straight"]]
    .map(([a, b, turn]) => ({ ...connector(a, b, turn), node: a.to }));
  const rt = createGraphRuntime({ nodes: [{ id: "first", signal: true }, { id: "second", signal: true }],
    edges: [outer, middle, right, straight], connectors: links });
  const { queueGap } = createJunctionQueue(rt, { sameSignal: () => sameSignal }, 3.2);
  const actor = (size, via) => ({ active: true, length: size,
    cursor: new RouteCursor(rt, rt.paths.get(outer.id), 0, [outer.id, middle.id, via], 0, true) });
  const follower = actor(followerLength, "right"), lead = actor(4.5, destination);
  follower.cursor.ensureHorizon(90);
  lead.cursor.ensureHorizon(90);
  const ahead = lead.cursor.entries.slice(0, leadSection).reduce((s, e) => s + e.item.length, 1);
  lead.cursor.advance(ahead);
  return queueGap(follower, new Map([[lead.cursor.current.id, [lead]]]));
}
for (const section of [1, 2, 3]) {
  assert.equal(medianGap(6, 4.5, "right", section), 17.75, "Leave space while the leader turns");
}
assert.equal(medianGap(6, 4.5, "right", 4), Infinity, "The follower resumes after the turn clears");
assert.equal(medianGap(6, 4.5, "straight", 2), Infinity, "A through car can proceed with normal headway");
assert.equal(medianGap(13, 4.5, "right", 2), Infinity, "The median can store a second car");
assert.ok(Number.isFinite(medianGap(13, 10.5, "right", 2)), "The same median cannot hold a bus");
assert.equal(medianGap(6, 4.5, "right", 2, false), Infinity, "Distinct signals govern separate intersections");

function simulate(f, actors, seconds, observe) {
  const traffic = createTrafficAgents(new Scene(), path, f.rt, {}, { shouldNpcStop: () => false },
    { spawnPoints: [], seedInitial() {}, update() {} });
  const cars = actors.map((origin, i) => {
    const car = traffic.agents[i], pose = origin.cursor.pose();
    Object.assign(car, { active: true, cursor: origin.cursor, v: origin.v, displayHeading: pose.heading });
    car.outer.position.set(pose.x, pose.y + 0.04, pose.z);
    car.outer.rotation.y = pose.heading;
    return car;
  });
  for (let step = 0; step < seconds * 60; step++) {
    traffic.update(1 / 60, 0, [32, 32, 1.495], 0, 0, 32);
    observe(cars);
  }
  return cars;
}
mixedFleet[1].v = 0;
const mixedExits = new Set();
simulate(mixed, mixedFleet, 30, cars => {
  cars.forEach((car, i) => { if (car.cursor.current.edge?.from === "junction" && car.cursor.distance > 3) mixedExits.add(i); });
});
assert.equal(mixedExits.size, 4, "All four cars must cross after the wider road clears");
const crossroad = fixture();
const all = [[north, outS], [west, outE], [south, outN], [east, outW]]
  .map(([from, to]) => crossroad.car(from, to, 0, 3));
const cleared = new Set();
simulate(crossroad, all, 30, cars => {
  cars.forEach((c, i) => { if (c.cursor.current.edge?.from === "junction" && c.cursor.distance > 3) cleared.add(i); });
});
assert.equal(cleared.size, 4, "All four simulated vehicles must actually clear the junction");
const signTest = fixture({ junctionControl: "stop" });
let minimum = Infinity, finished = false;
simulate(signTest, [signTest.car(north, outS, 6, 25)], 30, ([c]) => {
  if (c.cursor.current.id === north.id) minimum = Math.min(minimum, c.v);
  if (c.cursor.current.id === outS.id) finished = true;
});
assert.equal(minimum, 0, "An NPC must come to a complete stop at the sign");
assert.ok(finished, "An NPC must continue through an empty junction after stopping");

// Non-transitive 3-way standstill: wide North right-turner yields to narrow
// South straight, South yields to medium East, East yields to wide North.
// Fallback breaks the cycle by releasing a non-right-turning cycle member.
const nonTransRt = createGraphRuntime({
  nodes: [{ ...node }],
  edges: [{ ...north, roadWidth: 16 }, { ...east, roadWidth: 10 }, { ...south, roadWidth: 6 }, west, outS, outW, outN, outE],
  connectors: [...links, connector(north, outW, "right")],
});
const nonTransRules = createJunctionPriority(nonTransRt, path, { shouldNpcStop: () => false });
const ntCar = (edge, to) => {
  const item = nonTransRt.paths.get(edge.id);
  const cursor = new RouteCursor(nonTransRt, item, item.length - 4, [edge.id, to.id], 0, true);
  cursor.ensureHorizon(50);
  return { active: true, cursor, length: 4.5, width: 1.82, height: 1.8, v: 0 };
};
const ntFleet = [ntCar(north, outW), ntCar(south, outN), ntCar(east, outW)];
nonTransRules.update(ntFleet, { x: 200, z: 200, heading: 0, speed: 0, s: 0 }, 0);
assert.equal(Number.isFinite(nonTransRules.npc(ntFleet[2])?.stopDistance), false,
  "Fallback must release the widest straight member of a non-transitive cycle");
assert.equal(Number.isFinite(nonTransRules.npc(ntFleet[0])?.stopDistance), true,
  "Do not force a right-turner across oncoming through traffic");
const ntTraffic = createTrafficAgents(new Scene(), path, nonTransRt, {}, { shouldNpcStop: () => false },
  { spawnPoints: [], seedInitial() {}, update() {} });
const ntActors = ntFleet.map((origin, i) => {
  const car = ntTraffic.agents[i], pose = origin.cursor.pose();
  Object.assign(car, { active: true, cursor: origin.cursor, v: 0, displayHeading: pose.heading });
  car.outer.position.set(pose.x, pose.y + 0.04, pose.z);
  car.outer.rotation.y = pose.heading;
  return car;
});
const ntCleared = new Set();
for (let step = 0; step < 30 * 60; step++) {
  ntTraffic.update(1 / 60, 0, [32, 32, 1.495], 0, 0, 32);
  ntActors.forEach((c, i) => { if (c.cursor.current.edge?.from === "junction" && c.cursor.distance > 3) ntCleared.add(i); });
}
assert.equal(ntCleared.size, 3, "All three vehicles in a non-transitive cycle must clear the junction");

console.log("Intersection signs, road widths, left-side precedence, signals and right turns passed.");
