import assert from "node:assert/strict";
import { CFG } from "../src/config.js";
import { RoutePath } from "../src/route/path.js";
import { demoTrafficGap } from "../src/world/traffic/demoClearance.js";

const path = new RoutePath([[0, 0], [0, 200]]);
const bus = { x: 0, z: 20, heading: 0, v: 8 };
function car(x, z, heading, v = 0, y = 0) {
  const poseAt = d => ({ x: x + d * Math.sin(heading), z: z + d * Math.cos(heading), heading, y });
  return {
    active: true, length: 4.5, width: 1.82, height: 1.8, v,
    outer: { position: { x, y, z }, rotation: { y: heading } },
    cursor: { pose: () => poseAt(0), poseAt },
  };
}

const gap = (vehicle, laneAt = () => 0) =>
  demoTrafficGap([vehicle], path, () => 0, 20, 0, 80, bus, laneAt);

assert.equal(gap(car(0, 25, 0)), 0, "Keep braking when a lead is already close to the front door");
assert.equal(gap(car(-3.2, 35, 0)), null, "Allow driving beside a queued vehicle");
const mergeGap = gap(car(-3.2, 35, 0), () => 3.2);
assert.ok(mergeGap !== null && mergeGap < 8, "Check space in the destination lane when pulling out");
assert.equal(gap(car(0, 40, 0, 0, 8)), null, "A vehicle on an overpass leaves the lower roadway clear");

const approaching = gap(car(-13, 48, Math.PI / 2, 4));
assert.ok(approaching !== null && approaching >= 10 && approaching < 25,
  "Brake for cross traffic before its nose enters the lane");
const earlyCrossing = gap(car(-25, 65, Math.PI / 2, 4));
assert.ok(earlyCrossing > 30 && earlyCrossing < 42,
  "Give the moving bus service braking distance for a car entering from the side in five seconds");
assert.equal(gap(car(-25, 28, Math.PI / 2, 4)), null,
  "A distant crossing behind the normally braking bus should not trigger an early warning");
assert.equal(gap(car(6, 48, Math.PI / 2, 5)), null, "Release the brake after cross traffic clears");
assert.equal(gap(car(-3.4, 45, Math.PI, 8)), null, "An oncoming vehicle in its own lane can pass");
// At Koeda-bashi an oncoming car slows for a left turn out of its lane.
// Its rear swings towards the bus as the driver gains steering lock.
function oncomingLeftTurn(separation) {
  const vehicle = car(separation, 82, Math.PI, 10);
  const spec = CFG.traffic.physics.car;
  Object.assign(vehicle, { wheelbase: spec.wheelbase, maxSteerRad: spec.maxSteerDeg * Math.PI / 180,
    steerSpeedFactor: spec.steerSpeedFactor });
  vehicle.cursor.poseAt = distance => {
    const radius = 3.5, approach = 24;
    const angle = Math.min(Math.PI / 2, Math.max(0, distance - approach) / radius);
    const afterTurn = Math.max(0, distance - approach - radius * Math.PI / 2);
    return { x: separation + radius * (1 - Math.cos(angle)) + afterTurn, y: 0,
      z: 82 - Math.min(distance, approach) - radius * Math.sin(angle), heading: Math.PI - angle };
  };
  return demoTrafficGap([vehicle], path, () => 0, 20, 0, 80, { ...bus, v: 8.7 });
}
const turnGap = oncomingLeftTurn(2.6);
assert.ok(turnGap > 25 && turnGap < 35, "Allow service braking before the oncoming car starts steering");
assert.equal(oncomingLeftTurn(3.8), null, "A car turning out of a wider lane leaves the bus room to pass");
const truck = { ...car(3.4, 62, Math.PI + 0.045, 5), width: 2.15, length: 6.6 };
const passingGap = accel => demoTrafficGap([truck], path, () => 0, 20, 0, 80, { ...bus, v: 10, accel });
assert.equal(passingGap(-1), null, "The bus clears a narrowing before the oncoming truck arrives");
assert.notEqual(passingGap(-3.8), null, "An already braking bus still occupies the narrowing when the truck arrives");
assert.notEqual(gap(car(0, 55, Math.PI, 7)), null, "Reserve the lane for an oncoming vehicle already occupying it");
assert.equal(gap(car(0, 10, 0, 14)), null, "A following car must not make the bus brake ahead of it");
const turningFollower = car(0, 29, 0, 6.9);
turningFollower.cursor.poseAt = d => {
  const angle = Math.max(0, d - 18) / 9;
  return { x: 9 * (Math.cos(angle) - 1), y: 0, z: 29 + Math.min(18, d) + 9 * Math.sin(angle), heading: -angle };
};
const followerGap = accel => demoTrafficGap([turningFollower], path, () => 0, 50, 0, 65, { ...bus, z: 50, v: 7.7, accel });
assert.equal(followerGap(0), null, "A car turning out of the same lane behind the bus does not cut it off");
assert.notEqual(followerGap(-4), null, "Keep the conflict if the bus is already braking hard in the turning path");
const truckTurningToCurb = { ...car(0, 29, 0, 6), length: 6.6, width: 2.15 };
truckTurningToCurb.cursor.poseAt = d => {
  const angle = Math.max(0, d - 17) / 7;
  return { x: 7 * (1 - Math.cos(angle)), y: 0, z: 29 + Math.min(17, d) + 7 * Math.sin(angle), heading: angle };
};
for (const offset of [1.3, 2, 3.5, 4]) {
  const pullingIn = { ...bus, x: offset, z: 50, v: 6.8 };
  assert.equal(demoTrafficGap([truckTurningToCurb], path, () => 0, 50, -offset, 65, pullingIn, () => -4), null,
    "A truck behind must leave room when the bus already occupies its turning path");
}
const stoppedAhead = car(2, 68, 0);
const inBay = { ...bus, x: 2, z: 50, v: 6.8 };
const bayGap = vehicles => demoTrafficGap(vehicles, path, () => 0, 50, -2, 65, inBay, () => -4);
assert.notEqual(bayGap([stoppedAhead]), null);
assert.equal(bayGap([stoppedAhead, truckTurningToCurb]), bayGap([stoppedAhead]), "Keep braking for the queue ahead");
const overtaker = { ...car(0, 33, 0, 9), length: 6.6, width: 2.15 };
assert.notEqual(demoTrafficGap([overtaker], path, () => 0, 50, -3.5, 65, { ...bus, x: 3.5, z: 50, v: 5 }, () => 0), null,
  "A bus returning from the curb must wait when staying put lets the overtaker pass");
