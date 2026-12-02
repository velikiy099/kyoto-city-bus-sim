// The timetable's turn distance can precede the physical junction on the
// compiled lane. End longitudinal stripes at the entrance and resume them
// along the exit street, so they never follow the bus around its turn.
function turnMarkingGap(turn, network) {
  const before = turn.s - (turn.sIn ?? turn.s), after = (turn.sOut ?? turn.s) - turn.s;
  const nearby = (network.nodes ?? []).filter(n => Math.abs(n.s - turn.s) <= 60);
  let midway = turn.s, closest = Infinity;
  for (const n of nearby) {
    const d = Math.hypot(n.x - turn.x, n.z - turn.z);
    if (d < closest) { closest = d; midway = n.s; }
  }
  let from = midway - before - 3.5, to = midway + after + 3.5;
  const signal = (network.signals ?? []).filter(sig => Math.abs(sig.s - midway) < Math.max(16, turn.d ?? 0) + 4)
    .sort((a, b) => Math.abs(a.s - midway) - Math.abs(b.s - midway))[0];
  if (signal?.stopLineS <= midway && midway - signal.stopLineS < 50) from = Math.min(from, signal.stopLineS);
  // A skew or divided junction can extend beyond the nominal turn span.
  const exit = nearby.find(n => n.s >= to && n.s <= to + 15 && Math.cos(n.heading - turn.headingOut) > 0.99);
  if (exit) to = exit.s;
  return { from, to };
}

export function roadMarkingGaps(network, routeData = network) {
  return [
    ...(routeData.intersections ?? network.intersections ?? []).map((item) => ({
      from: item.s - Math.max(5.5, (Number(item.width) || 8) / 2 + 2.5),
      to: item.s + Math.max(5.5, (Number(item.width) || 8) / 2 + 2.5),
    })),
    ...(routeData.turnIntersections ?? network.turnIntersections ?? []).map(turn => turnMarkingGap(turn, network)),
    ...((network.overlays?.roads?.crosswalks ?? [])
      .filter((cw) => (cw.routeDistance ?? Infinity) < 10)
      .map((cw) => ({
        from: cw.routeS - 3.4,
        to: cw.routeS + 3.4,
      }))),
  ];
}

// The World owns the paint through every physical junction. End the
// route's longitudinal lines on both sides, including on each later visit.
export function junctionMarkingGaps(network, elevationAt) {
  const junctions = new Map((network.overlays?.roads?.junctionMarkings ?? []).map(j => [j.node, j]));
  const gaps = [];
  for (const { node, s } of network.junctionMarkingVisits ?? []) {
    const junction = junctions.get(node);
    if (!junction || Math.abs(elevationAt(s) - junction.point[1]) >= 2) continue;
    gaps.push({ from: s - junction.radius, to: s + junction.radius });
  }
  return gaps;
}

// Suppress the route's painted yellow centerline where the World provides a
// physical center-zebra channelization island between opposing lanes.
export function centerMarkingGaps(network, elevationAt) {
  const islands = (network.overlays?.roads?.channelizingIslands ?? [])
    .filter((island) => island?.kind === "center-zebra" && island.polygon?.length >= 3);
  const surface = network.surfacePath ?? network.path ?? [];
  const sValues = network.surfaceS ?? (network.nodes ?? []).map((n) => n.s);
  if (!islands.length || surface.length < 2 || sValues.length !== surface.length) return [];

  const nearestS = (x, z) => {
    let bestD2 = Infinity;
    let bestS = 0;
    for (let i = 0; i < surface.length - 1; i++) {
      const a = surface[i];
      const b = surface[i + 1];
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const len2 = dx * dx + dz * dz || 1;
      const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / len2));
      const cx = a[0] + dx * t;
      const cz = a[1] + dz * t;
      const d2 = (x - cx) ** 2 + (z - cz) ** 2;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestS = sValues[i] + (sValues[i + 1] - sValues[i]) * t;
      }
    }
    return { s: bestS, dist: Math.sqrt(bestD2) };
  };

  const gaps = [];
  for (const island of islands) {
    let minS = Infinity;
    let maxS = -Infinity;
    for (const pt of island.polygon) {
      const hit = nearestS(pt[0], pt[2]);
      if (hit.dist > 10 || Math.abs(elevationAt(hit.s) - pt[1]) >= 2) continue;
      if (hit.s < minS) minS = hit.s;
      if (hit.s > maxS) maxS = hit.s;
    }
    if (maxS > minS) {
      gaps.push({ from: minS - 0.5, to: maxS + 0.5 });
    }
  }
  return gaps;
}

