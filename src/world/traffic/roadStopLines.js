// Physical stop lines are transverse sections of incoming World lanes. Every
// coordinate is in metres on the map; no service itinerary is needed.
function approachPose(points, setback) {
  let remaining = setback;
  for (let i = points.length - 1; i > 0; i--) {
    const a = points[i - 1], b = points[i];
    const dx = b[0] - a[0], dz = b[2] - a[2], length = Math.hypot(dx, dz);
    if (length < 1e-6) continue;
    if (remaining <= length || i === 1) {
      const t = Math.min(1, remaining / length);
      return { x: b[0] - dx * t, z: b[2] - dz * t, y: b[1] - (b[1] - a[1]) * t,
        tx: dx / length, tz: dz / length };
    }
    remaining -= length;
  }
}

// A median or the short link between staggered side streets belongs to the
// interior of their junction. It cannot hold a separate pair of stop lines.
export function dividedSignalLinks(graph) {
  const nodes = new Map(graph.nodes.map(n => [n.id, n]));
  const edges = new Map(graph.edges.map(e => [e.id, e]));
  const links = new Set();
  for (const edge of graph.edges) {
    const a = nodes.get(edge.from), b = nodes.get(edge.to);
    if (!a?.signal || !b?.signal) continue;
    const dx = b.point[0] - a.point[0], dz = b.point[1] - a.point[1], distance = Math.hypot(dx, dz);
    if (distance > 32 || distance < 0.1) continue;
    const oneWayCross = node => node.incoming.some(id => {
      const road = edges.get(id);
      if (!road?.oneway || road.from === edge.from || road.from === edge.to) return false;
      const h = approachPose(road.points, 0), crossing = approachPose(edge.points, 0);
      return h && crossing && Math.abs(h.tx * crossing.tx + h.tz * crossing.tz) < 0.75;
    });
    if (oneWayCross(a) && oneWayCross(b)) {
      links.add(edge.id);
    } else if (distance < 18 && edge.length < 10) {
      links.add(edge.id);
    } else if (distance < 18) {
      const sideOfStreet = node => {
        const sides = new Set();
        for (const id of [...node.incoming, ...node.outgoing]) {
          const arm = edges.get(id);
          const end = nodes.get(arm?.from === node.id ? arm.to : arm?.from);
          if (!end || end === a || end === b) continue;
          const vx = end.point[0] - node.point[0], vz = end.point[1] - node.point[1];
          const side = dx * vz - dz * vx;
          if (Math.abs(side) > 0.8 * distance * Math.hypot(vx, vz)) sides.add(Math.sign(side));
        }
        return sides.size === 1 ? [...sides][0] : 0;
      };
      if (sideOfStreet(a) * sideOfStreet(b) < 0) links.add(edge.id);
    }
  }
  return links;
}

function laneDistance(point, edge) {
  let nearest = Infinity;
  for (let i = 1; i < edge.points.length; i++) {
    const a = edge.points[i - 1], b = edge.points[i];
    const dx = b[0] - a[0], dz = b[2] - a[2];
    const t = Math.max(0, Math.min(1, ((point.x - a[0]) * dx + (point.z - a[2]) * dz) / (dx * dx + dz * dz || 1)));
    if (Math.abs(point.y - a[1] - (b[1] - a[1]) * t) > 2) continue;
    nearest = Math.min(nearest, Math.hypot(point.x - a[0] - dx * t, point.z - a[2] - dz * t));
  }
  return nearest;
}

function stopFrame(lanes, setback, laneWidth) {
  const positions = lanes.map(e => approachPose(e.points, setback));
  const pose = positions[Math.floor(positions.length / 2)];
  const offsets = positions.map(q => -(q.x - pose.x) * pose.tz + (q.z - pose.z) * pose.tx);
  const edge = lanes[0];
  const nominal = laneWidth * lanes.length;
  // Include the paved margin beside the outer lane. In a two-way street the
  // other side of the centre remains reserved for the opposing carriageway.
  const width = Math.min(nominal + laneWidth * 1.5, (edge.roadWidth ?? nominal * (edge.oneway ? 1 : 2)) / (edge.oneway ? 1 : 2));
  const margin = Math.max(0, width - nominal);
  const laneHalf = Math.max(0.4, Math.min(laneWidth / 2, width / lanes.length / 2) - 0.14);
  const low = Math.min(...offsets) - laneHalf - (edge.oneway ? margin / 2 : margin);
  const high = Math.max(...offsets) + laneHalf + (edge.oneway ? margin / 2 : 0);
  return { ...pose, x: pose.x - (low + high) / 2 * pose.tz, z: pose.z + (low + high) / 2 * pose.tx,
    halfWidth: (high - low) / 2 };
}

