import assert from "node:assert/strict";
import fs from "node:fs";
import { Scene } from "three";
import { CFG } from "../src/config.js";
import { RoutePath } from "../src/route/path.js";
import { createTrafficAgents } from "../src/world/traffic/agents.js";
import { createGraphRuntime, RouteCursor } from "../src/world/traffic/graph.js";
import { playerBusObstacle } from "../src/world/traffic/npcDriver.js";
import { orientedBoxesOverlap } from "../src/world/traffic/dynamics.js";
import { buildSignals } from "../src/world/traffic/signals.js";
import { createJunctionPriority } from "../src/world/traffic/junctionPriority.js";
import { createJunctionQueue } from "../src/world/traffic/junctionQueue.js";
import { createRouteRuntime } from "../src/route/routeData.js";
import { BusPhysics } from "../src/bus/busPhysics.js";
import { autoSteerTargetS } from "../src/bus/autoSteering.js";
import { demoTrafficGap } from "../src/world/traffic/demoClearance.js";
import { loadPipelineContext, resolveRoot } from "./lib/pipeline-context.mjs";

const ctx = loadPipelineContext("kyoto-18");
const network = JSON.parse(fs.readFileSync(resolveRoot(ctx.paths.drivingNetwork), "utf8"));
const runtime = createGraphRuntime(network.trafficGraph);
const path = new RoutePath(network.path);
const B = CFG.bus;
const koedaShift = (network.signals.find(s => s.name === "小枝橋南詰・千本通")?.s ?? 8512.051) - 8512.051;
const hishiShift = (network.signals.find(s => s.name === "伏見向日線(菱妻神社前東)")?.s ?? 10406.419) - 10406.419;

// At Karatomachi the stopped bus blocks one cross lane while leaving enough
// room for the other lane's truck to pass alongside its nose.
const waitingBus = {
  x: -73.374, z: -453.548, y: -15.53 + B.height / 2, heading: -1.04075,
  halfLength: B.length / 2, halfWidth: B.width / 2, height: B.height, speed: 0,
};
function parkedBusGap(edge, nextEdge, distance, length, width, height) {
  const cursor = new RouteCursor(runtime, runtime.paths.get(edge), distance, [edge, nextEdge], 0, true);
  cursor.ensureHorizon(40);
  const vehicle = { cursor, outer: { position: cursor.pose() }, length, width, height };
  return playerBusObstacle(vehicle, waitingBus, 0, path)?.gap ?? Infinity;
}
assert.equal(parkedBusGap("way-968070110-0-r-lane-0", "way-968070108-0-r-lane-0", 49.141, 6.6, 2.15, 2.8), Infinity);
assert.ok(parkedBusGap("way-968070108-0-f-lane-0", "way-968070110-0-f-lane-0", 4.703, 4.5, 1.82, 1.8) < 6);

// At Gojobashi an obliquely following car used to measure 4.38 m of free
// road even as the bus's rear corner reached its bumper.
const merge = "turn-way-968070104-10-f-lane-0-way-27211283-0-f-lane-0";
const tail = new RouteCursor(runtime, runtime.paths.get(merge), 7.568);
tail.ensureHorizon(35);
const turningBus = { ...waitingBus, x: 23.392, z: 153.626, y: -17.19 + B.height / 2,
  heading: 0.541, s: 5839.9, lat: -0.047, speed: 1.01 };
const followingCar = { cursor: tail, outer: { position: tail.pose() }, length: 4.5, width: 1.82, height: 1.8 };
assert.equal(playerBusObstacle(followingCar, turningBus, 0.74, path)?.gap, 0);

// A diagonal merge just before Koga Ishiharacho crosses the bus's bend.
// Change the relative arrival times, keep the bus at speed, and require the
// NPC to clear the intersection too (permanently stopping would mask a bug).
const from = "way-51143591-0-r-lane-0", to = "way-118264772-12-r-lane-0";
const signals = { shouldNpcStop: () => false };
const spawner = { spawnPoints: [], seedInitial() {}, update() {} };
const vehicles = JSON.parse(fs.readFileSync(resolveRoot("src/data/definitions/npc-vehicles.json"), "utf8"));
const traffic = createTrafficAgents(new Scene(), path, runtime, { npcVehicleDefs: vehicles }, signals, spawner);
const speed = 8.3, dt = 1 / 60;
function startNpc(from, to, distance, speed, kind = "car", onward = []) {
  traffic.reset();
  const car = traffic.agents.find(a => a.physics === kind);
  car.cursor = new RouteCursor(runtime, runtime.paths.get(from), 0, [from, to, ...onward], 0, true);
  car.cursor.ensureHorizon(distance + 40);
  car.cursor.advance(distance);
  const pose = car.cursor.pose();
  car.outer.position.set(pose.x, pose.y + 0.04, pose.z);
  car.outer.rotation.y = car.displayHeading = pose.heading;
  car.active = true;
  car.v = speed;
  return car;
}

