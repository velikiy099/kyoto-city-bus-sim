import { CFG } from "../../config.js";
import { orientedBoxesOverlap } from "./dynamics.js";

const cache = new WeakMap();
const margin = 0.35; // steering deviation and interpolation between samples
const entryGap = CFG.traffic.driver.minGap;

// Find where the long bus sweeps into the opposing lane on a bend within
// one road edge. Intersection turns have their own signals and priority.
function sharedBends(path, item, agent, busS) {
  const runtime = agent.cursor.runtime;
  const zones = [];
  let zone = null;
  const center = CFG.bus.length / 2 - CFG.bus.rearOverhang;
  function opposingRouteS(p) {
    const q = path.closestS([p.x, p.z], busS, item.length + 85);
    const [tx, tz] = path.getTangent(q.s);
    return q.dist <= 6 && Math.sin(p.heading) * tx + Math.cos(p.heading) * tz < -0.7 ? q.s : null;
  }
  for (let d = 0; d <= item.length; d++) {
    const before = runtime.sample(item, Math.max(0, d - 15));
    const after = runtime.sample(item, Math.min(item.length, d + 15));
    if (Math.cos(before.heading - after.heading) > 0.92) continue;
    const p = runtime.sample(item, d);
    // Both ends must follow the opposing side of this road. A car on a
    // side street can briefly point against the bus as it enters a junction.
    const routeS = opposingRouteS(p);
    if (routeS == null || opposingRouteS(before) == null || opposingRouteS(after) == null) continue;
    const car = { x: p.x, z: p.z, heading: p.heading, halfWidth: agent.width / 2, halfLength: agent.length / 2 };
    for (let s = Math.max(0, routeS - CFG.bus.length); s <= Math.min(routeS + CFG.bus.length / 2, path.length); s++) {
      const [x, z] = path.getPoint(s), [fx, fz] = path.getTangent(s);
      if (!orientedBoxesOverlap(car, { x: x + fx * center, z: z + fz * center, heading: Math.atan2(fx, fz),
        halfWidth: CFG.bus.width / 2 + margin, halfLength: CFG.bus.length / 2 + margin })) continue;
      if (!zone || d - zone.carEnd > 3) {
        zone = { carStart: d, carEnd: d, busStart: s, busEnd: s };
        zones.push(zone);
      }
      zone.carEnd = d;
      zone.busStart = Math.min(zone.busStart, s);
      zone.busEnd = Math.max(zone.busEnd, s);
    }
  }
  return zones;
}

export function narrowBendPriority(path, agent, busS, busSpeed, busHeading, busLat) {
  const item = agent.cursor?.current;
  if (!item?.edge || !agent.cursor.runtime || !path.closestS || Math.abs(busLat) > CFG.bus.width ||
      item.edge.roadWidth > CFG.bus.width + agent.width + 2.5) return null;
  const [fx, fz] = path.getTangent(busS);
  if (Math.sin(busHeading) * fx + Math.cos(busHeading) * fz < 0.75) return null;
  // A route may revisit a road. Match the appropriate visit near the bus.
  let samples = cache.get(item);
  if (!samples || samples.path !== path) {
    samples = { path, bySize: new Map() };
    cache.set(item, samples);
  }
  const key = [agent.width, agent.length, Math.floor(busS / 120)].join("/");
  if (!samples.bySize.has(key)) samples.bySize.set(key, sharedBends(path, item, agent, busS));
  for (const z of samples.bySize.get(key)) {
    const carGap = z.carStart - agent.cursor.distance, busGap = z.busStart - busS;
    if (agent.cursor.distance > z.carEnd + 1 || busS > z.busEnd + 1 ||
        carGap > Math.max(18, agent.v * 5) || busGap > Math.max(18, busSpeed * 5)) continue;
    const carV = Math.max(1, agent.v), busV = Math.max(1, busSpeed);
    if ((z.carEnd - agent.cursor.distance) / carV + 1 < busGap / busV ||
        (z.busEnd - busS) / busV + 1 < carGap / carV || (carGap < 0 && busGap < 0)) continue;
    if (busGap <= 0 || (carGap > 0 && busGap / busV <= carGap / carV)) {
      return { carGap: Math.max(0, carGap - entryGap), busGap: Infinity };
    }
    return { carGap: Infinity, busGap: Math.max(0, busGap - entryGap) };
  }
  return null;
}