assert.notEqual(gap(car(-3.2, 10, 0, 13), () => 3.2), null,
  "Let the faster car in the destination lane pass before merging");
// At Senbon-Jujo the bus turns away from a truck approaching from behind
// in the adjacent through lane. Stopping there would put its tail in the
// truck's way, while both vehicles have clearance under normal braking.
const passingTruck = { ...car(-2.6, 26, 0, 8.5), length: 6.6, width: 2.15 };
const turningBus = { ...bus, z: 50, v: 6.3 };
const passGap = target => demoTrafficGap([passingTruck], path, () => 0, 50, 0, 60, turningBus, () => target);
assert.equal(passGap(-2), null, "Keep clearing the through lane during the turn");
assert.notEqual(passGap(2.6), null, "Yield when instead merging into the overtaking truck's lane");
// The Shijo-Omiya approach curves between the bus and a car 25 m behind.
// On the tangent at the bus, even a car in the same lane looks one lane over.
const bend = new RoutePath(Array.from({ length: 66 }, (_, i) =>
  [70 * (1 - Math.cos(i * 2 / 70)), 70 * Math.sin(i * 2 / 70)]));
function routePose(path, s, lateral = 0) {
  const [x, z] = path.getPoint(s), [tx, tz] = path.getTangent(s);
  return { x: x - tz * lateral, y: 0, z: z + tx * lateral, heading: Math.atan2(tx, tz) };
}
const brakingBus = { ...routePose(bend, 45), v: 3.5 };
function bendGap(followerLateral, targetLateral) {
  const poseAt = distance => routePose(bend, 20 + distance, followerLateral);
  const pose = poseAt(0), follower = car(pose.x, pose.z, pose.heading, 7);
  follower.cursor = { pose: () => pose, poseAt };
  return demoTrafficGap([follower], bend, () => 0, 45, 0, 60, brakingBus, () => targetLateral);
}
assert.equal(bendGap(0, 0), null, "A faster follower in the same curved lane must not brake the bus ahead");
assert.notEqual(bendGap(3.2, 3.2), null, "A curved-lane merge must still yield to the overtaking car");
const turn = new RoutePath([[0, 0], [0, 30], [0, 36], [-2, 44], [-6, 51], [-20, 56], [-36, 56]]);
const throughTruck = { ...car(-3.2, 22, 0, 5), width: 2.15, length: 6.6 };
const inTurn = { ...routePose(turn, 46), v: 6 };
assert.equal(demoTrafficGap([throughTruck], turn, () => 0, 46, 0, 65, inTurn), null,
  "A truck proceeding on the original heading behind the turning bus can pass");
const docking = { ...routePose(turn, 46, -1.07), v: 4 };
const behindDockingBus = car(0, 22, 0, 7);
behindDockingBus.cursor.poseAt = d => routePose(turn, 22 + d);
assert.equal(demoTrafficGap([behindDockingBus], turn, () => 0, 46, -1.07, 65, docking), null,
  "A car centered in the bus lane remains a follower while the bus moves toward the curb");
// The Mibu junction can lock up when both drivers stop with their noses in
// the crossing. Leave room for a stopped vehicle to finish its diagonal exit.
const queued = car(-1, 44, 2.8);
const stoppedBus = { ...bus, v: 0 };
const exitGap = demoTrafficGap([queued], path, () => 0, 20, 0, 80, stoppedBus);
const bumperGap = demoTrafficGap([{ ...queued, cursor: null }], path, () => 0, 20, 0, 80, stoppedBus);
assert.ok(exitGap !== null && bumperGap !== null && exitGap + 4 < bumperGap);
console.log("Demo following, lane changes, crossings and vertical clearance passed.");

const detail = vehicle => demoTrafficGap([vehicle], path, () => 0, 20, 0, 80, bus, undefined, true);
assert.equal(detail(car(0, 45, 0, 5.5)).speed, 5.5);
assert.equal(detail(car(-13, 48, Math.PI / 2, 4)).speed, 0, "Approaching cross traffic can stop in the intersection");
const clearing = { ...bus, v: 6 };
assert.equal(demoTrafficGap([car(-16, 17, Math.PI / 2, 4)], path, () => 0, 20, 0, 80, clearing), null,
  "A vehicle crossing behind the braking bus four seconds later does not obstruct it");