// Approaching Senbon-Oike, an overtaking car steers inside the bend before
// reaching the connector. Its graph centre clears the stationary bus while
// its steered body clips the bus at cruising speed.
const nijoApproach = "way-968042876-2-f-lane-1";
for (const exit of ["way-1214953113-0-f-lane-0", "way-1214953113-0-f-lane-1"]) {
  const car = startNpc(nijoApproach, exit, 1, 9.75);
  const busS = 473.7, heading = 2.059;
  const [x, z] = path.getPoint(busS);
  const center = B.length / 2 - B.rearOverhang;
  const stopped = [x + Math.sin(heading) * center, z + Math.cos(heading) * center, 0.54 + B.height / 2];
  for (let frame = 0; frame < 18 / dt && car.cursor.current.id !== exit; frame++) {
    assert.equal(traffic.update(dt, busS, stopped, 0, heading, 0), false,
      "An overtaking car clipped the waiting bus on Oike-dori");
  }
  assert.equal(car.cursor.current.id, exit, "The car should slow enough to clear the waiting bus and continue");
}

// At Kujo-Omiya a car catches a bus on its rear flank while both turn.
// Its lane clears the present bus body but reaches its side two seconds later.
const kujoApproach = "way-724814700-3-f-lane-0", kujoExit = "way-968070113-0-f-lane-0";
// Restore the car already committed to its recorded approach. Starting it
// before the junction selects the new continuous turn and a different pose.
const kujoEntry = runtime.connectorsByEdge.get(kujoApproach).find(move => move.to === kujoExit);
const kujoCar = startNpc(kujoEntry.id, kujoExit, 13.962, 5.862, "car", ["way-968070112-0-f-lane-0"]);
kujoCar.outer.rotation.y = kujoCar.displayHeading = -0.139859;
const kujoHeading = -0.63081, axleToCenter = B.length / 2 - B.rearOverhang;
const kujoBusS = path.closestS([642.418, -512.892], 4425, 40).s;
const kujoBus = {
  ...waitingBus, x: 642.418 + Math.sin(kujoHeading) * axleToCenter,
  z: -512.892 + Math.cos(kujoHeading) * axleToCenter, y: -12.946 + B.height / 2,
  heading: kujoHeading, speed: 0.753, s: kujoBusS, lat: 0.03,
};
const sideGap = playerBusObstacle(kujoCar, kujoBus, kujoCar.v, path);
assert.ok(sideGap && sideGap.gap > 5 && sideGap.gap <= 10, "The rear car should start yielding before it draws level");

// A second Kujo-Omiya case starts with both vehicles stopped side by side.
// The car turns away with 10 cm of actual clearance, opening the bus's exit.
const sideLane = "way-968070113-0-f-lane-0", turningExit = "way-968070112-0-f-lane-0";
const alongsideCar = startNpc(sideLane, turningExit, 3.21737, 0);
const waitingHeading = -6.62565572, waitingCenter = [641.733134, -514.963755, -11.46742];
for (let frame = 0; frame < 8 / dt; frame++) {
  const hit = traffic.update(dt, 4417.147, waitingCenter, 0, waitingHeading, 2.0591);
  assert.equal(hit, false, "The departing car must clear the parked bus");
}
assert.equal(alongsideCar.cursor.current.id, turningExit, "The car must turn out of the bus's path");

for (const startDistance of [2, 10, 22, 32, 46, 48, 50]) {
  const car = startNpc(from, to, startDistance, 6);
  for (let frame = 0; frame < 20 / dt; frame++) {
    const s = 10480 + hishiShift + speed * frame * dt;
    const [x, z] = path.getPoint(s), [tx, tz] = path.getTangent(s);
    const center = B.length / 2 - B.rearOverhang;
    const hit = traffic.update(dt, s, [x + tx * center, z + tz * center, -20 + B.height / 2],
      speed, Math.atan2(tx, tz), 0);
    assert.equal(hit, false, `NPC from ${startDistance} m struck the bus at s=${s}`);
  }
  assert.equal(car.cursor.current.id, to, "NPC must finish merging once clear");
}

