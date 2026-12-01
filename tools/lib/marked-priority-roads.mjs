import { roadMarkingGaps, routeBoundaryMarkings, routeBoundaryRows } from "../../src/route/roadMarkings.js";

function markingCoverage(network) {
  const gaps = roadMarkingGaps(network);
  const markings = new Map();
  for (const m of routeBoundaryMarkings(network)) {
    const key = m.kind === "center" ? "center" : `${m.direction}:${m.first.lane}:${m.second.lane}`;
    if (!markings.has(key)) markings.set(key, { direction: m.direction, runs: [], paint: [] });
    const { runs, paint } = markings.get(key);
    let previous = null, wasPaint = false;
    for (const { s, marked, paint: painted } of routeBoundaryRows(m, network.nodes, gaps)) {
      if (marked && previous != null) {
        addInterval(runs, previous, s);
        if (wasPaint && painted) addInterval(paint, previous, s);
      }
      previous = marked ? s : null;
      wasPaint = painted;
    }
  }
  return [...markings.values()];
}

function addInterval(intervals, from, to) {
  const last = intervals.at(-1);
  if (last && last.to >= from) last.to = Math.max(last.to, to);
  else intervals.push({ from, to });
}

// Graph dividers on side streets stop at their trimmed lane ends. The main
// road's centerline and lane boundaries are the markings drawn across nodes.
export function setMarkedPriorityRoads(network, alignedEdges, projectToRouteCenter) {
  const graph = network.trafficGraph;
  const edges = new Map(graph.edges.map(edge => [edge.id, edge]));
  const markings = markingCoverage(network);
  const lanes = network.trafficPaths.filter(lane => lane.role === "main");
  function arm(edge, incoming) {
    const end = incoming ? edge.points.at(-1) : edge.points[0];
    const next = incoming ? edge.points.at(-2) : edge.points[1];
    const dx = (end[0] - next[0]) * (incoming ? 1 : -1);
    const dz = (end[2] - next[2]) * (incoming ? 1 : -1);
    const length = Math.hypot(dx, dz);
    const tx = dx / length, tz = dz / length;
    const result = { edge, tx, tz, y: end[1] };
    if (!alignedEdges.has(edge.id) || !length) return result;
    const p = projectToRouteCenter(end[0], end[2]);
    const dot = tx * p.tx + tz * p.tz;
    if (Math.abs(dot) < 0.85 || Math.abs(p.y - end[1]) > 1.5) return result;
    const direction = Math.sign(dot);
    // A parallel service road, or the other deck of a bridge, gets no
    // priority from a stripe on the nearby route.
    const followsLane = lanes.some(lane => {
      if (lane.direction !== direction || (lane.active && (!lane.active[p.idx] || !lane.active[p.idx + 1]))) return false;
      const [ax, az] = lane.points[p.idx], [bx, bz] = lane.points[p.idx + 1];
      return Math.hypot(end[0] - ax - (bx - ax) * p.t, end[2] - az - (bz - az) * p.t) <= 2.2;
    });
    if (followsLane) Object.assign(result, { s: p.s, direction });
    return result;
  }
  for (const node of graph.nodes) {
    const incoming = node.incoming.map(id => edges.get(id)).filter(Boolean);
    if (!incoming.some(edge => alignedEdges.has(edge.id))) continue;
    const entries = incoming.map(edge => arm(edge, true));
    const exits = node.outgoing.map(id => edges.get(id)).filter(Boolean).map(edge => arm(edge, false));
    const centerS = projectToRouteCenter(...node.point).s;
    for (const entry of entries) {
      if (!entry.direction || entry.edge.priorityRoad || entry.edge.junctionControl) continue;
      const crossing = [...entries, ...exits].filter(other =>
        Math.abs(entry.tx * other.tx + entry.tz * other.tz) < 0.85 && Math.abs(other.y - entry.y) < 1.5);
      if (!crossing.length) continue;
      const halfWidth = Math.max(2, ...crossing.map(other =>
        (other.edge.roadWidth ?? 4) / (2 * Math.abs(entry.tx * other.tz - entry.tz * other.tx))));
      for (const exit of exits) {
        if (exit.direction !== entry.direction || (exit.s - entry.s) * entry.direction < -0.5) continue;
        if (entry.tx * exit.tx + entry.tz * exit.tz < 0.85) continue;
        const from = Math.min(entry.s, exit.s, centerS - halfWidth);
        const to = Math.max(entry.s, exit.s, centerS + halfWidth);
        const crosses = markings.some(marking =>
          (!marking.direction || marking.direction === entry.direction) &&
          marking.runs.some(run => run.from <= from && run.to >= to) &&
          marking.paint.some(stroke => stroke.from < to && stroke.to > from));
        if (crosses) { entry.edge.priorityRoad = true; break; }
      }
    }
  }
}
