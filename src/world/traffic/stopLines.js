import { SIGNAL_STOP_LINE_OFFSET } from "./dynamics.js";
import { createCrosswalkWait } from "./crosswalkWait.js";

// The quad runs across the carriageway from the first to the second corner.
// Opposing route markings are written in the route's frame, facing backwards.
function stripeFrame(line) {
  if (line.quad?.length !== 4) return null;
  const [a, b, c, d] = line.quad;
  const dx = ((b[0] - a[0]) + (c[0] - d[0])) / 2;
  const dz = ((b[2] - a[2]) + (c[2] - d[2])) / 2;
  const width = Math.hypot(dx, dz);
  if (width < 0.1) return null;
  const sign = line.kind === "route-opposing" ? -1 : 1;
  return {
    line, x: (a[0] + c[0]) / 2, y: (a[1] + c[1]) / 2, z: (a[2] + c[2]) / 2,
    tx: sign * dz / width, tz: -sign * dx / width, halfWidth: width / 2,
  };
}

function nearestBy(items, coordinate, distanceTo) {
  let nearest = null;
  let minimum = Infinity;
  for (const item of items) {
    const distance = distanceTo(coordinate, item);
    if (distance < minimum) {
      nearest = item;
      minimum = distance;
    }
  }
  return nearest;
}

const horizontalDistance = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

function signalPositions(network, path) {
  return (network.signals ?? []).map(signal => {
    const [x, z] = path.getPoint(signal.s);
    return { s: signal.s, x, z };
  });
}

// At a skewed junction the end of the incoming graph edge can already lie
// across the bus's lane. Put its bar on the approach side of that lane. Keep
// the original signal direction because the approach bends before the node.
function protectSkewApproaches(network, path, signals, stripes) {
  const graph = network.trafficGraph;
  const nodes = new Map((graph?.nodes ?? []).filter(n => n.signal && n.point).map(n => [n.id, n]));
  const bars = stripes.filter(s => s.line.kind === "graph");
  const existing = new Set(bars.map(s => s.line.approachEdge));
  const replacements = new Map();
  for (const edge of graph?.edges ?? []) {
    const node = nodes.get(edge.to);
    if (!node || existing.has(edge.id) || edge.points.length < 2) continue;
    const signal = nearestBy(signals, node.point, (p, s) => Math.hypot(p[0] - s.x, p[1] - s.z));
    if (!signal || Math.hypot(node.point[0] - signal.x, node.point[1] - signal.z) > 25) continue;
    const points = edge.points, end = points.at(-1), beforeEnd = points.at(-2);
    const heading = Math.atan2(end[0] - beforeEnd[0], end[2] - beforeEnd[2]);
    const near = path.closestS([end[0], end[2]], signal.s, 50);
    const [tx, tz] = path.getTangent(near.s);
    if (Math.abs(Math.sin(heading) * tx + Math.cos(heading) * tz) > 0.85 ||
        Math.abs(near.lateral) < 1.3 || near.dist > 12) continue;
    const bar = nearestBy(bars, end, (a, b) => Math.hypot(a[0] - b.x, a[2] - b.z));
    if (!bar || replacements.has(bar.line) || Math.hypot(end[0] - bar.x, end[2] - bar.z) > 3 ||
        Math.abs(end[1] - bar.y) > 2 || Math.sin(heading) * bar.tx + Math.cos(heading) * bar.tz < 0.98) continue;

    const side = Math.sign(near.lateral);
    let lateral = Math.abs(near.lateral), walked = 0;
    for (let i = points.length - 1; i > 0 && walked < 28; i--) {
      const a = points[i], b = points[i - 1];
      const dx = a[0] - b[0], dz = a[2] - b[2], length = Math.hypot(dx, dz);
      if (length < 1e-4) continue;
      const next = side * path.closestS([b[0], b[2]], signal.s, 50).lateral;
      // Reserve the width of both vehicles and room for a nose at an angle.
      if (next <= -3.5) {
        const t = (lateral + 3.5) / (lateral - next);
        if (walked + length * t > 28) break;
        const x = a[0] - dx * t, z = a[2] - dz * t, y = a[1] + (b[1] - a[1]) * t;
        const ux = dx / length, uz = dz / length;
        const quad = bar.line.quad.map(([px, py, pz]) => {
          const along = (px - bar.x) * bar.tx + (pz - bar.z) * bar.tz;
          const across = (px - bar.x) * bar.tz - (pz - bar.z) * bar.tx;
          return [x + along * ux + across * uz, y + py - end[1], z + along * uz - across * ux];
        });
        replacements.set(bar.line, { ...bar.line, quad, approachEdge: edge.id, signalHeading: heading });
        break;
      }
      lateral = next;
      walked += length;
    }
  }
  return replacements;
}