// During a slow approach the bus can stop across the exit of this merge.
// Keep the junction entrance clear until the bus has driven past.
const mergingCar = startNpc(from, to, 42, 4.45);
for (let frame = 0; frame < 25 / dt; frame++) {
  const wait = frame * dt < 8;
  const speed = wait ? 0 : 6;
  const s = 10527.5 + hishiShift + Math.max(0, frame * dt - 8) * speed;
  const [x, z] = path.getPoint(s), [tx, tz] = path.getTangent(s);
  const center = B.length / 2 - B.rearOverhang;
  assert.equal(traffic.update(dt, s, [x + tx * center, z + tz * center, -20 + B.height / 2],
    speed, Math.atan2(tx, tz), 0), false);
  if (wait) assert.equal(mergingCar.cursor.current.id, from, "A vehicle must wait outside the blocked merge");
}
assert.equal(mergingCar.cursor.current.id, to, "The vehicle should complete the merge once the bus clears");

// At Kamitoba Shogakko-mae the oncoming turn can swing a car's rear corner
// into the bus. Yield before starting, or complete an already clearing turn.
const oncoming = "way-968070098-0-r-lane-0", sideStreet = "way-26580883-4-f-lane-0";
const turnEntry = runtime.paths.get(oncoming).length;
for (const startedTurn of [false, true]) {
  const car = startNpc(oncoming, sideStreet, startedTurn ? turnEntry + 2.2 : 54.1, startedTurn ? 1.75 : 6.07);
  const s0 = path.closestS([16.15553, 1093.32554], 6788, 50).s, speed = 7.525, heading = 0.014417;
  const fx = Math.sin(heading), fz = Math.cos(heading);
  const x = 16.15553, z = 1093.32554;
  let stopped = false;
  for (let frame = 0; frame < 10 / dt && car.cursor.current.id !== sideStreet; frame++) {
    const d = frame * dt * speed;
    const center = d + B.length / 2 - B.rearOverhang;
    const hit = traffic.update(dt, s0 + d, [x + fx * center, z + fz * center, -17.55], speed, heading, 0.052);
    assert.equal(hit, false, "Oncoming turn must leave room for the bus");
    if (car.v < 0.05) stopped = true;
  }
  assert.equal(stopped, !startedTurn, "Only the approaching car should stop to yield");
  assert.equal(car.cursor.current.id, sideStreet);
}

// A turning truck at Hishizuma-jinja-mae is still rotating on the exit road.
// Looking only at the road's heading let its side hit a bus stopped at the curb.
const accessRoad = "way-126856950-0-r-lane-0", oncomingLane = "way-118264772-11-r-lane-0";
for (const approachSpeed of [3, 6, 9]) {
  const truck = startNpc(accessRoad, oncomingLane, 1, approachSpeed, "truck");
  for (let frame = 0; frame < 15 / dt; frame++) {
    const hit = traffic.update(dt, 10464 + hishiShift, [-1201.794, 3003.448, -18.772],
      0, -1.49228, 0);
    assert.equal(hit, false, "A turning truck struck the parked bus");
  }
  assert.equal(truck.cursor.current.id, oncomingLane);
  assert.ok(truck.cursor.distance > 20, "The truck should complete the turn and pass the bus");
}
// At the earlier bend the car starts from rest. Its corner can clip the
// stationary bus for less than one metre of travel before separating again.
const sideRoad = "way-126857330-0-r-lane-0", exitLane = "way-118264772-8-r-lane-0";
const turningCar = startNpc(sideRoad, exitLane, runtime.paths.get(sideRoad).length + 3.04, 0.02);
turningCar.outer.rotation.y = turningCar.displayHeading = 0.16168;
for (let frame = 0; frame < 12 / dt; frame++) {
  const hit = traffic.update(dt, 10334.9 + hishiShift, [-1074.0578, 3016.1825, -19.6], 0, -2.11495, 0);
  assert.equal(hit, false, "A turning car clipped the nose of the stationary bus");
}
assert.ok(turningCar.cursor.current.id !== exitLane || turningCar.cursor.distance >= 5,
  "The car must clear the nose of the parked bus");
