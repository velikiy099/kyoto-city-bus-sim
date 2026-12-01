export function compileAutoLaneGuides(definitions, { stops, nodes, trafficPaths }) {
  const mainForward = trafficPaths
    .filter((item) => item.role === "main" && item.direction === 1)
    .sort((a, b) => a.lane - b.lane);
  const guides = [];
  for (const cfgGuide of definitions) {
    const anchorStop = cfgGuide.fromStop ? stops.find((st) => st.name === cfgGuide.fromStop) : null;
    if (cfgGuide.fromStop && !anchorStop) continue;
    const baseS = anchorStop ? anchorStop.s : 0;
    const fromS = +(baseS + Number(cfgGuide.fromOffsetM ?? 0)).toFixed(3);
    const holdFromS = +(baseS + Number(cfgGuide.holdFromOffsetM ?? 0)).toFixed(3);
    const holdToS = +(baseS + Number(cfgGuide.holdToOffsetM ?? 0)).toFixed(3);
    const toS = +(baseS + Number(cfgGuide.toOffsetM ?? 0)).toFixed(3);
    if (!(toS > holdToS && holdToS >= holdFromS && holdFromS >= fromS)) continue;
    const samples = [];
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.s < holdFromS - 2 || n.s > holdToS + 2) continue;
      // Sort active forward lanes strictly left-to-right by their physical lateral coordinate
      // (one-way roads in physicalLaneRows may order lane indices around centerShift).
      const activeLats = mainForward
        .filter((tp) => tp.active?.[i] && Number.isFinite(tp.laterals?.[i]))
        .map((tp) => tp.laterals[i])
        .sort((a, b) => a - b);
      let lat = 0;
      if (activeLats.length) {
        lat = cfgGuide.target === "rightmost"
          ? activeLats.at(-1)
          : activeLats[Math.min(Math.max(0, Number(cfgGuide.laneIndex) || 0), activeLats.length - 1)];
      }
      samples.push([+n.s.toFixed(3), +lat.toFixed(3)]);
    }
    if (!samples.length) continue;
    guides.push({
      label: cfgGuide.label ?? "guide",
      fromS,
      holdFromS,
      holdToS,
      toS,
      samples,
    });
  }
  return guides;
}
