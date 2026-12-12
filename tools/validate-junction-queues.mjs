import assert from "node:assert/strict";
import fs from "node:fs";
import { Scene } from "three";
import { CFG } from "../src/config.js";
import { createRouteRuntime } from "../src/route/routeData.js";
import { createTrafficAgents } from "../src/world/traffic/agents.js";
import { orientedBoxesOverlap } from "../src/world/traffic/dynamics.js";
import { createGraphRuntime, RouteCursor } from "../src/world/traffic/graph.js";
import { createJunctionPriority } from "../src/world/traffic/junctionPriority.js";
import { createJunctionQueue } from "../src/world/traffic/junctionQueue.js";
import { buildSignals } from "../src/world/traffic/signals.js";
import { loadPipelineContext, resolveRoot } from "./lib/pipeline-context.mjs";

const ctx = loadPipelineContext("kyoto-18");
const network = JSON.parse(fs.readFileSync(resolveRoot(ctx.paths.drivingNetwork)));
const defs = JSON.parse(fs.readFileSync(resolveRoot("src/data/definitions/npc-vehicles.json")));
const rt = createGraphRuntime(network.trafficGraph), world = createRouteRuntime({}, network);
const path = world.route.path;
const nodes = new Set(["osm:290588448", "osm:311468236"]); // Kujo-Shin-Senbon
const center = rt.nodeById.get([...nodes][0]).point;
const incoming = [...nodes].flatMap(id => rt.nodeById.get(id).incoming)
  .filter(id => !nodes.has(rt.edgeById.get(id).from));
const busS = path.closestS(center).s;
const signals = buildSignals(new Scene(), path, { world, signals: network.signals });
signals.attachNodes(rt);
const traffic = createTrafficAgents(new Scene(), path, rt, { world, npcVehicleDefs: defs }, signals,
  { spawnPoints: [], seedInitial() {}, update() {} });
const rules = createJunctionPriority(rt, path, signals);
const { queueGap, requiresBodyClearance } = createJunctionQueue(rt, signals, 3.2, rules.pathsConflict);
const dt = 1 / 60;
function step() {
  signals.update(dt, busS, 0);
  traffic.update(dt, busS, [center[0] + 65, center[1], 500], 0, 0, 65);
}
function place(index, route, distance, speed = 0, manager = traffic) {
  const vehicle = manager.agents[index], item = rt.paths.get(route[0]);
  const cursor = new RouteCursor(rt, item, 0, route, 0, true);
  cursor.ensureHorizon(distance + 90);
  cursor.advance(distance);
  const p = cursor.pose();
  Object.assign(vehicle, { active: true, cursor, v: speed, displayHeading: p.heading });
  vehicle.outer.position.set(p.x, p.y + 0.04, p.z);
  vehicle.outer.rotation.y = p.heading;
  return vehicle;
}
const box = a => ({ x: a.outer.position.x, z: a.outer.position.z, y: a.outer.position.y + a.height / 2,
  heading: a.outer.rotation.y, halfWidth: a.width / 2, halfLength: a.length / 2, height: a.height });
const fromEast = "way-968070111-5-f-lane-0", fromWest = "way-968070109-2-f-lane-0";
const northMedian = "way-968070108-0-f-lane-0", southMedian = "way-968070108-0-r-lane-0";
const northExit = "way-968070110-0-f-lane-0", southExit = "way-27211288-11-r-lane-0";
const waiting = place(4, [fromWest, northMedian, northExit], rt.paths.get(fromWest).length - 8);
const oncoming = place(17, [fromEast, southMedian, southExit], rt.paths.get(fromEast).length + 3);
function gapAgainst(a, b) { return queueGap(a, new Map([[b.cursor.current.id, [b]]])); }
assert.equal(gapAgainst(waiting, oncoming), Infinity,
  "The revised opposing right turns leave room for a car and a truck together");
// Kujo-Shin-Senbon: the far-side right turn starts in the straight connector.
{
  const approach = "way-27211288-11-f-lane-0";
  const turning = place(72, [approach, northMedian, "way-26513679-0-f-lane-0"], rt.paths.get(approach).length - 9);
  const through = place(18, [southMedian, southExit], rt.paths.get(southMedian).length + 4.5);
  assert.ok(Number.isFinite(gapAgainst(turning, through)));
  through.cursor.advance(through.cursor.remainingOnCurrent() + 6);
  assert.equal(gapAgainst(turning, through), Infinity);
  turning.active = through.active = false;
}
// Two full-size buses still share space here. They must use it one at a time,
// including while the leader's rear is still beside the far turn.
const busBody = { length: CFG.bus.length, width: CFG.bus.width, height: CFG.bus.height,
  wheelbase: CFG.bus.wheelbase, maxSteerRad: 42 * Math.PI / 180, steerSpeedFactor: 10 };