assert.notEqual(turningCar.cursor.current.connector?.to, exitLane, "The car must finish turning");

// Near Jonangumichi an oncoming truck crosses a road seam beside a stopped
// bus. Its centreline clears, but starting physics while it still faces the
// previous edge sends its front corner into the bus.
const jonanApproach = "way-1061759795-0-f-lane-0", jonanExit = "way-1061759794-0-f-lane-0";
for (const speed of [4.24, 7]) {
  const truck = startNpc(jonanApproach, jonanExit, 103.111, speed, "truck");
  for (let frame = 0; frame < 10 / dt; frame++) {
    const hit = traffic.update(dt, 8247.245 + koedaShift, [-98.0795, 2501.7328, -17.1854], 0, -5.99004, 0.013);
    assert.equal(hit, false, "The oncoming truck must leave room beside the stopped bus");
    if (truck.cursor.current.id === jonanExit && truck.cursor.distance > 26) break;
  }
  assert.equal(truck.cursor.current.id, jonanExit);
  assert.ok(truck.cursor.distance > 26, "The oncoming truck must finish passing");
}
// At Iwanomotocho opposing right turns reach the two ends of the same
// divided junction. Both cars can pass the other's stopped body on the
// separate outbound lanes. Reserving the whole turns held them indefinitely.
const medianSignals = buildSignals(new Scene(), path, { signals: network.signals });
medianSignals.attachNodes(runtime);
const medianTraffic = createTrafficAgents(new Scene(), path, runtime, { npcVehicleDefs: vehicles }, medianSignals, spawner);
function placeNearJunction(id, route, distance, heading) {
  const vehicle = medianTraffic.agents[id];
  // A positive distance restores an already committed vehicle on its
  // recorded connector. A negative distance is still on the approach.
  const entry = distance >= 0 && runtime.connectorsByEdge.get(route[0]).find(move => move.to === route[1]);
  const sequence = entry ? [entry.id, ...route.slice(1)] : route;
  const first = runtime.paths.get(sequence[0]);
  vehicle.cursor = new RouteCursor(runtime, first, entry ? 0 : first.length + distance, sequence, 0, true);
  vehicle.cursor.ensureHorizon(60);
  if (entry) vehicle.cursor.advance(distance);
  const pose = vehicle.cursor.pose();
  vehicle.outer.position.set(pose.x, pose.y + 0.04, pose.z);
  vehicle.outer.rotation.y = vehicle.displayHeading = heading;
  vehicle.v = 0;
  vehicle.active = true;
  return vehicle;
}
const southbound = ["way-48458934-3-f-lane-0", "way-63124503-3-f-lane-0", "way-968070098-8-r-lane-0"];
const northbound = ["way-1061759834-1-f-lane-0", "way-63124503-3-r-lane-0", "way-63124503-2-r-lane-0"];
const body = a => ({ x: a.outer.position.x, z: a.outer.position.z, y: a.outer.position.y + a.height / 2,
  heading: a.outer.rotation.y, halfWidth: a.width / 2, halfLength: a.length / 2, height: a.height });
