// Keep space for the full vehicle between the two halves of a divided junction.
export function createJunctionQueue(runtime, signals, minGap, pathsConflict) {
  const medians = new Map(), competingMoves = new Map(), enteredByRightTurn = new WeakMap();
  const rightTurn = move => move.right || move.turnDirection === "right";
  for (const edge of runtime.edgeById.values()) {
    if (!runtime.nodeById.get(edge.from)?.signal || !runtime.nodeById.get(edge.to)?.signal ||
        !signals?.sameSignal?.(edge.from, edge.to)) continue;
    const exits = runtime.connectorsByEdge.get(edge.id) ?? [];
    medians.set(edge.id, { length: runtime.paths.get(edge.id).length, exits,
      rightExits: new Set(exits.filter(rightTurn).map(c => c.id)) });
  }
  for (const [id, median] of medians) {
    const edge = runtime.edgeById.get(id), far = runtime.nodeById.get(edge.to);
    median.oncoming = (far.outgoing ?? []).filter(id => runtime.edgeById.get(id)?.to === edge.from);
    median.oncomingEntries = (far.incoming ?? []).flatMap(id => (runtime.connectorsByEdge.get(id) ?? [])
      .filter(c => median.oncoming.includes(c.to)));
  }

  function arrivesFirst(other, agent, ourDistance, range) {
    const theirDistance = other.cursor.remainingOnCurrent() - other.length / 2;
    return theirDistance < range && (theirDistance < ourDistance - 0.05 ||
      (Math.abs(theirDistance - ourDistance) <= 0.05 && other.id < agent.id));
  }

  // Vehicles move through these buckets sequentially after the frame's
  // index is built. A car can already have left its path or despawned.
  function occupied(buckets, id, matches) {
    return buckets.get(id)?.some(other => other.active && other.cursor?.current?.id === id &&
      (!matches || matches(other)));
  }

  // Two right turns can leave both vehicles facing diagonally across a short
  // median. A straight-through driver also needs to clear a right turn from
  // the other end until its rear has reached the far side.
  function oncomingFirst(median, agent, distance, turning, buckets, time) {
    const conflicts = other => turning || enteredByRightTurn.get(other.cursor) !== false;
    for (const id of median.oncoming) {
      if (occupied(buckets, id, conflicts)) return true;
      const exits = runtime.connectorsByEdge.get(id) ?? [];
      if (exits.some(c => occupied(buckets, c.id, other =>
        conflicts(other) && other.cursor.distance < other.length / 2 + minGap))) return true;
    }
    for (const move of median.oncomingEntries) {
      if (!turning && !rightTurn(move)) continue;
      if (occupied(buckets, move.id)) return true;
      if (signals.shouldNpcStop?.(move.node, runtime.edgeEndHeading.get(move.from), time)) continue;
      if (occupied(buckets, move.from, other => other.cursor.entries[1]?.item.id === move.id &&
          arrivesFirst(other, agent, distance, Math.max(8, other.v * 2)))) return true;
    }
    return false;
  }

  function sharesSpace(a, b) {
    return a.id !== b.id && (a.from === b.from || a.to === b.to || pathsConflict?.(a, b));
  }

  function competing(move) {
    if (competingMoves.has(move.id)) return competingMoves.get(move.id);
    const sameDirection = [], fromMedian = [];
    const node = runtime.nodeById.get(move.node);
    if (node?.signal && runtime.edgeEndHeading) {
      const heading = runtime.edgeEndHeading.get(move.from);
      for (const id of node.incoming ?? []) {
        const median = medians.get(id);
        const parallel = Math.cos(runtime.edgeEndHeading.get(id) - heading) > 0.86;
        if (!parallel && (!median || medians.has(move.from))) continue;
        for (const other of runtime.connectorsByEdge.get(id) ?? []) {
          if (!sharesSpace(move, other)) continue;
          if (parallel) sameDirection.push(other);
          if (median && !medians.has(move.from)) fromMedian.push({ median, other });
        }
      }
    }
    const matches = { sameDirection, fromMedian };
    competingMoves.set(move.id, matches);
    return matches;
  }

  function crossingOccupied(move, agent, distance, buckets) {
    const { sameDirection, fromMedian } = competing(move);
    // Two lanes with green can still merge or cross. The car that has
    // entered, or the one nearer the entry, uses their shared space first.
    for (const otherMove of sameDirection) {
      if (occupied(buckets, otherMove.id)) return true;
      if (otherMove.from === move.from) continue;
      if (occupied(buckets, otherMove.from, other => other.cursor.entries[1]?.item.id === otherMove.id &&
          arrivesFirst(other, agent, distance, Math.max(12, other.v * 2.5)))) return true;
    }
    // At the start of green, let traffic already on the median clear its
    // crossing before a newly admitted approach reaches the far junction.
    for (const { median, other } of fromMedian) {
      if (median.length >= agent.length + 2 * minGap) continue;
      if (occupied(buckets, other.id) ||
          occupied(buckets, other.from, car => car.cursor.entries[1]?.item.id === other.id)) return true;
    }
    return false;
  }

  return function queueGap(agent, buckets, time = 0) {
    const cursor = agent.cursor, currentTurn = cursor.current?.connector;
    if (medians.has(currentTurn?.to)) enteredByRightTurn.set(cursor, Boolean(rightTurn(currentTurn)));
    let distance = -cursor.distance;
    for (const { item } of cursor.entries) {
      if (distance > 40) break;
      const move = item.connector, median = medians.get(move?.to);
      const nose = distance - agent.length / 2;
      if (move && distance > 0 && crossingOccupied(move, agent, nose, buckets)) return Math.max(0, nose - minGap);
      if (median && median.length < agent.length + 2 * minGap) {
        const turnsOnEntry = rightTurn(move);
        if (distance > 0 && oncomingFirst(median, agent, nose, turnsOnEntry, buckets, time)) {
          return Math.max(0, nose - minGap);
        }
        const turning = other => other !== agent &&
          (turnsOnEntry || other.cursor.entries.some(e => median.rightExits.has(e.item.id)));
        const ahead = occupied(buckets, item.id, other =>
          (item !== cursor.current || other.cursor.distance > cursor.distance) && turning(other));
        const exitBlocked = median.exits.some(exit => occupied(buckets, exit.id, other =>
          turning(other) && (median.rightExits.has(exit.id) ||
            median.length + other.cursor.distance - other.length / 2 < agent.length + minGap)));
        if (ahead || occupied(buckets, move.to, turning) || exitBlocked) return Math.max(0, nose);
      }
      distance += item.length;
    }
    return Infinity;
  };
}
