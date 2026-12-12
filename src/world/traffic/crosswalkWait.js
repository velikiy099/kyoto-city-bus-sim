import { orientedBoxesOverlap } from "./dynamics.js";

// The spaces between the painted stripes are part of the pedestrian crossing.
function crossingBody(stripes) {
  if (!stripes?.length || stripes[0].length < 2) return null;
  const [a, b] = stripes[0];
  const dx = b[0] - a[0], dz = b[2] - a[2], span = Math.hypot(dx, dz);
  if (span < 0.01) return null;
  const tx = dx / span, tz = dz / span;
  let f0 = Infinity, f1 = -Infinity, s0 = Infinity, s1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const stripe of stripes) {
    for (const [x, y, z] of stripe) {
      const f = x * tx + z * tz, s = x * tz - z * tx;
      f0 = Math.min(f0, f); f1 = Math.max(f1, f);
      s0 = Math.min(s0, s); s1 = Math.max(s1, s);
      y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
  }
  return {
    x: ((f0 + f1) * tx + (s0 + s1) * tz) / 2, z: ((f0 + f1) * tz - (s0 + s1) * tx) / 2,
    heading: Math.atan2(tx, tz), halfLength: (f1 - f0) / 2, halfWidth: (s1 - s0) / 2,
    y: (y0 + y1) / 2, height: 2 + y1 - y0,
  };
}

export function createCrosswalkWait(crossings) {
  if (!crossings?.length) return null;
  const cells = new Map();
  const cell = coordinate => Math.floor(coordinate / 32) + 4096;
  for (const { stripes } of crossings) {
    const box = crossingBody(stripes);
    if (!box) continue;
    const radius = Math.hypot(box.halfLength, box.halfWidth);
    const x0 = cell(box.x - radius), x1 = cell(box.x + radius);
    const z0 = cell(box.z - radius), z1 = cell(box.z + radius);
    for (let x = x0; x <= x1; x++) {
      const row = x * 8192;
      for (let z = z0; z <= z1; z++) {
        const key = row + z;
        let list = cells.get(key);
        if (!list) {
          list = [];
          cells.set(key, list);
        }
        list.push(box);
      }
    }
  }

  return function crosswalkWait(vehicle, proposed, poseAt = d => vehicle.cursor?.poseAt(d)) {
    if (!(proposed > 0) || !Number.isFinite(proposed)) return proposed;
    const halfLength = vehicle.length / 2 + 0.4, halfWidth = vehicle.width / 2 + 0.2;
    const reach = Math.hypot(halfLength, halfWidth);
    const footprint = { x: 0, z: 0, y: 0, heading: 0, halfLength, halfWidth, height: 1 };
    function onCrosswalk(distance) {
      const pose = poseAt(distance);
      if (!pose) return false;
      footprint.x = pose.x;
      footprint.z = pose.z;
      footprint.y = pose.y;
      footprint.heading = pose.heading;
      const x0 = cell(pose.x - reach), x1 = cell(pose.x + reach);
      const z0 = cell(pose.z - reach), z1 = cell(pose.z + reach);
      for (let x = x0; x <= x1; x++) {
        const row = x * 8192;
        for (let z = z0; z <= z1; z++) {
          const list = cells.get(row + z);
          if (!list) continue;
          for (let i = 0; i < list.length; i++) {
            if (orientedBoxesOverlap(list[i], footprint)) return true;
          }
        }
      }
      return false;
    }
    if (!onCrosswalk(proposed)) return proposed;
    // If braking carries the nose past the near boundary, keep the hold
    // instead of moving the target back to the middle of the crossing.
    for (let d = proposed; d > 0; ) {
      d = Math.max(0, d - 0.5);
      if (!onCrosswalk(d)) return d;
    }
    return 0;
  };
}