const priority = createJunctionPriority(runtime, path, medianSignals);
const approach = placeNearJunction(93, northbound, 6.953, 0.501);
const other = placeNearJunction(14, southbound, 9.671, -2.837);
const busAway = { s: 0, x: 1000, z: 1000, speed: 0, heading: 0 };
other.v = 1;
priority.update([approach, other], busAway, 0);
assert.ok(Number.isFinite(priority.npc(approach)?.stopDistance), "Keep yielding to an occupied moving turn");
const blocked = approach.cursor.poseAt(8);
other.outer.position.set(blocked.x, blocked.y + 0.04, blocked.z);
other.v = 0;
priority.update([approach, other], busAway, 1);
assert.ok(Number.isFinite(priority.npc(approach)?.stopDistance), "A stopped body in the exit lane still blocks entry");
// On this road the first connector turns and the second runs straight.
// A following truck must be able to fit its whole body beyond the crossing.
const follower = placeNearJunction(52, southbound, 0.538, -1.541);
const { queueGap } = createJunctionQueue(runtime, medianSignals, CFG.traffic.driver.minGap);
const room = () => queueGap(follower, new Map([[other.cursor.current.id, [other]]]));
assert.equal(room(), 0, "Hold the follower while the first car is still turning beside the median");
other.cursor.advance(other.cursor.remainingOnCurrent() + runtime.paths.get(southbound[1]).length + 1);
assert.equal(room(), 0, "A rear bumper still in the short median leaves too little space for the truck");
other.cursor.advance(12);
assert.equal(room(), Infinity, "Release the truck when its entire body will clear the first crossing");
for (const [phase, trucks] of [[0, false], [24, false], [34, false], [0, true], [24, true]]) {
  medianTraffic.reset();
  const a = trucks ? placeNearJunction(107, southbound, 8.630, -2.271) : placeNearJunction(14, southbound, 9.671, -2.837);
  const b = trucks ? placeNearJunction(67, northbound, 6.165, 0.789) : placeNearJunction(93, northbound, 6.953, 0.501);
  for (const sig of medianSignals.signals) sig.phase = phase;
  for (let i = 0; i < 45 / dt; i++) {
    medianSignals.update(dt, 7104, 0);
    medianTraffic.update(dt, 7104, [21.5, 1415.4, -18], 0, 0, 0);
    assert.ok(!orientedBoxesOverlap(body(a), body(b)), "Opposing median turns must keep their bodies clear");
    if (a.cursor.current.id === southbound[2] && b.cursor.current.id === northbound[2]) break;
  }
  assert.equal(a.cursor.current.id, southbound[2], "The southbound car must clear both nodes");
  assert.equal(b.cursor.current.id, northbound[2], "The northbound car must clear both nodes");
}
// Just west of the Kuga terminal three stopped drivers can form a priority
// cycle on equal roads: two left-side waits plus a right turn yielding to
// oncoming through traffic. The first car to move must be the through car.
medianTraffic.reset();
const kugaMovements = [
  ["way-967165138-1-f-lane-0", "way-967165138-2-f-lane-0", "way-126856964-0-f-lane-0"],
  ["way-126856964-0-r-lane-0", "way-967165138-3-f-lane-0"],
  ["way-967165138-3-r-lane-0", "way-967165138-2-r-lane-0", "way-967165138-1-r-lane-0"],
];
const kugaCars = [
  placeNearJunction(56, kugaMovements[0], 2.885, -1.521),
  placeNearJunction(67, kugaMovements[1], -5.997, 0.025),
  placeNearJunction(106, kugaMovements[2], -5.066, 1.646),
];
let firstMoving = null;
const clearedKuga = new Set();
for (let i = 0; i < 35 / dt && clearedKuga.size < 3; i++) {
  medianTraffic.update(dt, 10822, [-1558, 3001, -20], 0, -1.56);
  for (const [index, vehicle] of kugaCars.entries()) {
    if (vehicle.v > 0.15) firstMoving ??= vehicle;
    if (vehicle.cursor.current.id === kugaMovements[index].at(-1) && vehicle.cursor.distance > 5) {
      clearedKuga.add(vehicle);
    }
    for (const other of kugaCars.slice(index + 1)) {
      assert.equal(orientedBoxesOverlap(body(vehicle), body(other)), false, "Keep Kuga crossings clear");
    }
  }
}
assert.equal(firstMoving?.id, kugaCars[2].id, "The right-turner must keep yielding to the oncoming through car");
assert.equal(clearedKuga.size, 3, "All three approaches must drain after the through car passes");
// At Jonangumichi the two lanes of one 5.9 m road bend sharply. A bus
// cannot clear the oncoming car once both have entered the tightest part.
globalThis.window = { addEventListener() {} };
const { autoDriveInput, limitSignalApproach, limitTrafficApproach } = await import("../src/debug.js");
delete globalThis.window;
const world = createRouteRuntime({}, network);
const curvePath = world.route.path;
// In the Jonangumichi turn lane a stopped car alongside the rear is a real
// obstruction: the rear corner swings into it after two metres of travel.
const turnS = 8508.368 + koedaShift, turnLat = 1.083;
const [turnX, turnZ] = curvePath.getPoint(turnS), [tx, tz] = curvePath.getTangent(turnS);
const turningDriver = new BusPhysics(turnX - tz * turnLat, turnZ + tx * turnLat, -4.435738);
turningDriver.delta = -Math.PI / 4;
const adjacent = startNpc("way-621847405-1-f-lane-1", "way-621847403-0-f-lane-1",
  runtime.paths.get("way-621847405-1-f-lane-1").length + 6.178, 0);
