import assert from "node:assert/strict";
import { BusPhysics } from "../src/bus/busPhysics.js";
import { CFG } from "../src/config.js";
import { RoutePath } from "../src/route/path.js";

globalThis.window ??= { addEventListener() {} };
const { autoDriveInput, limitTrafficApproach } = await import("../src/debug.js");
const path = new RoutePath([[0, 0], [0, 2000]]);
const dt = 1 / 60;

function drive({ initialSpeed, initialThrottle, platform = null, initialGap = null, leadSpeed = () => 0, speedCap = () => Infinity, seconds = 40 }) {
  const bus = new BusPhysics();
  bus.v = initialSpeed;
  bus.throttleState = initialThrottle ?? (CFG.bus.rollingDrag + CFG.bus.speedDrag * bus.v) / CFG.bus.maxAccel;
  let gap = initialGap;
  let peakBrake = 0, peakDeceleration = 0, peakJerk = 0, closest = Infinity;
  for (let i = 0; i < seconds / dt; i++) {
    const time = i * dt;
    const v = bus.v, z = bus.z, previous = bus.accel;
    const axes = autoDriveInput(bus, path, z, platform, 0, speedCap(time));
    if (gap != null) limitTrafficApproach(bus, gap, leadSpeed(time), axes);
    bus.step(dt, axes);
    if (gap != null) {
      gap += leadSpeed(time) * dt - (bus.z - z);
      closest = Math.min(closest, gap);
    }
    assert.ok(bus.v >= 0, "Never reverse at the end of a stop");
    peakBrake = Math.max(peakBrake, axes.brake);
    peakDeceleration = Math.max(peakDeceleration, -bus.accel);
    if (v > 0.4) peakJerk = Math.max(peakJerk, Math.abs(bus.accel - previous) / dt);
  }
  return { bus, gap, closest, peakBrake, peakDeceleration, peakJerk };
}

for (const result of [
  drive({ initialSpeed: 10, platform: 80 }),
  drive({ initialSpeed: 10, initialGap: 84 }),
]) {
  assert.equal(result.bus.v, 0);
  assert.ok(Math.abs(result.bus.z - 80) < 0.5);
  assert.ok(result.peakDeceleration < 1.5 && result.peakBrake < 0.5 && result.peakJerk < 1.6);
}

const following = drive({ initialSpeed: 8, initialGap: 21, leadSpeed: () => 5.5 });
assert.ok(Math.abs(following.bus.v - 5.5) < 0.05);
assert.ok(following.closest > 11 && following.peakDeceleration < 1.1 && following.peakJerk < 1.6);

const cap = drive({ initialSpeed: 9, speedCap: time => time < 5 ? Infinity : 3 });
assert.ok(Math.abs(cap.bus.v - 3) < 0.05 && cap.peakDeceleration < 1.51 && cap.peakJerk < 1.6);

const late = drive({ initialSpeed: 8, initialGap: 18 });
assert.ok(late.closest > 0.5 && late.peakDeceleration < 2.8 && late.peakBrake < 0.9);
const imminent = drive({ initialSpeed: 8, initialGap: 12 });
assert.equal(imminent.peakBrake, 1);
assert.ok(imminent.closest > 1 && imminent.bus.v === 0);
const creeping = drive({ initialSpeed: 0.27, initialGap: 0.08 });
assert.ok(creeping.closest > 0 && creeping.bus.v === 0, "Brake for a close obstruction even at walking speed");
// At Iwanomotochō the queued NPC's residual speed stayed positive for minutes.
const residual = 1.57e-16;
const queued = drive({ initialSpeed: 0.0324, initialGap: 0.12, leadSpeed: () => residual, seconds: 60 });
assert.equal(queued.bus.z, 0, "Hold the bus at a standstill in bumper-to-bumper traffic");
const movingAgain = drive({ initialSpeed: 0.0324, initialGap: 0.12,
  leadSpeed: t => t < 8 ? residual : Math.min(4, t - 8) });
assert.ok(movingAgain.closest > 0.1 && movingAgain.bus.v > 3.8, "Follow once the queue moves away");
const cleared = drive({ initialSpeed: 0, initialThrottle: 0.02, seconds: 3 });
assert.ok(cleared.bus.z > 1, "Pull away when a crossing clears with residual engine throttle");
const emergencyAhead = drive({ initialSpeed: 8, initialGap: 17,
  leadSpeed: time => Math.max(0, 8 - 5 * Math.max(0, time - 2)) });
assert.ok(emergencyAhead.closest > 1 && emergencyAhead.bus.v === 0, "Keep clearance when the lead brakes hard");
console.log("Demo service braking, moving headway and emergency stops passed.");