const followingBus = { ...waiting, ...busBody }, opposingBus = { ...oncoming, ...busBody };
for (let i = 0; i < 3; i++) {
  queueGap(opposingBus, new Map());
  assert.ok(Number.isFinite(gapAgainst(followingBus, opposingBus)), "Hold an overlapping opposing bus turn");
  opposingBus.cursor.advance(opposingBus.cursor.remainingOnCurrent() + 0.5);
}
assert.equal(gapAgainst(followingBus, opposingBus), Infinity);

const parallel1 = "way-968070109-2-f-lane-1", exit0 = "way-27029347-0-f-lane-0", exit1 = "way-27029347-0-f-lane-1";
const through = place(4, [fromWest, exit0], rt.paths.get(fromWest).length - 8);
assert.equal(gapAgainst(through, place(5, [parallel1, exit1], rt.paths.get(parallel1).length + 2)), Infinity,
  "Clear parallel through lanes should receive green together");
const merging = place(5, [parallel1, exit0], rt.paths.get(parallel1).length + 2);
assert.ok(Number.isFinite(gapAgainst(through, merging)),
  "A concurrent movement merging into the same exit needs space");
const oldBucket = merging.cursor.current.id;
merging.cursor.advance(merging.cursor.remainingOnCurrent() + 1);
assert.equal(queueGap(through, new Map([[oldBucket, [merging]], [parallel1, [{ active: false, cursor: null }]]])),
  Infinity, "Vehicles that moved to another path or despawned during this frame must leave the old queue");

// At Koin-Bojo and Omiya-Gojo a straight and a left turn from one lane
// continue to use ordinary following and signal priorities.
for (const [from, straight, left] of [
  ["way-26950287-0-f-lane-0", "way-462459519-0-f-lane-0", "way-462459520-0-f-lane-0"],
  ["way-33884448-3-f-lane-0", "way-41524268-0-f-lane-0", "way-531155907-0-f-lane-0"],
]) {
  const end = rt.paths.get(from).length;
  const follower = place(4, [from, straight], end - 8);
  const turner = place(5, [from, left], end + 1);
  assert.equal(gapAgainst(follower, turner), Infinity, "A single signal must not reserve the entire turn");
  assert.equal(requiresBodyClearance(follower.cursor), false);
  assert.equal(requiresBodyClearance(turner.cursor), false);
}

// A stopped truck turning from the same lane can have its rear across the
// straight connector. Releasing a projection timeout must not release its body.
// Shirogamaecho: two unsignalised T junctions are linked by only
// 2.8 metres. After both cars entered, neither could finish turning.
const westArm = "way-116803108-0-r-lane-0", eastArm = "way-116803187-0-f-lane-0";
const south = [westArm, "way-968070098-7-f-lane-0", "way-968070098-8-f-lane-0"];
const north = [eastArm, "way-968070098-7-r-lane-0", "way-968070098-6-r-lane-0"];
const westCar = place(34, south, rt.paths.get(westArm).length - 6);
const eastCar = place(73, north, rt.paths.get(eastArm).length + 1);
assert.ok(Number.isFinite(gapAgainst(westCar, eastCar)), "Reserve the short link for the first right turn");
eastCar.active = false;
assert.equal(gapAgainst(westCar, eastCar), Infinity, "Release the short link after the turn clears");
traffic.reset();
const truck = place(22, [fromEast, southMedian, southExit], rt.paths.get(fromEast).length + 6.83);
truck.outer.rotation.y = truck.displayHeading = -1.53;
truck.cursor.advance = () => ({ ended: false }); // hold the truck in the crossing
const following = place(24, [fromEast, "way-26513679-0-f-lane-1"], rt.paths.get(fromEast).length + 0.2);
following.yieldBypassUntil = 8;
for (let frame = 0; frame < 6 / dt; frame++) {
  truck.v = 0;
  step();
  assert.equal(orientedBoxesOverlap(box(truck), box(following)), false, "The follower drove into the stopped turn");
}

// A short queue can come to rest with only its front past the paint. The
// crossing is still ahead, so the first new green belongs to cross traffic.
let red = true;
const phaseTraffic = createTrafficAgents(new Scene(), path, rt, { world, npcVehicleDefs: defs },
  { shouldNpcStop: () => red, sameSignal: signals.sameSignal }, { spawnPoints: [], seedInitial() {}, update() {} });