// Position the stripe outside the outermost running lane. Taper the shoulder
// width, so a narrow road on the far side of a junction cannot pull the
// edge line across several lanes of the approach.
export function roadEdgeMarking(network, lanes, side) {
  const { nodes, driveBounds } = network;
  const rows = nodes.map((node, i) => {
    const nx = -Math.cos(node.heading), nz = Math.sin(node.heading);
    let outer = 0;
    for (const lane of lanes) {
      if (lane.active && !lane.active[i]) continue;
      const [x, z] = lane.points[i];
      outer = Math.max(outer, side * ((x - node.x) * nx + (z - node.z) * nz));
    }
    const bounds = driveBounds?.[i];
    const width = (side < 0 ? bounds?.markingLeft ?? bounds?.left : bounds?.markingRight ?? bounds?.right)
      ?? outer + 1.65;
    return { outer, margin: Math.min(1.6, width - outer - 0.22), nx, nz };
  });
  // At a dropped lane or pavement step there is no continuous stripe
  // between the two curbs. End each stroke on its own side of that change.
  const connects = rows.map((row, i) => i > 0 && row.margin > 0.18 && rows[i - 1].margin > 0.18
    && Math.abs(row.outer - rows[i - 1].outer) <= 0.5 + (nodes[i].s - nodes[i - 1].s) / 3);
  for (const direction of [1, -1]) {
    for (let i = direction > 0 ? 1 : rows.length - 2; i >= 0 && i < rows.length; i += direction) {
      const prev = i - direction;
      if (!connects[Math.max(prev, i)]) continue;
      rows[i].margin = Math.min(rows[i].margin, rows[prev].margin + Math.abs(nodes[i].s - nodes[prev].s) / 8);
    }
  }
  const points = rows.map(({ outer, margin, nx, nz }, i) => [
    nodes[i].x + nx * side * (outer + margin), nodes[i].z + nz * side * (outer + margin),
  ]);
  return { points, connects };
}

// A carriageway edge line and the outline of a terminus bay do not designate
// a traffic lane through a junction. Use the renderer's actual lane paths.
export function routeBoundaryMarkings(network, sections = network.sections ?? []) {
  const paths = (network.trafficPaths ?? []).filter(item => item.role === "main");
  if (!paths.length || !network.nodes?.length) return [];
  const lanes = new Map(paths.map(item => [`${item.direction}:${item.lane}`, item]));
  const center = { points: network.surfacePath ?? network.path };
  const markings = [];
  for (const section of sections) {
    if (section.overlay === "terminus-bay" || String(section.source ?? "").includes("terminus")) continue;
    const from = Math.max(0, Number(section.from) || 0);
    const to = Math.min(network.nodes.at(-1).s, Number(section.to) || network.nodes.at(-1).s);
    if (to - from < 1) continue;
    for (const [direction, count] of [[1, section.lanesF], [-1, section.lanesB]]) {
      if ((count ?? 0) <= 1) continue;
      const side = paths.filter((lane) => lane.direction === direction);
      for (let i = 0; i < side.length - 1; i++) {
        for (let j = i + 1; j < side.length; j++) {
          const first = side[i], second = side[j];
          markings.push({ from, to, kind: "lane", direction, lane: first.lane, first, second,
            others: side.filter(lane => lane !== first && lane !== second) });
        }
      }
    }
    if (section.lanesB > 0 && section.center !== "none") {
      markings.push({ from, to, kind: "center", direction: 0, first: center, second: center });
    }
  }
  return markings;
}

// Lane numbers on a one-way road are assigned starting with the bus lane.
// Use the actual cross-section to decide which lanes share a boundary.
function betweenLanesAt(lane, first, second, i) {
  const a = first.points[i], b = second.points[i], p = lane.points[i];
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const projection = (p[0] - a[0]) * dx + (p[1] - a[1]) * dz;
  return projection > 0 && projection < dx * dx + dz * dz;
}

// A normal space between dashes still belongs to the marked lane. A break
// at an intersection, crosswalk or inactive lane ends the marking itself.
export function* routeBoundaryRows(marking, nodes, gaps) {
  const { from, to, first, second, kind } = marking;
  const dashed = kind === "lane", step = dashed ? 2.5 : 2;
  let index = 0;
  for (let distance = from; ; distance += step) {
    const s = Math.min(distance, to);
    while (index < nodes.length - 2 && nodes[index + 1].s <= s) index++;
    const active = lane => !lane.active || (lane.active[index] && lane.active[index + 1]);
    const marked = active(first) && active(second) && !marking.others?.some(lane => active(lane)
      && (betweenLanesAt(lane, first, second, index) || betweenLanesAt(lane, first, second, index + 1)))
      && !gaps.some(gap => s >= gap.from && s <= gap.to);
    yield { s, marked, paint: marked && (!dashed || (s - from) % 10 <= 5) };
    if (s === to) break;
  }
}
