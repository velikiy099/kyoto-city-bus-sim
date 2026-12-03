// Opposing right turns pass near side to near side. The generated Béziers
// follow their lane tangents so far into the intersection that their bodies
// can meet at the centre even when their final lanes are well separated.
export function fitRightTurnPaths({ paths, connectorsByEdge, edgeStartHeading, edgeEndHeading, nodeById, makePath, bezier }) {
  const turnAngle = move => {
    const change = edgeStartHeading.get(move.to) - edgeEndHeading.get(move.from);
    return Math.atan2(Math.sin(change), Math.cos(change));
  };
  const right = move => move.turnDirection ? move.turnDirection === "right" :
    move.right ?? (move.turn !== false && turnAngle(move) < -Math.PI / 5 && turnAngle(move) > -Math.PI * 0.8);
  const straight = move => move.turnDirection ? move.turnDirection === "straight" :
    (move.turn === false || (!right(move) && Math.abs(turnAngle(move)) <= Math.PI / 5));
  const rightAt = new Map();
  for (const moves of connectorsByEdge.values()) {
    for (const move of moves) {
      if (!right(move) || move.points?.length !== 4) continue;
      if (!rightAt.has(move.node)) rightAt.set(move.node, []);
      rightAt.get(move.node).push(move);
    }
  }
  const opposite = (a, b) => Math.cos(edgeEndHeading.get(a.from) - edgeEndHeading.get(b.from)) < -0.85 &&
    Math.cos(edgeStartHeading.get(a.to) - edgeStartHeading.get(b.to)) < -0.85;
  const controls = (a, b, hIn, hOut, inLength, outLength) => {
    const dy = (b[1] - a[1]) / 3;
    return [a, [a[0] + inLength * Math.sin(hIn), a[1] + dy, a[2] + inLength * Math.cos(hIn)],
      [b[0] - outLength * Math.sin(hOut), b[1] - dy, b[2] - outLength * Math.cos(hOut)], b];
  };
  const distance = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2]);
  for (const moves of rightAt.values()) {
    for (const move of moves) {
      const [a, first, last, b] = move.points;
      const hIn = edgeEndHeading.get(move.from), hOut = edgeStartHeading.get(move.to);
      if (moves.some(other => other !== move && opposite(move, other))) {
        // Shorter tangent handles start the turn before the meeting point.
        const maxHandle = distance(a, b) * 0.28;
        const curve = controls(a, b, hIn, hOut, Math.min(maxHandle, distance(a, first) / 2),
          Math.min(maxHandle, distance(last, b) / 2));
        paths.set(move.id, makePath(move.id, bezier(curve), { connector: move }));
      }
    }
  }

  // A divided road has two one-way carriageways joined by a short median
  // road. Either the first or the second node can contain the right turn.
  const movements = new Map();
  for (const median of paths.values()) {
    const edge = median.edge;
    if (!edge || edge.oneway || median.length > 20) continue;
    const entries = (nodeById.get(edge.from)?.incoming ?? []).flatMap(id =>
      (connectorsByEdge.get(id) ?? []).filter(move => move.to === edge.id));
    for (const entry of entries) {
      for (const exit of connectorsByEdge.get(edge.id) ?? []) {
        const from = paths.get(entry.from)?.edge, to = paths.get(exit.to)?.edge;
        if (!from || !to || from.from === edge.to || to.to === edge.from) continue;
        if (!(right(entry) && straight(exit) && from.oneway) && !(right(exit) && straight(entry) && to.oneway)) continue;
        const travel = { from: entry.from, to: exit.to, entry, median, exit };
        if (!movements.has(edge.from)) movements.set(edge.from, []);
        movements.get(edge.from).push(travel);
      }
    }
  }
  const divided = new Map();
  for (const [node, moves] of movements) {
    for (const move of moves) {
      const { entry, median, exit } = move;
      if (!movements.get(median.edge.to)?.some(other => other.median.edge.to === node && opposite(move, other))) continue;
      const originals = [paths.get(entry.id), median, paths.get(exit.id)];
      const a = originals[0].points[0], b = originals[2].points.at(-1);
      const hIn = edgeEndHeading.get(move.from), hOut = edgeStartHeading.get(move.to);
      const dx = b[0] - a[0], dz = b[2] - a[2], chord = Math.hypot(dx, dz);
      // The outer ends span both carriageways. Use a short tangent here so
      // even turns into an outer exit lane stay on the near side of centre.
      const handle = h => Math.min(chord * 0.14, 0.20 * (dx * Math.sin(h) + dz * Math.cos(h)));
      if (handle(hIn) < 0.5 || handle(hOut) < 0.5) continue;
      const points = bezier(controls(a, b, hIn, hOut, handle(hIn), handle(hOut)), 48);
      // Keep both original transitions and their right of way. Only this
      // sequence uses the curved median; through traffic keeps its own lane.
      const total = originals.reduce((sum, item) => sum + item.length, 0);
      const first = Math.max(1, Math.min(46, Math.round(48 * originals[0].length / total)));
      const last = Math.max(first + 1, Math.min(47, Math.round(48 * (1 - originals[2].length / total))));
      const pieces = [points.slice(0, first + 1), points.slice(first, last + 1), points.slice(last)];
      if (!divided.has(entry.id)) divided.set(entry.id, new Map());
      divided.get(entry.id).set(exit.id, originals.map((item, i) =>
        ({ ...item, ...makePath(item.id, pieces[i]) })));
    }
  }
  return divided;
}