const painted = rt.paths.get(fromEast).signalStops.find(s => s.node === rt.edgeById.get(fromEast).to);
const queued = place(0, [fromEast, southMedian, southExit], painted.distance - 4.5 / 2 + 0.2, 0, phaseTraffic);
const before = queued.cursor.distance;
function runPhase(seconds) {
  for (let f = 0; f < seconds / dt; f++) phaseTraffic.update(dt, busS, [center[0] + 65, center[1], 500], 0, 0, 65);
}
runPhase(4);
assert.ok(queued.v < 0.01 && Math.abs(queued.cursor.distance - before) < 0.02,
  "A stopped vehicle must not restart into the crossing on red");
red = false;
runPhase(8);
assert.notEqual(queued.cursor.current.id, fromEast, "The queued vehicle departs when its own green returns");

// Six real approaches receive five vehicles each. These reproducible fleets
// include crossing straight lanes, opposing right turns, cars and trucks.
function runFleet(planSeed, phase, spawnEvery = 15) {
  traffic.reset();
  for (const signal of signals.signals) signal.phase = phase;
  const random = () => (planSeed = (Math.imul(1664525, planSeed) + 1013904223) >>> 0) / 2 ** 32;
  function next(from) {
    const exits = rt.connectorsByEdge.get(from).filter(c => rt.paths.get(c.to).length > 2);
    const right = exits.filter(c => c.turnDirection === "right");
    const other = exits.filter(c => c.turnDirection !== "right");
    const choices = random() < 0.45 && right.length ? right : other.length ? other : exits;
    return choices[Math.floor(random() * choices.length)].to;
  }
  const queues = incoming.map(from => Array.from({ length: 5 }, () => {
    const to = next(from);
    return nodes.has(rt.edgeById.get(to).to) ? [from, to, next(to)] : [from, to];
  }));
  const fleet = [];
  let finished = 0;
  for (let f = 0; f < 210 / dt && finished < 30; f++) {
    if (f % spawnEvery === 0) {
      for (const queue of queues) {
        const route = queue[0];
        if (!route || fleet.some(a => a.active && a.cursor.current.id === route[0] && a.cursor.distance < 16.4)) continue;
        const a = place(fleet.length, queue.shift(), 3.4, 3.5);
        a.exit = route.at(-1);
        fleet.push(a);
      }
    }
    step();
    for (let i = 0; i < fleet.length; i++) {
      const a = fleet[i];
      if (!a.active) continue;
      for (const b of fleet.slice(i + 1)) {
        if (b.active) assert.equal(orientedBoxesOverlap(box(a), box(b)), false, `${a.id} touched ${b.id}`);
      }
      if (a.cursor.current.id === a.exit && a.cursor.distance > Math.min(12, a.cursor.current.length - 0.1)) {
        a.active = false;
        finished++;
      }
    }
  }
  assert.equal(finished, 30, "Allow queued vehicles to take the next green; all approaches must clear within five cycles");
}
runFleet(214814970, 24);
runFleet(3302955451, 34);
// These two platoons pause between the painted stop bar and the actual
// crossing before the phase changes. They must stay put on red, then clear.
runFleet(735695361, 30, 30);
runFleet(564208755, 40, 30);

// At Jujo-Shin-Senbon parallel traffic gets the same green. A car changing
// lanes across the junction and a truck staying in that lane share one exit.
const approach = "way-378126065-2-f-lane-";
const medianLane = "way-968070107-0-f-lane-";
const mergeRoutes = [
  [approach + 0, medianLane + 1, "way-968070110-8-r-lane-0"],
  [approach + 1, medianLane + 1, "way-968070106-1-f-lane-0"],
];
const separate = place(1, [approach + 0, medianLane + 0], rt.paths.get(approach + 0).length - 7);
const parallel = place(2, mergeRoutes[1], rt.paths.get(approach + 1).length - 6);
assert.equal(gapAgainst(separate, parallel), Infinity, "Independent exit lanes may proceed on green together");
traffic.reset();
for (const sig of signals.signals) sig.phase = 0;
const mergingPair = mergeRoutes.map((route, i) => place(i + 1, route, rt.paths.get(route[0]).length - 60, 3.5));
const mergeCenter = rt.nodeById.get(rt.edgeById.get(approach + 0).to).point;
const mergeS = path.closestS(mergeCenter).s;
for (let t = 0; t < 65 && mergingPair.some(car => car.active); t += dt) {
  signals.update(dt, mergeS, 0);
  traffic.update(dt, mergeS, [mergeCenter[0] + 34, mergeCenter[1] + 13, 500], 0, 0, 65);
  if (mergingPair.every(car => car.active)) {
    assert.equal(orientedBoxesOverlap(box(mergingPair[0]), box(mergingPair[1])), false,
      "Parallel approaches must enter the same exit lane one at a time");
  }
  for (const [i, car] of mergingPair.entries()) {
    if (car.cursor.current.id === mergeRoutes[i].at(-1) && car.cursor.distance > 12) car.active = false;
  }
}
assert.ok(mergingPair.every(car => !car.active), "Both vehicles must clear the shared exit");

