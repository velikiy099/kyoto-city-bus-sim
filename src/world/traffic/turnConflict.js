import { orientedBoxesOverlap } from "./dynamics.js";
import { advanceNpcHeading, npcYawRate } from "./npcDriver.js";

// Cache the swept bodies by connector and vehicle size. The approach and
// departure matter too: a long vehicle can still swing across the other turn
// after its centre has left the curve.
export function createTurnConflict(runtime) {
  const sweeps = new Map(), pairs = new Map(), compoundByPiece = new WeakMap();
  const pathIds = new WeakMap();
  let nextPathId = 0;
  function idFor(item) {
    if (!pathIds.has(item)) pathIds.set(item, nextPathId++);
    return pathIds.get(item);
  }
  for (const variants of runtime.dividedTurns?.values() ?? []) {
    for (const pieces of variants.values()) for (const piece of pieces) compoundByPiece.set(piece, pieces);
  }
  function sweep(move, vehicle, plan) {
    const { length = 4.5, width = 1.82, height = 1.8 } = vehicle;
    let parts = plan;
    if (!parts && vehicle.cursor?.entries) {
      for (const { item } of vehicle.cursor.entries) {
        const candidate = compoundByPiece.get(item);
        if (candidate && (candidate[0].id === move.id || candidate[2].id === move.id)) {
          parts = candidate;
          break;
        }
      }
    }
    const single = !parts;
    if (single) parts = [runtime.paths.get(move.id)];
    const partKey = single
      ? idFor(parts[0])
      : parts.length === 3
        ? `${idFor(parts[0])}:${idFor(parts[1])}:${idFor(parts[2])}`
        : parts.map(idFor).join(":");
    const key = `${move.id}/${partKey}/${length}/${width}/${height}/${vehicle.wheelbase}/${vehicle.maxSteerRad}/${vehicle.steerSpeedFactor}`;
    if (sweeps.has(key)) return sweeps.get(key);
    const from = runtime.paths.get(parts[0].connector.from), to = runtime.paths.get(parts.at(-1).connector.to);
    const turnLength = parts.reduce((sum, item) => sum + item.length, 0);
    const origin = move.id === parts[0].id ? 0 : turnLength - parts.at(-1).length;
    const points = [], step = 0.65;
    const entry = Math.min(-length, (from.junctionEntryDistance ?? from.length) - from.length);
    const start = Math.max(-from.length, entry), end = turnLength + Math.min(to.length, length + 1);
    let heading = runtime.sample(from, from.length + start).heading;
    const yawPerMeter = vehicle.wheelbase ? npcYawRate(vehicle, 3) / 3 : Infinity;
    const segments = [...parts, to];
    let segment = 0, segmentStart = 0;
    for (let d = start; ; d = Math.min(end, d + step)) {
      while (segment < segments.length - 1 && d >= segmentStart + segments[segment].length) {
        segmentStart += segments[segment++].length;
      }
      const p = d < 0 ? runtime.sample(from, from.length + d) : runtime.sample(segments[segment], d - segmentStart);
      heading = advanceNpcHeading(heading, p.heading, yawPerMeter * step);
      points.push({ d: d - origin, x: p.x, z: p.z, y: p.y + height / 2, heading, height,
        halfLength: length / 2 + 0.15, halfWidth: width / 2 + 0.1 });
      if (d === end) break;
    }
    const result = { id: sweeps.size, points };
    sweeps.set(key, result);
    return result;
  }

  // first and last are vehicle-centre distances from the connector start.
  return function turnConflict(move, car, otherMove, otherCar, plan, otherPlan) {
    const a = sweep(move, car, plan), b = sweep(otherMove, otherCar, otherPlan), key = a.id * 65536 + b.id;
    if (!pairs.has(key)) {
      let first = Infinity, last = -Infinity, otherFirst = Infinity, otherLast = -Infinity;
      for (const p of a.points) {
        for (const q of b.points) {
          if (!orientedBoxesOverlap(p, q)) continue;
          first = Math.min(first, p.d);
          last = Math.max(last, p.d);
          otherFirst = Math.min(otherFirst, q.d);
          otherLast = Math.max(otherLast, q.d);
        }
      }
      pairs.set(key, Number.isFinite(first) ? { first, last } : null);
      pairs.set(b.id * 65536 + a.id, Number.isFinite(otherFirst) ? { first: otherFirst, last: otherLast } : null);
    }
    return pairs.get(key);
  };
}
