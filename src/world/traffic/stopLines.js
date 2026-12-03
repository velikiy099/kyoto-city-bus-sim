import { SIGNAL_STOP_LINE_OFFSET } from "./dynamics.js";
import { createCrosswalkWait } from "./crosswalkWait.js";

// The first two corners span the incoming lanes, from the outer side
// towards the centre of the road. The normal points into the junction.
function stripeFrame(line) {
  if (line.quad?.length !== 4) return null;
  const [a, b, c, d] = line.quad;
  const dx = ((b[0] - a[0]) + (c[0] - d[0])) / 2;
  const dz = ((b[2] - a[2]) + (c[2] - d[2])) / 2;
  const width = Math.hypot(dx, dz);
  if (width < 0.1) return null;
  return {
    line, x: (a[0] + c[0]) / 2, y: (a[1] + c[1]) / 2, z: (a[2] + c[2]) / 2,
    tx: dz / width, tz: -dx / width, halfWidth: width / 2,
  };
}

function crossingDistance(item, stripe) {
  for (let i = 1; i < item.points.length; i++) {
    const a = item.points[i - 1], b = item.points[i];
    const dx = b[0] - a[0], dz = b[2] - a[2];
    const along = dx * stripe.tx + dz * stripe.tz;
    const length = item.cumulative[i] - item.cumulative[i - 1];
    if (along <= 0 || along < 0.7 * length) continue;
    const fraction = ((stripe.x - a[0]) * stripe.tx + (stripe.z - a[2]) * stripe.tz) / along;
    if (fraction < 0 || fraction > 1) continue;
    const x = a[0] + fraction * dx - stripe.x, z = a[2] + fraction * dz - stripe.z;
    if (Math.abs(x * stripe.tz - z * stripe.tx) > stripe.halfWidth + 0.05) continue;
    if (Math.abs(a[1] + fraction * (b[1] - a[1]) - stripe.y) > 2) continue;
    return item.cumulative[i - 1] + fraction * length;
  }
  return null;
}

// Service distances are derived from World stop lines after they have been
// painted. This projection cannot change a bar or another vehicle's target.
export function projectRouteStopLines(signals, path, lines, graph, elevations) {
  const nodes = graph.nodes.filter(node => node.signal);
  const stripes = lines.map(stripeFrame).filter(Boolean);
  for (const signal of signals) {
    const [x, z] = path.getPoint(signal.s);
    const nearby = nodes.filter(node => Math.hypot(x - node.point[0], z - node.point[1]) < 30);
    const nodeIds = new Set(nearby.map(node => node.id));
    const crossings = [];
    const first = path._locate(signal.s - 55).i, last = path._locate(signal.s + 5).i + 1;
    for (const stripe of stripes) {
      if (!nodeIds.has(stripe.line.signalNode)) continue;
      for (let i = first; i < last; i++) {
        const a = path.points[i], b = path.points[i + 1];
        const dx = b[0] - a[0], dz = b[1] - a[1];
        const projection = dx * stripe.tx + dz * stripe.tz;
        if (projection < 0.65 * (path.cum[i + 1] - path.cum[i])) continue;
        const t = ((stripe.x - a[0]) * stripe.tx + (stripe.z - a[1]) * stripe.tz) / projection;
        if (t < 0 || t > 1) continue;
        if (elevations && Math.abs(elevations[i] + t * (elevations[i + 1] - elevations[i]) - stripe.y) > 2) continue;
        const across = Math.abs((a[0] + t * dx - stripe.x) * stripe.tz - (a[1] + t * dz - stripe.z) * stripe.tx);
        if (across > stripe.halfWidth + 0.05) continue;
        crossings.push({ stripe, s: path.cum[i] + t * (path.cum[i + 1] - path.cum[i]) });
      }
    }
    crossings.sort((a, b) => a.s - b.s);
    const match = crossings[0];
    signal.signalNodes = [...nodeIds];
    if (match) {
      signal.stopLineId = match.stripe.line.id;
      signal.stopLineS = +match.s.toFixed(3);
    }
  }
}