function pedestrianSetback(frame, node, crossings, maxApproachLength = Infinity) {
  let setback = 0;
  for (const { stripes } of crossings) {
    if (!stripes?.length) continue;
    const [a, b] = stripes[0];
    const dx = b[0] - a[0], dz = b[2] - a[2];
    if (Math.abs(dx * frame.tx + dz * frame.tz) < 0.8 * Math.hypot(dx, dz)) continue;
    let low = Infinity, high = -Infinity;
    for (const stripe of stripes) {
      const x = (stripe[0][0] + stripe[2][0]) / 2, z = (stripe[0][2] + stripe[2][2]) / 2;
      if (Math.abs(stripe[0][1] - frame.y) > 2 ||
          Math.abs(-(x - frame.x) * frame.tz + (z - frame.z) * frame.tx) > frame.halfWidth + 0.5) continue;
      for (const [px, , pz] of stripe) {
        const along = (px - frame.x) * frame.tx + (pz - frame.z) * frame.tz;
        low = Math.min(low, along);
        high = Math.max(high, along);
      }
    }
    const junction = (node.point[0] - frame.x) * frame.tx + (node.point[1] - frame.z) * frame.tz;
    const candidate = 2 - low;
    if ((low + high) / 2 < junction && high >= -34 && low < 2 && candidate <= maxApproachLength - 0.5) {
      setback = Math.max(setback, candidate);
    }
  }
  return setback;
}

// Some one-way station plazas have an OSM centreline without lane counts.
// Their mapped pedestrian crossing records the width of the paved entrance.
function spanPlazaEntrance(frame, edge, crossings, laneWidth) {
  if (!edge.oneway || edge.highway !== "service" || edge.roadWidth <= laneWidth * 2) return;
  for (const { stripes } of crossings) {
    if (!stripes?.length) continue;
    const [a, b] = stripes[0];
    const dx = b[0] - a[0], dz = b[2] - a[2];
    if (Math.abs(dx * frame.tx + dz * frame.tz) < 0.8 * Math.hypot(dx, dz) || Math.abs(a[1] - frame.y) > 2) continue;
    const corners = stripes.flat();
    const along = corners.map(([x, , z]) => (x - frame.x) * frame.tx + (z - frame.z) * frame.tz);
    if (Math.min(...along) < 0 || Math.max(...along) > 12) continue;
    const across = corners.map(([x, , z]) => -(x - frame.x) * frame.tz + (z - frame.z) * frame.tx);
    if (Math.min(...across) > 0 || Math.max(...across) < 0) continue;
    const low = Math.max(-edge.roadWidth / 2, Math.min(-frame.halfWidth, Math.min(...across) - laneWidth / 2));
    const high = Math.min(edge.roadWidth / 2, Math.max(frame.halfWidth, Math.max(...across) + laneWidth / 2));
    frame.x -= (low + high) / 2 * frame.tz;
    frame.z += (low + high) / 2 * frame.tx;
    frame.halfWidth = (high - low) / 2;
    return;
  }
}

// A skew crosswalk can intersect a corner of the bar even if its
// centre passes the initial longitudinal setback test.
export function barCrossesStripe(bar, stripe) {
  if (Math.abs(bar[0][1] - stripe[0][1]) > 2) return false;
  return [bar, stripe].every(rect => [0, 1].every(i => {
    const a = rect[i], b = rect[i + 1];
    const project = p => (p[0] - a[0]) * (b[2] - a[2]) - (p[2] - a[2]) * (b[0] - a[0]);
    const u = bar.map(project), v = stripe.map(project);
    return Math.min(...u) < Math.max(...v) && Math.min(...v) < Math.max(...u);
  }));
}

