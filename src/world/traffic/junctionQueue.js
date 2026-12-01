// A waiting right turn can fill the short median between the two halves of
// a divided junction. Keep its follower out of the first crossing until the
// turn clears, so the opposing right turn still has room to exit.
export function createJunctionQueue(runtime, signals, minGap) {
  const medians = new Map();
  for (const edge of runtime.edgeById.values()) {
    if (!runtime.nodeById.get(edge.from)?.signal || !runtime.nodeById.get(edge.to)?.signal ||
        !signals?.sameSignal?.(edge.from, edge.to)) continue;
    const exits = runtime.connectorsByEdge.get(edge.id) ?? [];
    const turns = new Set(exits.filter(c => c.right || c.turnDirection === "right").map(c => c.id));
    medians.set(edge.id, { length: runtime.paths.get(edge.id).length, turns, exits });
  }

  return function queueGap(agent, buckets) {
    const cursor = agent.cursor;
    let distance = -cursor.distance;
    for (const { item } of cursor.entries) {
      if (distance > 40) break;
      const medianId = item.connector?.to;
      const median = medians.get(medianId);
      if (median && median.length < agent.length + 2 * minGap) {
        const turnsOnEntry = item.connector.right || item.connector.turnDirection === "right";
        const turning = other => other !== agent && other.active &&
          (turnsOnEntry || other.cursor.entries.some(e => median.turns.has(e.item.id)));
        const ahead = buckets.get(item.id)?.some(other =>
          (item !== cursor.current || other.cursor.distance > cursor.distance) && turning(other));
        // A turn on the first half can also spill back. Its follower needs
        // a full vehicle length on the median beyond the first crossing.
        const exitBlocked = median.exits.some(exit => buckets.get(exit.id)?.some(other =>
          turning(other) && (median.turns.has(exit.id) ||
            median.length + other.cursor.distance - other.length / 2 < agent.length + minGap)));
        if (ahead || buckets.get(medianId)?.some(turning) || exitBlocked) {
          return Math.max(0, distance - agent.length / 2);
        }
      }
      distance += item.length;
    }
    return Infinity;
  };
}
