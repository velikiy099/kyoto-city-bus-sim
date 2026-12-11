// Use the physical OSM arms, before trimming lanes or choosing a bus service.
// Model through-paint conservatively. Comparable roads (or uncertain markings)
// leave an unpainted junction. Explicitly signed priority is independent of paint.
const rank = { motorway: 6, trunk: 5, primary: 4, secondary: 3, tertiary: 2, unclassified: 1 };
const midpoint = (a, b) => a.map((v, i) => (v + b[i]) / 2);
const dot = (a, b) => a.tx * b.tx + a.tz * b.tz;

function fromJunction(lane, distance) {
  const { points } = lane.edge, step = lane.incoming ? -1 : 1;
  let i = lane.incoming ? points.length - 1 : 0;
  while (i + step >= 0 && i + step < points.length) {
    const a = points[i], b = points[i + step];
    const length = Math.hypot(b[0] - a[0], b[2] - a[2]);
    if (length > 0 && distance <= length) return a.map((v, k) => v + (b[k] - v) * distance / length);
    distance -= length;
    i += step;
  }
  return points[i];
}

function allowsPaint(arm, direction) {
  const tag = arm.tags[`lane_markings:${direction === 1 ? "forward" : "backward"}`] ?? arm.tags.lane_markings;
  if (tag === "no") return false;
  // A two-way street without mapped lanes is not evidence of a centre stripe.
  return tag === "yes" || Number(arm.tags.lanes) >= 2 ||
    Number(arm.tags["lanes:forward"] ?? 0) + Number(arm.tags["lanes:backward"] ?? 0) >= 2;
}

function roadArms(node, edges, roads) {
  const arms = new Map();
  for (const [ids, incoming] of [[node.incoming, true], [node.outgoing, false]]) {
    for (const id of ids ?? []) {
      const edge = edges.get(id);
      if (!edge || edge.points.length < 2) continue;
      const key = `${edge.wayId}:${edge.segmentIndex}`;
      if (!arms.has(key)) {
        const lane = { edge, incoming }, a = fromJunction(lane, 0), b = fromJunction(lane, 6);
        const length = Math.hypot(b[0] - a[0], b[2] - a[2]);
        if (length < 0.1) continue;
        arms.set(key, { tx: (b[0] - a[0]) / length, tz: (b[2] - a[2]) / length, y: a[1],
          wayId: edge.wayId, name: edge.name, rank: rank[edge.highway] ?? 0, width: edge.roadWidth,
          tags: roads.get(edge.wayId)?.tags ?? {}, incoming: [], outgoing: [] });
      }
      arms.get(key)[incoming ? "incoming" : "outgoing"].push({ edge, incoming });
    }
  }
  return [...arms.values()];
}

const signedYield = arm => arm.incoming.length > 0 && arm.incoming.every(lane => lane.edge.junctionControl);

function dominant(main, side) {
  return signedYield(side) ||
    (main.rank > side.rank && (!main.width || !side.width || main.width >= side.width)) ||
    (main.width > 0 && side.width > 0 && main.width >= side.width * 1.5 && main.width - side.width >= 2);
}

