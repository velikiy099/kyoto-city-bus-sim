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
assert.equal(gap(car(6, 48, Math.PI / 2, 5)), null, "Release the brake after cross traffic clears");
assert.equal(gap(car(-3.4, 45, Math.PI, 8)), null, "An oncoming vehicle in its own lane can pass");
assert.equal(gap(car(0, 10, 0, 14)), null, "A following car must not make the bus brake ahead of it");
assert.notEqual(gap(car(-3.2, 10, 0, 13), () => 3.2), null,
  "Let the faster car in the destination lane pass before merging");
// The Mibu junction can lock up when both drivers stop with their noses in
// the crossing. Leave room for a stopped vehicle to finish its diagonal exit.
const queued = car(-1, 44, 2.8);
const stoppedBus = { ...bus, v: 0 };
const exitGap = demoTrafficGap([queued], path, () => 0, 20, 0, 80, stoppedBus);
const bumperGap = demoTrafficGap([{ ...queued, cursor: null }], path, () => 0, 20, 0, 80, stoppedBus);
assert.ok(exitGap !== null && bumperGap !== null && exitGap + 4 < bumperGap);
console.log("Demo following, lane changes, crossings and vertical clearance passed.");
