import assert from "node:assert/strict";
import { Group } from "three";
import { BusPhysics } from "../src/bus/busPhysics.js";
import { CFG } from "../src/config.js";
import { RoutePath } from "../src/route/path.js";
import { BUS_FRONT_OFFSET, SIGNAL_STOP_GAP, signalStopLineS } from "../src/world/traffic/dynamics.js";
import { buildSignals } from "../src/world/traffic/signals.js";

const priorWindow = globalThis.window;
globalThis.window ??= { addEventListener() {} };
const { autoDriveInput, limitSignalApproach } = await import("../src/debug.js");
if (priorWindow === undefined) delete globalThis.window;

const path = new RoutePath([[0, 0], [0, 600]]);
const line = 300;
const target = line - BUS_FRONT_OFFSET - SIGNAL_STOP_GAP;
const axleAtLine = line - BUS_FRONT_OFFSET;
const signals = buildSignals(new Group(), path, { signals: [{ s: 320, stopLineS: line }] });
const phase = (seconds, busS = 0, speed = 0) => {
  signals.signals[0].phase = seconds;
  signals.update(0, busS, speed);
};

phase(26);
assert.equal(signals.redStopTarget(target - 155, CFG.bus.maxSpeed), target, "See red in time for a gentle high-speed stop");
assert.equal(signals.redStopTarget(target - 200, 0), null);
assert.equal(signals.redStopTarget(target + 0.1, 0.4), target, "Keep braking after overshooting the desired gap");
assert.equal(signals.redStopTarget(axleAtLine, 0), target, "Stay stopped with the bumper on the line");
assert.equal(signals.redStopTarget(axleAtLine + 0.01, 4), null, "Clear the junction after entering it");
phase(0);
assert.equal(signals.redStopTarget(target, 0), null, "Release the bus as soon as the signal turns green");

phase(22);
assert.equal(signals.redStopTarget(axleAtLine - 50, 10), target, "Stop on yellow when routine braking is sufficient");
assert.equal(signals.redStopTarget(axleAtLine - 12, 8), target, "Keep a stop decision throughout the yellow phase");
phase(0);
phase(22);
assert.equal(signals.redStopTarget(axleAtLine - 20, 10), null, "Clear on yellow when stopping would mean sharp braking");
assert.equal(signals.redStopTarget(axleAtLine - 15, 7), null, "Commit consistently while clearing the junction");
phase(25);
assert.equal(signals.redStopTarget(axleAtLine + 0.5, 10), null, "A light turning red after entry must allow clearance");
phase(24.9);
assert.equal(signals.redStopTarget(axleAtLine - 8, 8), target, "Do not elect to cross when yellow expires too soon");
signals.reset();
assert.equal(signals.redStopTarget(axleAtLine - 0.2, 5), null, "Re-evaluate yellow after a reset");
assert.equal(signals.redStopTarget(axleAtLine - 0.2, 0), target, "A stationary bus cannot claim a prior clearance");

let violations = 0;
const score = () => violations++;
phase(26, axleAtLine - 2, 8);
signals.update(0, axleAtLine, 8, score);
assert.equal(violations, 0, "Touching the line without entering the junction incurs no penalty");
signals.update(0, axleAtLine + 1, 8, score);
assert.equal(violations, 1, "Score a red-light offence as the front of a moving bus crosses the line");
signals.update(0, line + 1, 8, score);
assert.equal(violations, 1, "The rear axle crossing later must not count again");
phase(24, axleAtLine - 2, 8);
signals.update(0, axleAtLine + 1, 8, score);
signals.update(2, line + 1, 8, score);
assert.equal(violations, 1, "A bus entering on yellow can finish clearing on red");
phase(24.99, axleAtLine - 0.01, 8);
signals.update(1 / 60, axleAtLine + 0.12, 8, score);
assert.equal(violations, 1, "Judge the crossing instant when a step spans the change from yellow to red");
signals.reset();
signals.update(0, line + 2, 8, score);
assert.equal(violations, 1, "A teleport must not count as a red-light crossing");