export function buildRoadStopLines(graph, crossings, laneWidth = 3.2, internal = dividedSignalLinks(graph)) {
  const nodesById = new Map(graph.nodes.map(node => [node.id, node]));
  const edges = new Map(graph.edges.map(edge => [edge.id, edge]));
  const isInteriorPlazaShortApproach = (lanes, node, end) => {
    const minLen = Math.min(...lanes.map(l => l.length));
    if (minLen < 5.5) return true;
    if (minLen >= 30 || !node.signal) return false;
    const edge = lanes[0];
    const fromNode = nodesById.get(edge.from);
    if (!fromNode) return false;
    if (minLen < 18 && edge.oneway && edge.highway === "residential" && (fromNode.incoming?.length ?? 0) >= 1 && (fromNode.outgoing?.length ?? 0) >= 1) return true;
    const nodeDist = Math.hypot(node.point[0] - fromNode.point[0], node.point[1] - fromNode.point[1]);
    if (nodeDist >= 30) return false;
    const hasUpstreamSameRoad = (fromNode.incoming ?? []).some(id => {
      const up = edges.get(id);
      if (!up || up.from === edge.to) return false;
      return up.wayId === edge.wayId || (edge.name && up.name === edge.name);
    });
    if (!hasUpstreamSameRoad) return false;
    // Check if a crosswalk sits near or upstream of the `from` node (plaza boundary)
    // meaning this short segment lies entirely inside the crosswalk-bounded intersection.
    return (crossings ?? []).some(({ stripes }) => {
      if (!stripes?.length) return false;
      const [sa, sb] = stripes[0];
      const dx = sb[0] - sa[0], dz = sb[2] - sa[2];
      if (Math.abs(dx * end.tx + dz * end.tz) < 0.7 * Math.hypot(dx, dz)) return false;
      return stripes.some(stripe => stripe.some(([px, py, pz]) => {
        if (Math.abs(py - end.y) > 2) return false;
        const dFrom = Math.hypot(px - fromNode.point[0], pz - fromNode.point[1]);
        const dNode = Math.hypot(px - node.point[0], pz - node.point[1]);
        return dFrom < 18 && dNode > 8;
      }));
    });
  };
  const result = [];
  for (const node of graph.nodes) {
    const roads = new Map();
    for (const id of node.incoming) {
      const edge = edges.get(id);
      if (!edge || internal.has(id) || edge.length < 2) continue;
      if (!node.signal && edge.junctionControl !== "stop") continue;
      if (node.signal && edge.highway === "service" && !(edge.oneway && edge.roadWidth > laneWidth * 2)) continue;
      const key = `${edge.wayId}:${edge.segmentIndex}:${edge.direction}`;
      if (!roads.has(key)) roads.set(key, []);
      roads.get(key).push(edge);
    }
    for (const lanes of roads.values()) {
      lanes.sort((a, b) => a.lane - b.lane);
      const edge = lanes[Math.floor(lanes.length / 2)], end = approachPose(edge.points, 0);
      if (!end) continue;
      if (node.signal && isInteriorPlazaShortApproach(lanes, node, end)) continue;
      const nodeDistance = (node.point[0] - end.x) * end.tx + (node.point[1] - end.z) * end.tz;
      const signSetback = node.signal ? 0 : edge.length - edge.junctionStopDistance;
      let crossSetback = 0;
      const conflicts = [];
      for (const id of [...node.incoming, ...node.outgoing]) {
        const other = edges.get(id);
        if (!other || other.wayId === edge.wayId || (other.name && other.name === edge.name) || other.points.length < 2) continue;
        const from = other.to === node.id ? other.points.at(-2) : other.points[0];
        const to = other.to === node.id ? other.points.at(-1) : other.points[1];
        const dx = to[0] - from[0], dz = to[2] - from[2], len = Math.hypot(dx, dz) || 1;
        const p = other.to === node.id ? other.points.at(-1) : other.points[0];
        if (node.signal && Math.abs(p[1] - end.y) <= 2 && Math.abs(dx * end.tx + dz * end.tz) < 0.7 * len) {
          const back = -((p[0] - end.x) * end.tx + (p[2] - end.z) * end.tz);
          if (back > -2 && back < 20) crossSetback = Math.max(crossSetback, back + laneWidth / 2 + 1.5);
        }
        if (Math.abs(dx * end.tx + dz * end.tz) > 0.985 * len) continue;
        // On a skewed junction, this lane's last segment can already pass
        // through the crossing street before the graph connector starts.
        if (laneDistance(end, other) < 6) conflicts.push(other);
      }
      const minEdgeLength = Math.min(...lanes.map(l => l.length));
      let setback = Math.max(1.2, signSetback, 9 - nodeDistance, crossSetback);
      const initial = stopFrame(lanes, 0, laneWidth);
      setback = Math.max(setback, pedestrianSetback(initial, node, crossings, minEdgeLength));
      const limit = Math.min(Math.max(40, setback), ...lanes.map(l => l.length - 0.2));
      setback = Math.min(setback, limit);
      const ordinarySetback = setback;
      while (setback < limit && conflicts.some(other => laneDistance(approachPose(edge.points, setback), other) < 3.55)) {
        setback = Math.min(limit, setback + 0.25);
      }
      const barAt = distance => {
        const frame = stopFrame(lanes, distance, laneWidth);
        spanPlazaEntrance(frame, edge, crossings, laneWidth);
        return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([side, along]) => [
          +(frame.x - side * frame.halfWidth * frame.tz + along * 0.225 * frame.tx).toFixed(3),
          +frame.y.toFixed(3),
          +(frame.z + side * frame.halfWidth * frame.tx + along * 0.225 * frame.tz).toFixed(3),
        ]);
      };
      let quad = barAt(setback);
      const nearby = crossings.flatMap(cw => cw.stripes ?? []).filter(stripe =>
        Math.abs(stripe[0][0] - quad[0][0]) < 25 && Math.abs(stripe[0][2] - quad[0][2]) < 25);
      while (setback < limit && nearby.some(stripe => barCrossesStripe(quad, stripe))) {
        setback = Math.min(limit, setback + 0.25);
        quad = barAt(setback);
      }
      result.push({ id: `stop-${lanes[0].id}`, kind: node.signal ? "graph" : "stop",
        ...(node.signal ? { signalNode: node.id } : { junctionNode: node.id }),
        ...(node.signal && setback > ordinarySetback + 1 ? { earlyEntry: true } : {}),
        approachEdges: lanes.map(l => l.id), quad });
    }
  }
  return result;
}
