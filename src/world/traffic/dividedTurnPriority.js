// A divided road has two graph nodes at one signal. Classify vehicles by the
// approach they actually entered from and follow them through the far exit.
// A short median by itself is not their final heading or destination.
export function createDividedTurnPriority(runtime, signals, turnConflict, route, path) {
  const junctions = new Map(), medianIds = new Set(), plans = new WeakMap();
  for (const edge of runtime.edgeById.values()) {
    if (edge.from === edge.to || runtime.paths.get(edge.id)?.length > 20 ||
        !signals?.sameSignal?.(edge.from, edge.to)) continue;
    const junction = junctions.get(edge.from) ?? new Set([edge.from]);
    const far = junctions.get(edge.to) ?? new Set([edge.to]);
    for (const node of far) junction.add(node);
    for (const node of junction) junctions.set(node, junction);
    medianIds.add(edge.id);
  }
  const isRight = move => move.right || move.turnDirection === "right";
  function planFor(parts) {
    const first = parts[0].connector, last = parts.at(-1).connector;
    let turnStart = 0;
    for (const piece of parts) {
      if (piece.connector && isRight(piece.connector)) break;
      turnStart += piece.length;
      if (piece === parts.at(-1)) turnStart = Infinity;
    }
    return { first, parts, turnStart,
      exit: last.to, junction: junctions.get(first.node), heading: runtime.edgeEndHeading.get(first.from) };
  }
  const busPlans = [];
  for (const [i, start] of route.entries()) {
    const m = start.movement.connector;
    if (!junctions.has(m.node) || medianIds.has(m.from)) continue;
    const parts = [runtime.paths.get(m.id)];
    let end = start;
    let j = i;
    while (medianIds.has(end.movement.connector.to)) {
      const midpoint = end.movement.connector.to;
      const next = route[j + 1];
      if (!next || next.movement.edge.id !== midpoint || next.entry > end.exit + 30) break;
      parts.push(runtime.paths.get(midpoint), runtime.paths.get(next.movement.id));
      end = next;
      j++;
    }
    if (medianIds.has(end.movement.connector.to)) continue;
    busPlans.push({ ...planFor(parts), startS: start.entry, endS: end.exit });
  }

  function npcPlan(car) {
    const cursor = car.cursor, current = cursor.current;
    let p = plans.get(cursor);
    if (p) {
      let done = 0;
      if (current.edge?.id === p.first.from) return { p, d: -cursor.remainingOnCurrent() };
      for (const item of p.parts) {
        if (current.id === item.id) return { p, d: done + cursor.distance };
        done += item.length;
      }
      if (current.id === p.exit && cursor.distance < car.length) return { p, d: done + cursor.distance };
      plans.delete(cursor);
    }
    const incoming = current.edge, move = current.connector ?? cursor.entries[1]?.item.connector;
    if (!move || !junctions.has(move.node) || medianIds.has(move.from) ||
        (incoming && cursor.remainingOnCurrent() > 50)) return null;
    const i = incoming ? 1 : 0;
    const parts = [cursor.entries[i].item];
    if (medianIds.has(move.to)) {
      // A crossing can have successive medians under one signal. Stop at the
      // first external exit, and leave a looping/incomplete route to the
      // ordinary node-local rules.
      const visited = new Set();
      let next = move;
      while (medianIds.has(next.to)) {
        if (visited.has(next.to)) return null;
        visited.add(next.to);
        const j = i + 2 * visited.size;
        if (!cursor.entries[j]) cursor.ensureHorizon(cursor.remainingDistance() + runtime.paths.get(next.to).length + 1);
        next = cursor.entries[j]?.item.connector;
        if (!next) return null;
      }
      parts.splice(0, 1, ...cursor.entries.slice(i, i + 2 * visited.size + 1).map(e => e.item));
    }
    p = planFor(parts);
    plans.set(cursor, p);
    return { p, d: incoming ? -cursor.remainingOnCurrent() : cursor.distance };
  }

  return function update(agents, bus, busId, time, limits, frontOffset, busPoseAt) {
    const groups = new Map();
    function add(p, d, car, speed) {
      if (!groups.has(p.junction)) groups.set(p.junction, []);
      groups.get(p.junction).push({ p, d, car, speed });
    }
    for (const car of agents) {
      if (!car.active || !car.cursor?.current || car.dwellingAtStop) continue;
      const entry = npcPlan(car);
      if (entry) add(entry.p, entry.d, car, car.v);
    }
    const busCenterS = bus.s + frontOffset - busId.length / 2;
    const point = busPlans.length && path.getPoint(bus.s);
    const busOnRoute = point && Math.hypot(point[0] - bus.x, point[1] - bus.z) < 9;
    for (const p of busOnRoute ? busPlans : []) {
      if (busCenterS < p.startS - 50 || busCenterS > p.endS + busId.length) continue;
      add(p, busCenterS - p.startS, busId, bus.speed);
    }
    for (const group of groups.values()) {
      for (const a of group) {
        // A queue may bring the front bumper just past its painted bar
        // while the car is still stopped outside the first crossing. Keep
        // this car on red; a car already travelling through can clear it.
        const red = signals.shouldNpcStop?.(a.p.first.node, a.p.heading, time);
        const approach = runtime.paths.get(a.p.first.from);
        const front = a.d + a.car.length / 2;
        const pastBar = red && front < 0 && approach.signalStops?.some(stop =>
          stop.node === a.p.first.node && front >= stop.distance - approach.length);
        a.p.queuedPastLine = Boolean(pastBar && (a.speed < 0.3 || a.p.queuedPastLine));
        if (a.p.queuedPastLine) {
          limits.set(a.car, { stopDistance: 0, speed: 0 });
          continue;
        }
        // Hold traffic approaching a divided junction before its first node when a
        // crossing vehicle already inside the far side blocks the curved path.
        if (front < 0) {
          for (const b of group) {
            if (a === b || (a.p.parts.length === 1 && b.p.parts.length === 1)) continue;
            if (Math.abs(Math.cos(a.p.heading - b.p.heading)) >= 0.7) continue;
            const theirFront = b.d + b.car.length / 2;
            if (theirFront <= 0.1 || b.p.queuedPastLine) continue;
            const bStop = b.p.parts[0].signalStops?.find(stop => stop.node === b.p.first.node && stop.distance > 0);
            if (bStop && theirFront <= bStop.distance + 0.1 &&
                signals.shouldNpcStop?.(b.p.first.node, b.p.heading, time)) continue;
            const shared = turnConflict(a.p.first, a.car, b.p.first, b.car, a.p.parts, b.p.parts);
            if (!shared) continue;
            const theirs = turnConflict(b.p.first, b.car, a.p.first, a.car, b.p.parts, a.p.parts);
            if (!theirs || b.d > theirs.last + 0.65 || a.d >= shared.first) continue;
            const distance = Math.max(0, Math.min(-front - 3.2, shared.first - a.d - 0.75));
            const old = limits.get(a.car);
            if (old) old.stopDistance = Math.min(old.stopDistance, distance);
            else limits.set(a.car, { stopDistance: distance, speed: Infinity });
          }
        }
        if (!Number.isFinite(a.p.turnStart)) continue;
        for (const b of group) {
          if (a === b || (a.p.parts.length === 1 && b.p.parts.length === 1) ||
              Math.cos(a.p.heading - b.p.heading) >= -0.7) continue;
          const theirFront = b.d + b.car.length / 2;
          if (theirFront < 0 && (signals.shouldNpcStop?.(b.p.first.node, b.p.heading, time) ||
              -theirFront / Math.max(1, b.speed) > Math.max(4, -a.d / Math.max(2, a.speed) + 3))) continue;
          if (Number.isFinite(b.p.turnStart) && (a.d > b.d + 0.05 ||
              (Math.abs(a.d - b.d) <= 0.05 && (a.car.id ?? a.p.first.id) < (b.car.id ?? b.p.first.id)))) continue;
          const shared = turnConflict(a.p.first, a.car, b.p.first, b.car, a.p.parts, b.p.parts);
          if (!shared) continue;
          const theirs = turnConflict(b.p.first, b.car, a.p.first, a.car, b.p.parts, a.p.parts);
          if (b.d > theirs.last + 0.65 || a.d > shared.last) continue;
          const clearance = shared.first - a.d - 0.75;
          if (a.d >= shared.first) continue;
          const beforeTurn = a.p.turnStart - a.d - a.car.length / 2;
          let distance = Math.max(0, Math.min(clearance, beforeTurn < -0.1 ? Infinity : beforeTurn - 0.75));
          if (runtime.crosswalkWait) distance = runtime.crosswalkWait(a.car, distance, a.car === busId ? busPoseAt : undefined);
          const old = limits.get(a.car);
          if (old) old.stopDistance = Math.min(old.stopDistance, distance);
          else limits.set(a.car, { stopDistance: distance, speed: Infinity });
        }
      }
    }
  };
}
