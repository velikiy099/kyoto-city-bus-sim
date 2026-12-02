export function compileAutoLaneGuides(definitions, stops, { nodes = [], trafficPaths = [] }) {
  if (!definitions.length || !nodes.length) return [];
  const mainForward = trafficPaths.filter((item) => item.role === "main" && item.direction === 1);
  if (!mainForward.length) return [];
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

export function smoothstep01(value) {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
}

function guideSampleLateralAt(samples, s) {
  if (!samples?.length) return 0;
  if (s <= samples[0][0]) return samples[0][1];
  if (s >= samples.at(-1)[0]) return samples.at(-1)[1];
  let lo = 0, hi = samples.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid][0] <= s) lo = mid;
    else hi = mid;
  }
  const a = samples[lo], b = samples[hi];
  const t = (s - a[0]) / Math.max(1e-6, b[0] - a[0]);
  return a[1] + (b[1] - a[1]) * t;
}

export function guideLateralAt(guide, s) {
  if (s < guide.fromS || s > guide.toS) return 0;
  const baseLat = guideSampleLateralAt(guide.samples, s);
  if (s < guide.holdFromS) {
    return baseLat * smoothstep01((s - guide.fromS) / Math.max(1e-6, guide.holdFromS - guide.fromS));
  }
  if (s <= guide.holdToS) return baseLat;
  return baseLat * (1 - smoothstep01((s - guide.holdToS) / Math.max(1e-6, guide.toS - guide.holdToS)));
}
