import assert from "node:assert/strict";
import { BusPhysics } from "../src/bus/busPhysics.js";
import { CFG } from "../src/config.js";
import { createOps, DOOR } from "../src/game/gameState.js";
import { createPassengers } from "../src/game/passengers.js";
import { createScoring } from "../src/game/scoring.js";

const route = { stops: [10, 100, 200, 300].map((s) => ({ s })) };
const doorOffset = CFG.bus.wheelbase + 1.3;
const state = { s: route.stops[0].s - doorOffset, clock: 0, fareTotal: 0, score: 0 };
const bus = new BusPhysics();
const pax = createPassengers(route.stops.length, 1);
const scoring = createScoring(state);
const waiting = [];
let walkers = 0;
const stopsView = {
  getWaitingCounts: () => waiting.slice(),
  setWaiting(i, count) { waiting[i] = count; },
  clearWalkers() { walkers = 0; },
  spawnAlighting() { walkers++; },
};
const served = [];
const ops = createOps({
  bus, route, state, scoring, pax, stopsView,
  timetable: { schedule: route.stops.map(() => ({ time: 0, checkpoint: true })) },
  events: { onStopServed(i) { served.push([i, capture()]); } },
});
function capture() {
  return {
    service: ops.captureCheckpoint(),
    passengers: pax.captureCheckpoint(),
    scoring: scoring.captureCheckpoint(),
  };
}
function restore(saved) {
  ops.restoreCheckpoint(saved.service);
  pax.restoreCheckpoint(saved.passengers);
  scoring.restoreCheckpoint(saved.scoring);
  assert.deepEqual(capture(), saved);
}
function openAtStop(i) {
  state.s = route.stops[i].s - doorOffset;
  bus.v = 0;
  ops.update(0.1, true);
  ops.update(CFG.ops.doorTime, false);
  assert.equal(state.doorState, DOOR.OPEN);
}
function depart() {
  bus.v = 1;
  ops.update(0.1, false);
}

const start = capture();
openAtStop(0);
ops.update(1, false);
assert.equal(pax.onboard, 1);
assert.deepEqual(served, []);
restore(start);
assert.equal(state.doorState, DOOR.CLOSED);
assert.equal(state.waitingDepart, false);
assert.equal(pax.onboard, 0);
assert.deepEqual(waiting, pax.board);

openAtStop(0);
bus.v = -0.1;
bus.throttleState = 0.3;
function holdBrake() {
  for (let i = 0; i < 60; i++) bus.step(1 / 60, { brake: 1 });
}
holdBrake();
assert.deepEqual([bus.x, bus.z, bus.v, bus.reversing], [0, 0, 0, false]);
for (let i = 0; i < pax.board[0]; i++) ops.update(CFG.ops.boardInterval, false);
ops.update(0.1, true);
ops.update(CFG.ops.doorTime, false);
assert.equal(served.length, 1);
const [[servedIndex, firstStop]] = served;
assert.equal(servedIndex, 0);
assert.equal(firstStop.service.waitingDepart, true);
assert.equal(firstStop.passengers.totalCarried, pax.board[0]);
assert.equal(waiting[0], 0);
ops.update(0.1, false);
holdBrake();
assert.equal(bus.v, 0);
bus.step(1 / 60, { brake: 0 });
holdBrake();
assert.ok(bus.v < 0);

// Two failed attempts at the same checkpoint must leave its snapshot reusable.
for (let attempt = 0; attempt < 2; attempt++) {
  depart();
  assert.equal(state.nextStopIndex, 1);
  assert.equal(scoring.breakdown.get("定時発車").count, 1);
  openAtStop(1);
  ops.update(1, false);
  assert.equal(walkers, 1);
  assert.equal(pax.totalCarried, pax.board[0] + 1);
  restore(firstStop);
  assert.equal(walkers, 0);
  assert.equal(waiting[1], pax.board[1]);
  assert.equal(state.nextStopIndex, 0);
  assert.equal(state.waitingDepart, true);
  assert.equal(scoring.breakdown.has("定時発車"), false);
}

depart();
state.s = route.stops[1].s + 25;
bus.v = 2;
ops.update(0.1, false);
assert.equal(state.nextStopIndex, 2);
assert.equal(served.length, 1);
assert.equal(waiting[1], 0);
restore(firstStop);
assert.equal(waiting[1], pax.board[1]);
console.log("Checkpoint validation passed.");