// A generated stop bar near the exit of a bus's left turn can fall inside
// the pedestrian crossing. A vehicle stopped there occupies the bus's swing.
// Use the painted crossing on the opposing approach to locate the stop bar.
function clearTurnExitCrosswalks(network, stripes, replacements) {
  const crossings = network.overlays?.roads?.crosswalks ?? [];
  const nodes = (network.trafficGraph?.nodes ?? []).filter(node => node.signal && node.point);
  for (const turn of network.turnIntersections ?? []) {
    if (turn.angleDeg >= -45) continue;
    const crossingsAtExit = crossings.filter(c => c.routeS >= turn.sIn && c.routeS <= turn.sOut + 12);
    if (!crossingsAtExit.length) continue;
    const node = nodes.find(n => Math.hypot(turn.x - n.point[0], turn.z - n.point[1]) < 2);
    if (!node) continue;
    for (const bar of stripes) {
      if (bar.line.kind !== "graph" || bar.line.approachEdge || replacements.has(bar.line) ||
          Math.hypot(bar.x - turn.x, bar.z - turn.z) > 22 ||
          bar.tx * Math.sin(turn.headingOut) + bar.tz * Math.cos(turn.headingOut) > -0.93) continue;
      const across = ([x, , z]) => (x - bar.x) * bar.tz - (z - bar.z) * bar.tx;
      const along = ([x, , z]) => (x - bar.x) * bar.tx + (z - bar.z) * bar.tz;
      for (const crossing of crossingsAtExit) {
        const tread = crossing.stripes.filter(quad => {
          const [a, b] = quad, dx = b[0] - a[0], dz = b[2] - a[2];
          return Math.abs(a[1] - bar.y) < 2 && Math.abs(dx * bar.tx + dz * bar.tz) > 0.85 * Math.hypot(dx, dz) &&
            Math.min(...quad.map(across)) < bar.halfWidth && Math.max(...quad.map(across)) > -bar.halfWidth;
        }).flat();
        if (!tread.length) continue;
        const distances = tread.map(along), entrance = Math.min(...distances);
        if (entrance > 0 || Math.max(...distances) < 0) continue;
        const setback = 2 - entrance;
        const quad = bar.line.quad.map(([x, y, z]) => [x - setback * bar.tx, y, z - setback * bar.tz]);
        replacements.set(bar.line, { ...bar.line, quad, signalNode: node.id });
        break;
      }
    }
  }
}