// At Kujo-Omiya the first connector crosses one carriageway straight, then
// the right turn crosses the far one. A low-speed right turn must finish
// braking while the second oncoming car still has the shared lane.
const allGreen = { shouldNpcStop: () => false, sameSignal: signals.sameSignal };
const divided = createTrafficAgents(new Scene(), path, rt, { world, npcVehicleDefs: defs }, allGreen,
  { spawnPoints: [], seedInitial() {}, update() {} });
const right = ["way-724814700-3-f-lane-1", "way-968070113-0-f-lane-1", "way-968070112-0-f-lane-1"];
const straight = ["way-27574563-9-f-lane-0", "way-968070113-0-r-lane-0", "way-724814700-3-r-lane-0"];
const [x, z] = rt.nodeById.get(rt.edgeById.get(right[0]).to).point;
const fleet = [
  place(0, right, rt.paths.get(right[0]).length - 9, 3.5, divided),
  place(1, straight, rt.paths.get(straight[0]).length - 12, 3.5, divided),
  place(3, straight, rt.paths.get(straight[0]).length - 24, 3.5, divided),
];
const cleared = [];
for (let t = 0; t < 60 && cleared.length < 3; t += dt) {
  divided.update(dt, 0, [x + 70, z + 5, 500], 0, 0, 0);
  for (const car of fleet.filter(c => c.active)) {
    for (const other of fleet.filter(c => c !== car && c.active)) {
      assert.equal(orientedBoxesOverlap(box(car), box(other)), false, "Keep the second oncoming car's lane clear");
    }
    const exit = car === fleet[0] ? right.at(-1) : straight.at(-1);
    if (car.cursor.current.id === exit && car.cursor.distance > 4) {
      cleared.push(car);
      car.active = false;
    }
  }
}
assert.deepEqual(cleared.map(car => car.id), [fleet[1].id, fleet[2].id, fleet[0].id],
  "Both through cars must clear the divided junction before the right turn");

// At Senbon-Akaike a straight truck on the median can pass a right-turning
// car waiting for the next through car. These are the actual stopped poses.
const akaike = createJunctionPriority(rt, path, allGreen, world.elevationAt);
const rightAtAkaike = ["way-968070101-0-r-lane-0", "way-968070100-5-r-lane-0"];
const straightAtAkaike = ["way-27829718-3-f-lane-0", "way-27829718-4-f-lane-0", "way-968070101-0-f-lane-0"];
const turningCar = place(103, rightAtAkaike, rt.paths.get(rightAtAkaike[0]).length + 5.2001, 0, divided);
const leadTruck = place(107, straightAtAkaike.slice(1), 2.1233, 0, divided);
const nextCar = place(93, straightAtAkaike, rt.paths.get(straightAtAkaike[0]).length + 3.4898, 0, divided);
turningCar.outer.position.set(60.9603, -19.5844, 3142.0247);
turningCar.outer.rotation.y = turningCar.displayHeading = 0.920924;
leadTruck.outer.position.set(72.9488, -19.5698, 3145.2440);
leadTruck.outer.rotation.y = leadTruck.displayHeading = -1.55904;
const away = { x: -1000, z: -1000, s: 0, speed: 0, heading: 0 };
for (const blocked of [false, true]) {
  if (blocked) turningCar.outer.position.z += 0.25;
  const fixed = box(turningCar);
  let touches = false;
  for (let d = 0; d <= 17; d += 0.025) {
    const q = leadTruck.cursor.poseAt(d);
    touches ||= orientedBoxesOverlap({ ...box(leadTruck), x: q.x, z: q.z, heading: q.heading }, fixed);
  }
  assert.equal(touches, blocked, "Verify the truck's full body independently along the crossing");
  akaike.update([leadTruck, nextCar, turningCar], away, 0);
  assert.equal(akaike.npc(leadTruck)?.stopDistance, blocked ? 0 : undefined);
  assert.equal(akaike.npc(turningCar).stopDistance, 0, "The right turn must still give way to through traffic");
}
console.log("Divided-junction turn clearance, crossing priority and four 30-vehicle fleets passed.");