adjacent.outer.rotation.y = adjacent.displayHeading = 1.635333;
const swingGap = demoTrafficGap([adjacent], curvePath, world.elevationAt, turnS, turnLat, 30, turningDriver, () => 0);
assert.ok(swingGap != null && swingGap <= 1, "Do not exclude a stopped adjacent car in the rear corner's sweep");
const closing = startNpc("way-621847405-1-f-lane-1", "way-621847403-0-f-lane-1", 48.917, 3);
const [sx, sz] = turningDriver.forward;
const swingBus = { x: turningDriver.x + sx * (axleToCenter - 1), z: turningDriver.z + sz * (axleToCenter - 1),
  heading: turningDriver.heading, speed: 1, s: 8507.623 + koedaShift, lat: 1.749, y: world.elevationAt(8507.623 + koedaShift) + B.height / 2,
  height: B.height, halfWidth: B.width / 2, halfLength: B.length / 2 };
const earlierGap = playerBusObstacle(closing, swingBus, closing.v, curvePath);
assert.ok(earlierGap?.gap <= 6, "The car behind the turn must brake before entering the area swept by the rear");
const curveTraffic = createTrafficAgents(new Scene(), curvePath, runtime, { npcVehicleDefs: vehicles, world }, signals, spawner);
const opposingLane = runtime.paths.get("way-621847400-0-f-lane-0");
for (const [busStart, carStart, expectedFirst] of [[8570 + koedaShift, 0, "bus"], [8558 + koedaShift, 9, "car"]]) {
  curveTraffic.reset();
  const car = curveTraffic.agents[43];
  car.cursor = new RouteCursor(runtime, opposingLane, carStart);
  const pose = car.cursor.pose();
  car.outer.position.set(pose.x, pose.y + 0.04, pose.z);
  car.outer.rotation.y = car.displayHeading = pose.heading;
  car.v = 4.2;
  car.active = true;
  let s = busStart, first = null, carClear = false;
  const bus = new BusPhysics(...curvePath.getPoint(s), Math.atan2(...curvePath.getTangent(s)));
  bus.v = 4.2;
  for (let i = 0; i < 45 / dt && !(s > 8599 + koedaShift && carClear); i++) {
    const axes = autoDriveInput(bus, curvePath, s);
    const lead = curveTraffic.leadGapAhead(s, 0, 60, bus, () => 0, true);
    if (lead) limitTrafficApproach(bus, lead.gap, lead.speed, axes, dt);
    bus.step(dt, axes);
    s = curvePath.closestS([bus.x, bus.z], s, 15).s;
    const [fx, fz] = bus.forward;
    const center = B.length / 2 - B.rearOverhang;
    const hit = curveTraffic.update(dt, s, [bus.x + fx * center, bus.z + fz * center,
      world.elevationAt(s) + B.height / 2], bus.v, bus.heading, 0);
    assert.equal(hit, false, "Opposing traffic must pass the bend without contact");
    if (s > 8585 + koedaShift) first ??= "bus";
    if (car.cursor.current === opposingLane && car.cursor.distance > 25) first ??= "car";
    carClear ||= car.cursor.current === opposingLane && car.cursor.distance > 42;
  }
  assert.equal(first, expectedFirst, "The vehicle reaching the narrow bend first should clear it first");
  assert.ok(s > 8599 + koedaShift && carClear, "Both vehicles should finish passing one another");
}
// Outside Hishizuma-jinja-mae the same approach either stays opposite the
// bus or crosses it on its sixth path segment, more than four seconds ahead.
function hishizumaGap(exit) {
  curveTraffic.reset();
  const sequence = ["way-118264772-1-r-lane-0", "way-118264772-0-r-lane-0", "way-1450436315-0-r-lane-0", exit];
  const car = curveTraffic.agents.find(a => a.physics === "car");
  car.cursor = new RouteCursor(runtime, runtime.paths.get(sequence[0]), 0.53, sequence, 0, true);
  car.cursor.ensureHorizon(60);
  const pose = car.cursor.pose();
  car.outer.position.set(pose.x, pose.y, pose.z);
  car.outer.rotation.y = pose.heading;
  car.active = true;
  car.v = 7.9;
  const s = 10054.4 + hishiShift;
  const bus = new BusPhysics(...curvePath.getPoint(s), Math.atan2(...curvePath.getTangent(s)));
  bus.v = 9;
  return curveTraffic.leadGapAhead(s, 0, 80, bus, () => 0);
}
const crossingDistance = hishizumaGap("way-1450436312-0-r-lane-0");
assert.ok(crossingDistance > 20 && crossingDistance < 35, "Anticipate the turn before it requires emergency braking");
assert.equal(hishizumaGap("way-1450436314-0-r-lane-0"), null, "The same car staying in its own lane can pass");
// A car on the left accelerates out of a bend on the approach to the
// unsignalled junction before Hishizuma-jinja-mae. These two recorded
// poses bracket the abrupt change from free running to a mandatory yield.
const hishizumaApproach = ["way-126868175-1-f-lane-0", "way-126868147-0-f-lane-0", "way-1450436313-0-f-lane-0",
  "way-1450436312-0-f-lane-0", "way-1450436314-0-r-lane-0"];