// A divided junction can have several graph nodes, each with its own bar.
// Keep the route bar across its lanes, including on previously compiled maps.
export function resolveRoadStopLines(network, path) {
  const lines = network.overlays?.roads?.stopLines;
  if (!lines?.length) return lines;
  const signals = signalPositions(network, path);
  const stripes = lines.map(stripeFrame).filter(Boolean);
  const routeStripes = stripes.filter(stripe => stripe.line.kind !== "graph");
  for (const stripe of routeStripes) {
    stripe.signal = nearestBy(signals, stripe.line.routeS, (s, signal) => Math.abs(s - signal.s));
  }
  const duplicates = new Set();
  for (const graph of stripes.filter(stripe => stripe.line.kind === "graph")) {
    const signal = nearestBy(signals, graph, horizontalDistance);
    for (const route of routeStripes) {
      if (!signal || route.signal !== signal) continue;
      const dx = graph.x - route.x, dz = graph.z - route.z;
      const along = dx * route.tx + dz * route.tz;
      const across = Math.abs(dx * route.tz - dz * route.tx);
      if (Math.abs(along) > 34 || Math.abs(graph.y - route.y) > 2
          || route.tx * graph.tx + route.tz * graph.tz < 0.9) continue;
      // Require most of the narrower stripe to occupy the same carriageway.
      if (across > Math.max(route.halfWidth, graph.halfWidth) - 0.2 * Math.min(route.halfWidth, graph.halfWidth)) continue;
      // The opposite route bar can lie inside a divided intersection. Traffic
      // approaching from that side must stop at the outer graph bar instead.
      duplicates.add(route.line.kind === "route-opposing" && along < -8 ? route.line : graph.line);
    }
  }
  const replacements = protectSkewApproaches(network, path, signals, stripes);
  clearTurnExitCrosswalks(network, stripes, replacements);
  return lines.filter(line => !duplicates.has(line) || line.approachEdge || replacements.has(line))
    .map(line => replacements.get(line) ?? line);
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

export function bindTrafficStopLines(runtime, network, path) {
  runtime.crosswalkWait = createCrosswalkWait(network?.overlays?.roads?.crosswalks);
  const lines = network?.overlays?.roads?.stopLines;
  const signalNodes = [...runtime.nodeById.values()].filter(node => node.signal && node.point);
  // A divided turn traverses the same graph nodes on a different curve.
  // Measure any painted stop line on the curve that will actually cross it.
  const turnSequences = [...(runtime.dividedTurns?.values() ?? [])].flatMap(variants => [...variants.values()]);
  const allPaths = [...runtime.paths.values(), ...turnSequences.flat()];
  for (const item of allPaths) {
    delete item.signalStops;
    delete item.junctionEntryDistance;
  }
  const approaches = [...runtime.paths.values()].filter(item => item.edge && runtime.nodeById.get(item.edge.to)?.signal);
  function fallbackStop(item) {
    return { distance: item.length - SIGNAL_STOP_LINE_OFFSET, node: item.edge.to, heading: runtime.edgeEndHeading.get(item.id) };
  }
  if (!lines?.length) {
    for (const item of allPaths) {
      if (item.edge && runtime.nodeById.get(item.edge.to)?.signal && item.length >= SIGNAL_STOP_LINE_OFFSET + 3) {
        item.signalStops = [fallbackStop(item)];
      }
    }
    return;
  }
  const signals = signalPositions(network, path);
  const nodeSignals = new Map();
  for (const node of signalNodes) {
    const signal = nearestBy(signals, node, (n, s) => Math.hypot(n.point[0] - s.x, n.point[1] - s.z));
    if (signal && Math.hypot(node.point[0] - signal.x, node.point[1] - signal.z) <= 25) nodeSignals.set(node.id, signal);
  }
  const stripes = lines.map(stripeFrame).filter(Boolean);
  for (const stripe of stripes) {
    if (stripe.line.kind === "graph") {
      if (runtime.nodeById.get(stripe.line.signalNode)?.signal) {
        stripe.node = stripe.line.signalNode;
        continue;
      }
      const approach = runtime.paths.get(stripe.line.approachEdge);
      if (approach?.edge) {
        stripe.node = approach.edge.to;
        continue;
      }
      // Compiled graph bars cross their incoming lanes just before the end.
      let best = Infinity;
      for (const item of approaches) {
        const end = item.points.at(-1);
        if (Math.hypot(end[0] - stripe.x, end[2] - stripe.z) > stripe.halfWidth + 4) continue;
        const distance = crossingDistance(item, stripe);
        if (distance == null) continue;
        const fromEnd = item.length - distance;
        if (fromEnd < best) { stripe.node = item.edge.to; best = fromEnd; }
      }
    } else {
      const signal = nearestBy(signals, stripe.line.routeS, (s, signal) => Math.abs(s - signal.s));
      if (!signal) continue;
      const node = nearestBy(signalNodes, signal, (s, n) => Math.hypot(s.x - n.point[0], s.z - n.point[1]));
      if (node && Math.hypot(signal.x - node.point[0], signal.z - node.point[1]) <= 25) stripe.node = node.id;
    }
  }
  for (const item of allPaths) {
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const [x, , z] of item.points) {
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    }
    for (const stripe of stripes) {
      const radius = stripe.halfWidth + 0.05;
      if (!stripe.node || minX > stripe.x + radius || maxX < stripe.x - radius
          || minZ > stripe.z + radius || maxZ < stripe.z - radius) continue;
      const distance = crossingDistance(item, stripe);
      if (distance == null) continue;
      if (item.id === stripe.line.approachEdge) item.junctionEntryDistance = distance;
      (item.signalStops ??= []).push({ distance, node: stripe.node, heading: stripe.line.signalHeading ?? Math.atan2(stripe.tx, stripe.tz) });
    }
  }
  // Some service roads and older signal nodes have no painted approach.
  // Preserve their old setback. A bar on the junction connector already
  // controls its approach, even after the vehicle has left the incoming edge.
  for (const item of approaches) {
    if (item.length < SIGNAL_STOP_LINE_OFFSET + 3) continue;
    const ownSignal = nodeSignals.get(item.edge.to);
    const appliesToJunction = stop => stop.node === item.edge.to || (ownSignal && nodeSignals.get(stop.node) === ownSignal);
    if (item.signalStops?.some(appliesToJunction)) continue;
    const connectors = (runtime.connectorsByEdge.get(item.id) ?? []).map(c => runtime.paths.get(c.id)).filter(Boolean);
    const unmarked = connectors.filter(c => !c.signalStops?.some(appliesToJunction));
    const fallback = fallbackStop(item);
    if (unmarked.length === connectors.length) {
      (item.signalStops ??= []).push(fallback);
    } else {
      for (const connector of unmarked) {
        (connector.signalStops ??= []).push({ ...fallback, distance: -SIGNAL_STOP_LINE_OFFSET });
      }
    }
  }
  for (const pieces of turnSequences) {
    const approach = runtime.paths.get(pieces[0].connector.from);
    // Preserve fallback targets on the approach, upstream of the curve.
    for (const piece of pieces) {
      for (const stop of runtime.paths.get(piece.id).signalStops ?? []) {
        if (stop.distance < 0) (piece.signalStops ??= []).push(stop);
      }
    }
    if (runtime.nodeById.get(approach.edge.to)?.signal && !approach.signalStops?.length && !pieces[0].signalStops?.length) {
      pieces[0].signalStops = [{ ...fallbackStop(approach), distance: -SIGNAL_STOP_LINE_OFFSET }];
    }
  }
  for (const item of allPaths) item.signalStops?.sort((a, b) => a.distance - b.distance);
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
