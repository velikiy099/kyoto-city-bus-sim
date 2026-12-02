// Link OSM control nodes to the entering lane only. A stop on the opposite
// carriageway or just downstream of this junction belongs to another movement.
export function setApproachControls(graph, source) {
  const ways = new Map((source.roads ?? []).map(way => [way.id, way]));
  const signs = new Map((source.junctionControls ?? []).map(sign => [sign.id, sign]));
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const waysAtNode = new Map();
  for (const edge of graph.edges) {
    for (const id of [edge.from, edge.to]) {
      if (!waysAtNode.has(id)) waysAtNode.set(id, new Set());
      waysAtNode.get(id).add(edge.wayId);
    }
  }
  for (const edge of graph.edges) {
    const way = ways.get(edge.wayId);
    if (!way) continue;
    const direction = edge.direction === 1 ? "forward" : "backward";
    const priority = way.tags?.[`priority_road:${direction}`] ?? way.tags?.priority_road;
    if (["designated", "yes_unposted", "yes"].includes(priority)) edge.priorityRoad = true;
    if (!signs.size || !way.nodeIds?.length) continue;

    const start = way.nodeIds.indexOf(edge.sourceFromNode);
    const end = way.nodeIds.indexOf(edge.sourceToNode);
    if (start < 0 || end < 0 || (end - start) * edge.direction <= 0) continue;
    const destination = nodes.get(edge.to).point;
    const origin = nodes.get(edge.from).point;
    for (let i = end; i !== start; i -= edge.direction) {
      const sign = signs.get(way.nodeIds[i]);
      if (!sign) continue;
      const control = sign.tags.highway;
      const facing = sign.tags[`${control}:direction`] ?? sign.tags.direction;
      if (facing && facing !== direction && facing !== "both") continue;
      const [x, z] = sign.point;
      if (!facing && !edge.oneway && sign.tags.stop !== "all") {
        // An unlabelled approach sign faces the nearby junction. At a shared
        // node only stop=all unambiguously controls every incoming road.
        const atJunction = i === end && waysAtNode.get(edge.to).size > 1;
        const fromStart = Math.hypot(x - origin[0], z - origin[1]);
        if (atJunction || Math.hypot(x - destination[0], z - destination[1]) >= fromStart) continue;
      }
      // The graph trims approaches before their junction connector. Project
      // the physical sign onto the lane; a junction-node sign uses its end.
      const hit = projectSign(edge.points, x, z);
      if (i !== end && hit.distance > 5 + (edge.roadWidth ?? 8) / 2) continue;
      edge.junctionControl = control;
      edge.junctionSignPoint = sign.point;
      edge.junctionStopDistance = i === end ? edge.length : hit.arc;
      break;
    }
  }
}

function projectSign(points, x, z) {
  let arc = 0, closest = Infinity, stopDistance = 0;
  for (let i = 1; i < points.length; i++) {
    const [ax, , az] = points[i - 1], [bx, , bz] = points[i];
    const dx = bx - ax, dz = bz - az;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)));
    const distance = Math.hypot(x - ax - t * dx, z - az - t * dz);
    const length = Math.hypot(dx, dz);
    if (distance < closest) {
      closest = distance;
      stopDistance = arc + t * length;
    }
    arc += length;
  }
  return { arc: +stopDistance.toFixed(3), distance: closest };
}

// Map World signs and through-markings onto the trimmed navigation lanes.
// A clipped road ending before the physical junction does not inherit its sign.
export function bindApproachControls(physical, navigation) {
  const edges = new Map(physical.edges.map(edge => [edge.id, edge]));
  for (const edge of navigation.edges) {
    const arm = edges.get(edge.id);
    if (!arm || edge.to !== arm.to) continue;
    if (arm.priorityRoad) edge.priorityRoad = true;
    if (!arm.junctionControl) continue;
    edge.junctionControl = arm.junctionControl;
    const [x, z] = arm.junctionSignPoint;
    edge.junctionStopDistance = arm.junctionStopDistance === arm.length ? edge.length : projectSign(edge.points, x, z).arc;
  }
}