// Each lane row is sorted from the road centre toward the curb. For an
// undivided road, lane 0 is the innermost lane in the physical World graph.
function throughMarkings(first, second, radius) {
  const markings = [];
  function add(kind, a, b, lanes) {
    if (!lanes.length || [...a, ...b].some(lane => lane.edge.length < radius)) return;
    const approaches = lanes.map(lane => lane.edge).filter(edge => !edge.junctionControl);
    if (!approaches.length) return;
    const steps = Math.ceil(radius);
    const points = Array.from({ length: steps * 2 + 1 }, (_, i) => {
      const d = radius * (i - steps) / steps;
      const pair = d < 0 ? a : b;
      if (i === steps) return midpoint(midpoint(fromJunction(a[0], 0), fromJunction(a[1], 0)),
        midpoint(fromJunction(b[0], 0), fromJunction(b[1], 0)));
      return midpoint(fromJunction(pair[0], Math.abs(d)), fromJunction(pair[1], Math.abs(d)));
    });
    if (Math.hypot(points.at(-1)[0] - points[0][0], points.at(-1)[2] - points[0][2]) < radius) return;
    markings.push({ kind, points, approachEdges: approaches.map(e => e.id).sort() });
  }
  for (const arm of [first, second]) {
    arm.incoming.sort((a, b) => a.edge.lane - b.edge.lane);
    arm.outgoing.sort((a, b) => a.edge.lane - b.edge.lane);
  }
  const noDivider = arm => ["no", "median", "kerb", "barrier"].includes(arm.tags.divider);
  if (first.incoming.length && first.outgoing.length && second.incoming.length && second.outgoing.length &&
      [first, second].every(arm => !noDivider(arm) && allowsPaint(arm, 1) && allowsPaint(arm, -1))) {
    add("center", [first.incoming[0], first.outgoing[0]], [second.incoming[0], second.outgoing[0]],
      [...first.incoming, ...second.incoming]);
  }
  for (const [a, b] of [[first, second], [second, first]]) {
    if (!a.incoming.length || !b.outgoing.length || !allowsPaint(a, a.incoming[0].edge.direction) ||
        !allowsPaint(b, b.outgoing[0].edge.direction)) continue;
    for (let i = 1; i < Math.min(a.incoming.length, b.outgoing.length); i++) {
      add("lane", [a.incoming[i - 1], a.incoming[i]], [b.outgoing[i - 1], b.outgoing[i]], a.incoming);
    }
  }
  return markings;
}

function hasCrosswalk(source, node, radius) {
  const [x, z] = node.point;
  return (source.crossings ?? []).some(crossing => {
    if (crossing.tags?.crossing === "unmarked") return false;
    return crossing.points?.some(([bx, bz], i, points) => {
      const [ax, az] = points[Math.max(0, i - 1)];
      const dx = bx - ax, dz = bz - az;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)));
      return Math.hypot(ax + t * dx - x, az + t * dz - z) < radius + 2;
    });
  });
}

export function setMarkedPriorityRoads(graph, source) {
  const edges = new Map(graph.edges.map(edge => [edge.id, edge]));
  const roads = new Map((source.roads ?? []).map(way => [way.id, way]));
  const junctions = [];
  for (const node of graph.nodes) {
    const arms = roadArms(node, edges, roads);
    if (!arms.some((a, i) => arms.slice(i + 1).some(b => Math.abs(dot(a, b)) < 0.85 && Math.abs(a.y - b.y) < 2))) continue;
    const fullRadius = Math.max(3.5, ...arms.map(a => (a.width ?? 5) / 2 + 1));
    let radius = fullRadius;
    // When a wide arterial continues straight past narrow minor side-street arm(s)
    // (e.g. Gojo-dori T-junctions), do not let the arterial's own multi-lane width
    // create an oversized 38m clip zone that erases through lane dividers.
    let throughPair = null;
    for (let i = 0; i < arms.length && !throughPair; i++) {
      for (let j = i + 1; j < arms.length; j++) {
        const a = arms[i], b = arms[j];
        if (dot(a, b) <= -0.92 && Math.abs(a.y - b.y) < 2 &&
            (a.wayId === b.wayId || (a.name && a.name === b.name))) {
          const sides = arms.filter(s => s !== a && s !== b && Math.abs(dot(a, s)) < 0.85 && Math.abs(a.y - s.y) < 2);
          if (sides.length > 0 && sides.every(s => dominant(a, s) && dominant(b, s))) {
            throughPair = { a, b, sides };
            break;
          }
        }
      }
    }
    if (throughPair) {
      const sideRadius = Math.max(3.5, ...throughPair.sides.map(s => (s.width ?? 5) / 2 + 1.5));
      if (sideRadius < radius) radius = sideRadius;
    }
    const junction = {
      node: node.id,
      point: [node.point[0], arms[0].y, node.point[1]],
      radius,
      ...(fullRadius > radius ? { edgeRadius: fullRadius } : {}),
      markings: [],
    };
    junctions.push(junction);
    // Leave the pedestrian crossing itself and signal-controlled junctions clear.
    if (node.signal || hasCrosswalk(source, node, radius)) continue;
    for (const [i, a] of arms.entries()) {
      for (const b of arms.slice(i + 1)) {
        if (dot(a, b) > -0.92 || Math.abs(a.y - b.y) >= 2 ||
            (a.wayId !== b.wayId && (!a.name || a.name !== b.name))) continue;
        const sides = arms.filter(side => Math.abs(dot(a, side)) < 0.85 && Math.abs(a.y - side.y) < 2);
        if (!sides.length || !sides.every(side => dominant(a, side) && dominant(b, side))) continue;
        // Lane counts establish paint along the street, but not its continuity
        // across a four-arm junction. A signed minor approach or a designated
        // through road provides that additional evidence.
        if (sides.length > 1 && !sides.every(signedYield) &&
            ![...a.incoming, ...b.incoming].some(lane => lane.edge.priorityRoad)) continue;
        const minArmLen = Math.min(...[...a.incoming, ...a.outgoing, ...b.incoming, ...b.outgoing].map(l => l.edge.length));
        const throughRadius = minArmLen > radius ? Math.min(minArmLen - 0.1, Math.max(radius, 9.0)) : radius;
        for (const marking of throughMarkings(a, b, throughRadius)) {
          junction.markings.push(marking);
          for (const id of marking.approachEdges) edges.get(id).priorityRoad = true;
        }
      }
    }
  }
  return junctions;
}