const approachBend = runtime.connectorsByEdge.get(hishizumaApproach[0]).find(move => move.to === hishizumaApproach[1]);
function approachLimits(sequence, distance, speed, s, busSpeed) {
  const cursor = new RouteCursor(runtime, runtime.paths.get(sequence[0]), distance, sequence, 0, true);
  cursor.ensureHorizon(80);
  const car = { id: "priority-car", active: true, cursor, length: 4.5, width: 1.82, v: speed };
  const [x, z] = path.getPoint(s);
  priority.update([car], { x, z, heading: Math.atan2(...path.getTangent(s)), s, speed: busSpeed, lat: 0 }, 0);
  return { speed: priority.busSpeed(), target: priority.busTarget(s) };
}
const earlyYield = approachLimits([approachBend.id, ...hishizumaApproach.slice(1)], 6.69, 3.25, 10030.3 + hishiShift, 9.81);
assert.equal(earlyYield.target, null);
assert.ok(earlyYield.speed > 2.5 && earlyYield.speed < 9, "Ease off while still 28 m from the eventual yield position");
const imminentYield = approachLimits(hishizumaApproach.slice(1), 5.8, 4.79, 10049.5 + hishiShift, 8.12);
assert.ok(Math.abs(imminentYield.target - (10058.03 + hishiShift)) < 0.2, "Keep the mandatory stop for an imminent crossing");

// Four-way arrival past Kamitoba-Tonomori (osm:305554691) where the north stub
// used to inflate to 47.8 m and deadlock against Fushimi-Muko-sen.
traffic.reset();
const [kamitobaX, kamitobaZ] = path.getPoint(9559);
const kamitobaRoutes = [
  { edges: ["way-117202493-1-r-lane-0", "way-117202493-0-r-lane-0", "way-27829716-1-f-lane-0", "way-27829715-0-r-lane-0"], dist: 325, exit: "way-27829715-0-r-lane-0" },
  { edges: ["way-27829716-0-f-lane-0", "way-27829716-1-f-lane-0", "way-27829715-0-r-lane-0"], dist: 112, exit: "way-27829715-0-r-lane-0" },
  { edges: ["way-27829694-0-r-lane-0", "way-27829716-1-f-lane-0", "way-27829715-0-r-lane-0"], dist: 285, exit: "way-27829715-0-r-lane-0" },
  { edges: ["way-27829715-0-f-lane-0", "way-27829716-1-r-lane-0", "way-27829716-0-r-lane-0"], dist: 255, exit: "way-27829716-0-r-lane-0" },
];
const kamitobaCars = kamitobaRoutes.map((spec, idx) => {
  const car = traffic.agents[idx];
  car.cursor = new RouteCursor(runtime, runtime.paths.get(spec.edges[0]), 0, spec.edges, 0, true);
  car.cursor.ensureHorizon(spec.dist + 50);
  car.cursor.advance(spec.dist);
  const pose = car.cursor.pose();
  car.outer.position.set(pose.x, pose.y + 0.04, pose.z);
  car.outer.rotation.y = car.displayHeading = pose.heading;
  car.active = true;
  car.v = 5;
  return { car, exit: spec.exit };
});
for (let frame = 0; frame < 25 / dt; frame++) {
  traffic.update(dt, 9559, [kamitobaX + 60, kamitobaZ + 60, 0], 0, 0, 0);
  for (let i = 0; i < kamitobaCars.length; i++) {
    for (let j = i + 1; j < kamitobaCars.length; j++) {
      assert.equal(orientedBoxesOverlap(body(kamitobaCars[i].car), body(kamitobaCars[j].car)), false,
        "4-way vehicles at osm:305554691 must not overlap");
    }
  }
}
for (const { car, exit } of kamitobaCars) {
  assert.equal(car.cursor.current.id, exit, `Vehicle at osm:305554691 stalled on ${car.cursor.current.id}`);
}

