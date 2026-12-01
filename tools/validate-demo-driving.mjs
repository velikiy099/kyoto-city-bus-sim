import assert from "node:assert/strict";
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
assert.equal(gap(car(0, 10, 0, 14)), null, "A following car must not make the bus brake ahead of it");
assert.notEqual(gap(car(-3.2, 10, 0, 13), () => 3.2), null,
  "Let the faster car in the destination lane pass before merging");
// The Shijo-Omiya approach curves between the bus and a car 25 m behind.
// On the tangent at the bus, even a car in the same lane looks one lane over.
const bend = new RoutePath(Array.from({ length: 66 }, (_, i) =>
  [70 * (1 - Math.cos(i * 2 / 70)), 70 * Math.sin(i * 2 / 70)]));
function bendPose(s, lateral = 0) {
  const [x, z] = bend.getPoint(s), [tx, tz] = bend.getTangent(s);
  return { x: x - tz * lateral, y: 0, z: z + tx * lateral, heading: Math.atan2(tx, tz) };
}
const brakingBus = { ...bendPose(45), v: 3.5 };
function bendGap(followerLateral, targetLateral) {
  const poseAt = distance => bendPose(20 + distance, followerLateral);
  const pose = poseAt(0), follower = car(pose.x, pose.z, pose.heading, 7);
  follower.cursor = { pose: () => pose, poseAt };
  return demoTrafficGap([follower], bend, () => 0, 45, 0, 60, brakingBus, () => targetLateral);
}
assert.equal(bendGap(0, 0), null, "A faster follower in the same curved lane must not brake the bus ahead");
assert.notEqual(bendGap(3.2, 3.2), null, "A curved-lane merge must still yield to the overtaking car");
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
