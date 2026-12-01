export function roadMarkingGaps(network, routeData = network) {
  return [
    ...(routeData.intersections ?? network.intersections ?? []).map((item) => ({
      from: item.s - Math.max(5.5, (Number(item.width) || 8) / 2 + 2.5),
      to: item.s + Math.max(5.5, (Number(item.width) || 8) / 2 + 2.5),
    })),
    ...(routeData.turnIntersections ?? network.turnIntersections ?? []).map((item) => ({
      from: (item.sIn ?? item.s) - 3.5,
      to: (item.sOut ?? item.s) + 3.5,
    })),
    ...((network.overlays?.roads?.crosswalks ?? [])
      .filter((cw) => (cw.routeDistance ?? Infinity) < 10)
      .map((cw) => ({
        from: cw.routeS - 3.4,
        to: cw.routeS + 3.4,
      }))),
  ];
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
      for (let lane = 0; lane < count - 1; lane++) {
        const first = lanes.get(`${direction}:${lane}`), second = lanes.get(`${direction}:${lane + 1}`);
        if (first && second) markings.push({ from, to, kind: "lane", direction, lane, first, second });
      }
    }
    if (section.lanesB > 0 && section.center !== "none") {
      markings.push({ from, to, kind: "center", direction: 0, first: center, second: center });
    }
  }
  return markings;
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
    const marked = active(first) && active(second) && !gaps.some(gap => s >= gap.from && s <= gap.to);
    yield { s, marked, paint: marked && (!dashed || (s - from) % 10 <= 5) };
    if (s === to) break;
  }
}
