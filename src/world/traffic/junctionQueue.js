import { createTurnConflict } from "./turnConflict.js";

// Keep space for the full vehicle between the two halves of a divided junction.
export function createJunctionQueue(runtime, signals, minGap, pathsConflict, turnConflict = createTurnConflict(runtime)) {
  const medians = new Map(), competingMoves = new Map(), entryByCursor = new WeakMap();
  const rightTurn = move => move.right || move.turnDirection === "right";
  for (const edge of runtime.edgeById.values()) {
    const near = runtime.nodeById.get(edge.from), far = runtime.nodeById.get(edge.to);
    // Two offset T junctions can share less than a car length of road.
    // Side streets must not start opposing right turns into it together.
    const staggered = near && far && !near.signal && !far.signal && edge.laneCount === 1 &&
      edge.length < minGap && near.incoming?.length >= 2 && far.incoming?.length >= 2 &&
      far.outgoing?.some(id => runtime.edgeById.get(id)?.to === near.id);
    if (!staggered && (!near?.signal || !far?.signal || !signals?.sameSignal?.(edge.from, edge.to))) continue;
    const exits = runtime.connectorsByEdge.get(edge.id) ?? [];
    medians.set(edge.id, { staggered, length: runtime.paths.get(edge.id).length, exits,
      rightExits: new Set(exits.filter(rightTurn).map(c => c.id)) });
  }
  // Competing parallel green lanes occur where a divided multi-lane road
  // crosses a side road with only a single lane each way through its median.
  const hasParallelApproach = node => node.incoming?.some(id => {
    const e = runtime.edgeById.get(id);
    return e?.oneway && e.laneCount > 1;
  });
  const sharedTurnNodes = new Set();
  for (const [id, median] of medians) {
    const edge = runtime.edgeById.get(id);
    const far = runtime.nodeById.get(edge.to);
    const oncoming = (far.outgoing ?? []).filter(id => medians.has(id) && runtime.edgeById.get(id).to === edge.from);
    if (!oncoming.length) continue;
    if (edge.laneCount === 1 && median.length < 2 * minGap &&
        hasParallelApproach(runtime.nodeById.get(edge.from)) && hasParallelApproach(far)) {
      sharedTurnNodes.add(edge.from);
      sharedTurnNodes.add(edge.to);
    }
    median.oncoming = oncoming;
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
  function oncomingFirst(median, agent, distance, move, buckets, time) {
    // A fitted right turn at the far exit already bends across the
    // opposing through lane on the nominally straight entry.
    const fitted = (car, entry) => sharedTurnNodes.has(entry.node) && car.cursor.entries.some(({ item }) =>
      runtime.dividedTurns?.get(entry.id)?.has(item.id));
    const turnsAtExit = fitted(agent, move);
    const conflicts = (other, entry) => entry &&
      (turnsAtExit || fitted(other, entry) || rightTurn(move) || rightTurn(entry)) &&
      ((median.staggered && rightTurn(move) && rightTurn(entry)) || turnConflict(move, agent, entry, other));
    function occupiedMedian(other, id) {
      const cursor = other.cursor, remembered = entryByCursor.get(cursor);
      if (remembered?.to === id) return conflicts(other, remembered);
      // With a fresh cursor already in the median, use the planned approach
      // when known. Otherwise protect the observed occupied lane until the
      // tail clears; only a possible conflicting entry can hold the driver.
      const i = cursor.currentPlannedIndex;
      const previous = cursor.plannedSequence?.[i] === id ? cursor.plannedSequence[i - 1] : null;
      return median.oncomingEntries.some(entry => entry.to === id &&
        (!previous || entry.id === previous || entry.from === previous) && conflicts(other, entry));
    }
    for (const id of median.oncoming) {
      if (occupied(buckets, id, other => occupiedMedian(other, id))) return true;
      const exits = runtime.connectorsByEdge.get(id) ?? [];
      if (exits.some(c => occupied(buckets, c.id, other =>
        other.cursor.distance < other.length / 2 + minGap && occupiedMedian(other, id)))) return true;
    }
    for (const entry of median.oncomingEntries) {
      if (occupied(buckets, entry.id, other => conflicts(other, entry))) return true;
      if (!turnsAtExit && !rightTurn(move) && !rightTurn(entry)) continue;
      if (signals.shouldNpcStop?.(entry.node, runtime.edgeEndHeading.get(entry.from), time)) continue;
      if (occupied(buckets, entry.from, other => other.cursor.entries[1]?.item.id === entry.id &&
          arrivesFirst(other, agent, distance, Math.max(8, other.v * 2)) && conflicts(other, entry))) return true;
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
      const dividedCrossing = sharedTurnNodes.has(move.node);
      const approach = runtime.edgeById.get(move.from);
      const heading = runtime.edgeEndHeading.get(move.from);
      for (const id of node.incoming ?? []) {
        // Green releases adjacent lanes together, including where their
        // turns feed a single exit lane on an ordinary junction.
        const otherEdge = runtime.edgeById.get(id);
        if (!dividedCrossing && (id === move.from || approach?.wayId == null ||
            otherEdge?.wayId !== approach.wayId || otherEdge.from !== approach.from)) continue;
        const median = medians.get(id);
        const alignment = Math.cos(runtime.edgeEndHeading.get(id) - heading);
        const parallel = alignment > 0.86;
        if (!parallel && (!median || medians.has(move.from))) continue;
        for (const other of runtime.connectorsByEdge.get(id) ?? []) {
          if (!dividedCrossing) {
            if (parallel && other.to === move.to) sameDirection.push(other);
            continue;
          }
          if (!sharesSpace(move, other)) continue;
          if (parallel) sameDirection.push(other);
          // An opposing right turn can be waiting on the median for this
          // straight or left movement. It has no claim to the exit lane yet.
          const yieldingRight = alignment < -0.7 && rightTurn(other) && !rightTurn(move);
          if (median && !medians.has(move.from) && !yieldingRight) fromMedian.push({ median, other });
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

  function queueGap(agent, buckets, time = 0) {
    const cursor = agent.cursor, currentTurn = cursor.current?.connector;
    if (medians.get(currentTurn?.to)?.oncoming) entryByCursor.set(cursor, currentTurn);
    let distance = -cursor.distance;
    for (const { item } of cursor.entries) {
      if (distance > 40) break;
      const move = item.connector, median = medians.get(move?.to);
      const nose = distance - agent.length / 2;
      if (move && distance > 0 && crossingOccupied(move, agent, nose, buckets)) return Math.max(0, nose - minGap);
      if (median && median.length < agent.length + 2 * minGap) {
        const turnsOnEntry = rightTurn(move);
        if (median.oncoming && distance > 0 && oncomingFirst(median, agent, nose, move, buckets, time)) {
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
  }

  function requiresBodyClearance(cursor) {
    const { connector, edge } = cursor.current;
    if (connector) return sharedTurnNodes.has(connector.node);
    return edge && ((sharedTurnNodes.has(edge.to) && cursor.remainingOnCurrent() < 28) ||
      (sharedTurnNodes.has(edge.from) && cursor.distance < 12));
  }

  return { queueGap, requiresBodyClearance };
}