// Link a surveyed stop sign and its painted line to the trimmed navigation
// edge. Signal stops, which may fall on different outgoing curves, are bound
// to each runtime movement below.
export function bindPaintedStopSigns(graph, lines) {
  const edges = new Map(graph.edges.map(edge => [edge.id, edge]));
  for (const line of lines) {
    if (line.kind !== "stop") continue;
    const stripe = stripeFrame(line);
    for (const id of line.approachEdges) {
      const edge = edges.get(id);
      if (edge?.to !== line.junctionNode || edge.junctionControl !== "stop") continue;
      const cumulative = [0];
      for (let i = 1; i < edge.points.length; i++) {
        const [x, , z] = edge.points[i - 1], [nx, , nz] = edge.points[i];
        cumulative.push(cumulative[i - 1] + Math.hypot(nx - x, nz - z));
      }
      const cut = crossingDistance({ points: edge.points, cumulative }, stripe);
      if (cut != null) edge.junctionStopDistance = +cut.toFixed(3);
    }
  }
}

export function bindTrafficStopLines(runtime, network) {
  runtime.crosswalkWait = createCrosswalkWait(network?.overlays?.roads?.crosswalks);
  const byApproach = new Map();
  for (const line of network?.overlays?.roads?.stopLines ?? []) {
    if (!line.signalNode) continue;
    const stripe = stripeFrame(line);
    if (stripe) for (const id of line.approachEdges) byApproach.set(id, stripe);
  }
  // The same first connector can have distinct paths for right turns across
  // a median. Measure on the movement's actual curve.
  const variants = new Map();
  for (const [entry, turns] of runtime.dividedTurns ?? []) {
    variants.set(entry, [...turns.values()].map(pieces => pieces[0]));
  }
  for (const item of [...runtime.paths.values(), ...[...variants.values()].flat()]) {
    delete item.signalStops;
    delete item.junctionEntryDistance;
  }
  for (const item of runtime.paths.values()) {
    if (!item.edge || item.edge.insideSignalJunction || !runtime.nodeById.get(item.edge.to)?.signal) continue;
    const stripe = byApproach.get(item.id);
    const node = item.edge.to, heading = runtime.edgeEndHeading.get(item.id);
    const cut = stripe && stripe.line.signalNode === node ? crossingDistance(item, stripe) : null;
    if (cut != null) {
      item.signalStops = [{ distance: cut, node, heading }];
      if (stripe.line.earlyEntry) item.junctionEntryDistance = cut;
      continue;
    }
    const movements = (runtime.connectorsByEdge.get(item.id) ?? [])
      .flatMap(c => [runtime.paths.get(c.id), ...(variants.get(c.id) ?? [])]).filter(Boolean);
    const unmarked = [];
    for (const movement of movements) {
      const d = stripe && stripe.line.signalNode === node ? crossingDistance(movement, stripe) : null;
      if (d == null) unmarked.push(movement);
      else movement.signalStops = [{ distance: d, node, heading }];
    }
    if (item.length < SIGNAL_STOP_LINE_OFFSET + 3) continue;
    if (unmarked.length === movements.length) {
      item.signalStops = [{ distance: item.length - SIGNAL_STOP_LINE_OFFSET, node, heading }];
    } else {
      // A turn that branches before the paint must wait upstream of the
      // junction. Keep this fallback exclusive to this branch.
      for (const branch of unmarked) branch.signalStops = [{ distance: -SIGNAL_STOP_LINE_OFFSET, node, heading }];
    }
  }
}

// Arc distance from this vehicle's front bumper to an actual painted bar.
// A passed stripe never becomes a stop target again halfway across a junction.
export function npcRedStopGap(cursor, vehicleLength, signalsApi, simulationTime, horizon = 55) {
  let start = -cursor.distance - vehicleLength / 2;
  for (const { item } of cursor.entries) {
    for (const stop of item.signalStops ?? []) {
      const gap = start + stop.distance;
      if (gap < 0 || gap > horizon) continue;
      if (signalsApi.shouldNpcStop(stop.node, stop.heading, simulationTime)) return gap;
    }
    if (item.connector?.turn) break;
    start += item.length;
    if (start > horizon) break;
  }
  return Infinity;
}
