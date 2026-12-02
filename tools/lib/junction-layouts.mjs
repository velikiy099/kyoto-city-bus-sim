import { buildZebraIslandGeometry, latLonToXZ } from "./channelization-geometry.mjs";

function samplePolylineAtFraction(points, t) {
  if (!points?.length) return null;
  if (points.length === 1) return points[0];
  const cum = [0];
  for (let i = 1; i < points.length; i++) {
    cum.push(cum.at(-1) + Math.hypot(points[i][0] - points[i - 1][0], points[i][2] - points[i - 1][2]));
  }
  const target = (cum.at(-1) ?? 0) * Math.max(0, Math.min(1, t));
  let idx = 0;
  while (idx < cum.length - 2 && cum[idx + 1] < target) idx++;
  const span = Math.max(1e-6, cum[idx + 1] - cum[idx]);
  const f = Math.max(0, Math.min(1, (target - cum[idx]) / span));
  const a = points[idx];
  const b = points[Math.min(points.length - 1, idx + 1)];
  return [
    a[0] + (b[0] - a[0]) * f,
    a[1] + (b[1] - a[1]) * f,
    a[2] + (b[2] - a[2]) * f,
  ];
}

function tessellateConnectorPoints(points, divisions = 24) {
  if (!Array.isArray(points) || points.length !== 4) return points ?? [];
  const [a, cA, cB, b] = points;
  const out = [];
  for (let i = 0; i <= divisions; i++) {
    const t = i / divisions;
    const inv = 1 - t;
    const w0 = inv ** 3;
    const w1 = 3 * inv ** 2 * t;
    const w2 = 3 * inv * t ** 2;
    const w3 = t ** 3;
    out.push([
      w0 * a[0] + w1 * cA[0] + w2 * cB[0] + w3 * b[0],
      w0 * a[1] + w1 * cA[1] + w2 * cB[1] + w3 * b[1],
      w0 * a[2] + w1 * cA[2] + w2 * cB[2] + w3 * b[2],
    ]);
  }
  return out;
}

export function compileJunctionIslands(layouts = [], projOrigin, surfaceYAt) {
  const islands = [];
  for (const layout of layouts) {
    for (const island of layout.islands ?? []) {
      if (!island?.polygon?.length || island.polygon.length < 3) continue;
      const polygonXZ = island.polygon.map((ll) => latLonToXZ(ll, projOrigin));
      const built = buildZebraIslandGeometry({
        id: island.id,
        kind: island.kind ?? "zebra-island",
        node: layout.node,
        polygonXZ,
        outlineWidth: Number(island.outlineWidth) || 0.18,
        stripeWidth: Number(island.stripeWidth) || 0.45,
        stripePitch: Number(island.stripePitch) || 1.25,
        stripeAngleDeg: Number.isFinite(Number(island.stripeAngleDeg)) ? Number(island.stripeAngleDeg) : 40,
        surfaceYAt,
      });
      if (built) islands.push(built);
    }
  }
  return islands;
}

export function findConnectorGuide(layouts = [], { nodeId, fromWayId, toWayId, fromLane, toLane }, projOrigin) {
  for (const layout of layouts) {
    if (layout.node !== nodeId) continue;
    for (const guide of layout.connectorGuides ?? []) {
      if (Number(guide.fromWayId) !== Number(fromWayId) || Number(guide.toWayId) !== Number(toWayId)) continue;
      const laneRule = (guide.byLane ?? []).find((item) =>
        (item.fromLane == null || Number(item.fromLane) === Number(fromLane))
        && (item.toLane == null || Number(item.toLane) === Number(toLane)),
      );
      if (guide.byLane?.length && !laneRule) continue;
      const rawVia = laneRule?.viaPoints ?? guide.viaPoints ?? [];
      if (!rawVia.length) continue;
      return {
        id: guide.id,
        viaPointsXZ: rawVia.map((ll) => latLonToXZ(ll, projOrigin)),
      };
    }
  }
  return null;
}

export function compileJunctionGuideLines(layouts = [], connectors = [], edgeById, projOrigin, surfaceYAt) {
  const lines = [];
  const findConnector = (nodeId, spec) => connectors.find((c) => {
    if (c.node !== nodeId) return false;
    const fromEdge = edgeById.get(c.from);
    const toEdge = edgeById.get(c.to);
    if (!fromEdge || !toEdge) return false;
    if (Number(fromEdge.wayId) !== Number(spec.fromWayId)) return false;
    if (Number(toEdge.wayId) !== Number(spec.toWayId)) return false;
    if (spec.fromLane != null && Number(fromEdge.lane) !== Number(spec.fromLane)) return false;
    if (spec.toLane != null && Number(toEdge.lane) !== Number(spec.toLane)) return false;
    return true;
  });

  for (const layout of layouts) {
    for (const guide of layout.guideLines ?? []) {
      let points = null;
      if (Array.isArray(guide.points) && guide.points.length >= 2) {
        points = guide.points.map((ll) => {
          const [x, z] = latLonToXZ(ll, projOrigin);
          return [+x.toFixed(3), +surfaceYAt(x, z).toFixed(3), +z.toFixed(3)];
        });
      } else if (Array.isArray(guide.betweenConnectors) && guide.betweenConnectors.length === 2) {
        const cA = findConnector(layout.node, guide.betweenConnectors[0]);
        const cB = findConnector(layout.node, guide.betweenConnectors[1]);
        if (cA && cB) {
          const ptsA = tessellateConnectorPoints(cA.points);
          const ptsB = tessellateConnectorPoints(cB.points);
          const steps = 16;
          points = [];
          for (let i = 0; i <= steps; i++) {
            const t = i / steps;
            const pa = samplePolylineAtFraction(ptsA, t);
            const pb = samplePolylineAtFraction(ptsB, t);
            if (!pa || !pb) continue;
            const mx = (pa[0] + pb[0]) * 0.5;
            const mz = (pa[2] + pb[2]) * 0.5;
            points.push([+mx.toFixed(3), +surfaceYAt(mx, mz).toFixed(3), +mz.toFixed(3)]);
          }
        }
      }
      if (points && points.length >= 2) {
        lines.push({
          id: guide.id,
          node: layout.node,
          dashOn: Number(guide.dashOn) || 1.5,
          dashOff: Number(guide.dashOff) || 1.5,
          width: Number(guide.width) || 0.15,
          points,
        });
      }
    }
  }
  return lines;
}