// At 千本通(岩ノ本町付近) (osm:315739541 + osm:1315986172), a right-turning truck
// committed inside the far node on a continuous turn must not deadlock against
// the southbound bus receiving green on main.
const iwaTraffic = createTrafficAgents(new Scene(), curvePath, runtime, { npcVehicleDefs: vehicles, world }, medianSignals, spawner);
const iwaSig = medianSignals.signals.find(s => s.signalNodes?.includes("osm:315739541"));
function verifyIwanomotochoClearance(truckOffset, startS, initialBusSpeed) {
  iwaTraffic.reset();
  if (iwaSig) iwaSig.phase = 0;
  medianSignals.update(0.01, startS, initialBusSpeed);
  const truck = iwaTraffic.agents.find(a => a.physics === "truck");
  const entry = truckOffset >= 0 && runtime.connectorsByEdge.get(southbound[0]).find(m => m.to === southbound[1]);
  const seq = entry ? [entry.id, ...southbound.slice(1)] : southbound;
  const first = runtime.paths.get(seq[0]);
  truck.cursor = new RouteCursor(runtime, first, entry ? 0 : first.length + truckOffset, seq, 0, true);
  truck.cursor.ensureHorizon(60);
  if (entry) truck.cursor.advance(truckOffset);
  const tp = truck.cursor.pose();
  truck.outer.position.set(tp.x, tp.y + 0.04, tp.z);
  truck.outer.rotation.y = truck.displayHeading = tp.heading;
  truck.active = true;
  truck.v = 0;

  let busS = startS;
  const bus = new BusPhysics(...curvePath.getPoint(busS), Math.atan2(...curvePath.getTangent(busS)));
  bus.v = initialBusSpeed;
  const busAxleToCenter = B.length / 2 - B.rearOverhang;
  let clearedTruck = false;
  for (let frame = 0; frame < 30 / dt && !(busS > 7170 && clearedTruck); frame++) {
    if (iwaSig && iwaSig.phase > 18) iwaSig.phase = 0;
    medianSignals.update(dt, busS, bus.v);
    const [fx, fz] = bus.forward;
    const center = [bus.x + fx * busAxleToCenter, bus.z + fz * busAxleToCenter, world.elevationAt(busS) + B.height / 2];
    const lat = world.laneCenterAt(busS);
    const hit = iwaTraffic.update(dt, busS, center, bus.v, bus.heading, lat);
    assert.equal(hit, false, "Bus and right-turning truck at Iwanomotocho must not collide");
    const lookaheadS = autoSteerTargetS(bus, curvePath, busS);
    const redS = medianSignals.redStopTarget(busS, bus.v);
    const yieldS = iwaTraffic.junctionStopTarget(busS);
    const junctionS = Math.min(redS ?? Infinity, yieldS ?? Infinity);
    const leadInfo = iwaTraffic.leadGapAhead(busS, lat, 80, bus, world.laneCenterAt, true);
    const axes = autoDriveInput(bus, curvePath, busS, null, lat, iwaTraffic.junctionSpeedLimit(), world.route.speedLimitAt, lookaheadS, dt);
    if (Number.isFinite(junctionS)) limitSignalApproach(bus, junctionS - busS, axes, dt);
    if (leadInfo != null) limitTrafficApproach(bus, leadInfo.gap, leadInfo.speed, axes, dt);
    bus.step(dt, axes);
    busS = curvePath.closestS([bus.x, bus.z], busS, 40).s;
    if (truck.cursor.current.id === southbound[2] && truck.cursor.distance > 3) clearedTruck = true;
  }
  assert.ok(clearedTruck, "Right-turning truck inside Iwanomotocho must finish its turn");
  assert.ok(busS > 7170, `Bus stalled at Iwanomotocho s=${busS.toFixed(2)}`);
}
verifyIwanomotochoClearance(-1.3, 7115, 5);
verifyIwanomotochoClearance(0.3, 7138.5, 0);

console.log("NPC crossing, turning clearance and diagonal merge checks passed");