const nearby = buildSignals(new Group(), path, { signals: [
  { s: 330, stopLineS: 310 },
  { s: 300, stopLineS: null },
] });
// Shijō-Ōmiya has an oblique main head as well as the eastbound cross head.
// A few degrees of curve between the bus and adjacent NPC lane must not
// put vehicles using that same stop line on different phases.
const east = new RoutePath([[0, 0], [600, 0]]);
const heads = [["main", 45], ["main", 0], ["cross", 90]].map(([kind, degrees], i) => ({
  kind, face: degrees * Math.PI / 180, pole: [i, 0], head: [i, 0],
}));
const shared = buildSignals(new Group(), east, { signals: [{ s: 320, stopLineS: 300, signalNodes: ["junction"], heads }] });
shared.attachNodes({ nodeById: new Map([["junction", { id: "junction", signal: true, point: [320, 0] }]]) });
for (const [seconds, red] of [[0, true], [28, false]]) {
  shared.signals[0].phase = seconds;
  shared.update(0, target - 20, 0);
  assert.equal(shared.redStopTarget(target - 20, 0) != null, red);
  assert.equal(shared.shouldNpcStop("junction", 88 * Math.PI / 180, seconds), red);
  assert.equal(shared.shouldNpcStop("junction", 92 * Math.PI / 180, seconds), red);
  assert.equal(shared.shouldNpcStop("junction", 0, seconds), !red);
}
for (const signal of nearby.signals) signal.phase = 26;
nearby.update(0);
assert.equal(nearby.redStopTarget(220, 8), signalStopLineS(300) - BUS_FRONT_OFFSET - SIGNAL_STOP_GAP,
  "Choose the nearest stop line even when signal definitions are unordered or omit a line");

function driveSignalStep(bus) {
  const axes = autoDriveInput(bus, path, bus.z);
  const stopS = signals.redStopTarget(bus.z, bus.v);
  if (stopS != null) limitSignalApproach(bus, stopS - bus.z, axes);
  bus.step(1 / 60, axes);
}

for (const [distance, speed] of [[80, 10], [3, 1], [-0.15, 0.2]]) {
  const bus = new BusPhysics(0, target - distance);
  bus.v = speed;
  bus.throttleState = (CFG.bus.rollingDrag + CFG.bus.speedDrag * speed) / CFG.bus.maxAccel;
  phase(26);
  for (let i = 0; i < 60 * 30; i++) {
    const previous = bus.v;
    driveSignalStep(bus);
    assert.ok(bus.v >= 0, "Never reverse while waiting for the light");
    if (distance === 80) {
      assert.ok(bus.accel >= -1.5, "Avoid sharp braking during a routine approach");
      if (target - bus.z < 20) assert.ok(bus.v <= previous + 1e-6, "Slow continuously over the final 20 m");
    }
  }
  assert.equal(bus.v, 0);
  assert.ok(Math.abs(target - bus.z) < 0.5, "Come to rest at the intended bumper clearance");
  const stoppedAt = bus.z;
  for (let i = 0; i < 60 * 4; i++) driveSignalStep(bus);
  assert.equal(bus.z, stoppedAt, "Hold the stop without creeping on red");
  phase(0);
  for (let i = 0; i < 60; i++) driveSignalStep(bus);
  assert.ok(bus.z > stoppedAt && bus.v > 0, "Set off when the light turns green");
}

// Reproduce a rolling approach inside the ideal stopping gap at Senbon-Sanjo.
const lateBus = new BusPhysics(0, axleAtLine - 2);
lateBus.v = 1.7;
phase(26);
for (let i = 0; i < 60 * 5; i++) driveSignalStep(lateBus);
assert.equal(lateBus.v, 0);
assert.ok(lateBus.z < axleAtLine, "Stop before the painted line even after passing the usual stopping point");
console.log("Demo signal detection, stopping, yellow decisions, junction clearance and scoring passed.");