// A junction can reach across a median or frontage road in plan view. Mask
// the service's paint only when its source path switches between two OSM
// segments joined at this node. Use the rendered surface to position the gap.
export function routeMarkingVisits(junctions, streets, reference, surface) {
  const segments = streets.flatMap(street => street.segmentPoints.slice(1).map(([bx, bz], i) => {
    const [ax, az] = street.segmentPoints[i], dx = bx - ax, dz = bz - az;
    return { street, ax, az, dx, dz, length: Math.hypot(dx, dz),
      minX: Math.min(ax, bx), maxX: Math.max(ax, bx), minZ: Math.min(az, bz), maxZ: Math.max(az, bz) };
  }));
  const visits = [];
  for (const { node, point: [x, , z], radius } of junctions) {
    const passes = surface.nearbyPasses([x, z], radius);
    if (!passes.length) continue;
    const range = 2 * radius + 6;
    const nearby = segments.filter(p => p.length && p.minX <= x + range && p.maxX >= x - range &&
      p.minZ <= z + range && p.maxZ >= z - range);
    const connected = street => street && (street.fromKey === node || street.toKey === node);
    function streetAt(s) {
      const [px, pz] = reference.getPoint(s), [tx, tz] = reference.getTangent(s);
      let street = null, best = Infinity;
      for (const p of nearby) {
        const t = Math.max(0, Math.min(1, ((px - p.ax) * p.dx + (pz - p.az) * p.dz) / p.length ** 2));
        const distance = Math.hypot(px - p.ax - t * p.dx, pz - p.az - t * p.dz);
        // At a turn the original route may have a rounded corner. Prefer
        // the road following the service's direction at a shared endpoint.
        const alignment = Math.abs((tx * p.dx + tz * p.dz) / p.length);
        const score = distance + 2 * (1 - alignment);
        if (score < best) { street = p.street; best = score; }
      }
      return street;
    }
    for (const pass of passes) {
      const from = Math.max(0, pass.s - radius), to = Math.min(reference.length, pass.s + radius);
      let previous = streetAt(from);
      for (let s = from; s < to; s += 1) {
        const street = streetAt(Math.min(s + 1, to));
        if (street !== previous && connected(previous) && connected(street)) {
          visits.push({ node, s: +pass.s.toFixed(3) });
          break;
        }
        previous = street;
      }
    }
  }
  return visits;
}
