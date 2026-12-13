/**
 * Build route-independent World road lane markings directly from trafficGraph edges
 * and compiled World road overlays (stop lines, crosswalks, channelizing islands,
 * medians, and junction markings).
 *
 * All elevation (`y`) values are interpolated directly from `edge.points` rather than
 * route-dependent helpers so multi-level structures (overpasses/underpasses) and shared
 * intersections render identically regardless of which route uses the World.
 */

const SKIP_HIGHWAYS = new Set([
  "service",
  "living_street",
  "footway",
  "cycleway",
  "path",
  "track",
]);

const ARTERIAL_HIGHWAYS = new Set([
  "trunk",
  "primary",
  "secondary",
  "tertiary",
]);

function xzDist(a, b) {
  return Math.hypot(a[0] - b[0], a[2] - b[2]);
}

function polylineCum(points) {
  const cum = [0];
  for (let i = 1; i < points.length; i++) {
    cum.push(cum[i - 1] + xzDist(points[i - 1], points[i]));
  }
  return cum;
}

function sampleAtDist(points, cum, dist) {
  const total = cum.at(-1) ?? 0;
  const clamped = Math.max(0, Math.min(total, dist));
  let lo = 0;
  let hi = Math.max(0, cum.length - 1);
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= clamped) lo = mid;
    else hi = mid;
  }
  const span = Math.max(1e-6, (cum[lo + 1] ?? cum[lo]) - cum[lo]);
  const u = lo + 1 < points.length ? (clamped - cum[lo]) / span : 0;
  const a = points[lo];
  const b = points[Math.min(points.length - 1, lo + 1)];
  return [
    a[0] + (b[0] - a[0]) * u,
    a[1] + (b[1] - a[1]) * u,
    a[2] + (b[2] - a[2]) * u,
  ];
}

function sampleAtFraction(points, cum, t) {
  return sampleAtDist(points, cum, t * (cum.at(-1) ?? 0));
}

function resamplePolyline(points, step = 2.0) {
  if (!points || points.length < 2) return points ? [...points] : [];
  const cum = polylineCum(points);
  const total = cum.at(-1);
  if (total < 1e-4) return [points[0], points.at(-1)];
  const count = Math.max(1, Math.ceil(total / step));
  const out = [];
  for (let i = 0; i <= count; i++) {
    out.push(sampleAtFraction(points, cum, i / count));
  }
  return out;
}

function pairMidline(pointsA, pointsB, step = 2.0, surfaceYAt = null) {
  const cumA = polylineCum(pointsA);
  const cumB = polylineCum(pointsB);
  const total = Math.max(cumA.at(-1), cumB.at(-1));
  const count = Math.max(1, Math.ceil(total / step));
  const out = [];
  for (let i = 0; i <= count; i++) {
    const t = i / count;
    const pa = sampleAtFraction(pointsA, cumA, t);
    const pb = sampleAtFraction(pointsB, cumB, t);
    const mx = (pa[0] + pb[0]) * 0.5;
    const mz = (pa[2] + pb[2]) * 0.5;
    let my = (pa[1] + pb[1]) * 0.5;
    if (surfaceYAt) {
      const sy = surfaceYAt(mx, mz);
      // On crowned/embanked ground roads (e.g. Senbon-dori levee), midpoint linear averaging
      // between left and right lanes can sag slightly below the crowned center terrain.
      if (Number.isFinite(sy) && Math.abs(sy - my) < 0.6 && sy > my) {
        my = sy;
      }
    }
    out.push([mx, my, mz]);
  }
  return out;
}

function tangentAt(points, index) {
  const prev = points[Math.max(0, index - 1)];
  const next = points[Math.min(points.length - 1, index + 1)];
  const dx = next[0] - prev[0];
  const dz = next[2] - prev[2];
  const len = Math.hypot(dx, dz) || 1;
  return [dx / len, dz / len];
}

function selectDistinctLanes(sortedEdges, minSep = 2.0) {
  if (sortedEdges.length <= 1) return sortedEdges;
  const midPoint = (edge) => {
    const cum = polylineCum(edge.points);
    return sampleAtFraction(edge.points, cum, 0.5);
  };
  const mids = sortedEdges.map(midPoint);
  const kept = [0];
  for (let i = 1; i < sortedEdges.length; i++) {
    if (xzDist(mids[i], mids[kept.at(-1)]) >= minSep) {
      kept.push(i);
    }
  }
  if (kept.length === 1 && sortedEdges.length >= 2) {
    if (xzDist(mids[0], mids.at(-1)) >= minSep) {
      kept.push(sortedEdges.length - 1);
    }
  }
  return kept.map((i) => sortedEdges[i]);
}

function medianValue(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function buildEdgeLineRuns({
  outerEdge,
  sameSegEdges,
  outwardSign,
  surfaceExtent,
  laneWidth,
  fromNode,
  toNode,
}) {
  // For travel tangent (tx, tz):
  //   left normal  = (tz, -tx)  (outward curb side for LHT)
  //   right normal = (-tz, tx)  (right curb side for 1-way)
  const samples = resamplePolyline(outerEdge.points, 2.0);
  if (samples.length < 2) return [];

  const sameSegCums = sameSegEdges.map((e) => ({ points: e.points, cum: polylineCum(e.points) }));
  const exts = [];
  const normals = [];
  for (let i = 0; i < samples.length; i++) {
    const [tx, tz] = tangentAt(samples, i);
    const ox = outwardSign > 0 ? tz : -tz;
    const oz = outwardSign > 0 ? -tx : tx;
    normals.push([ox, oz]);
    const ext = surfaceExtent
      ? surfaceExtent({ x: samples[i][0], z: samples[i][2], overlay: false }, ox, oz, 1)
      : (laneWidth * 0.5 + 0.35);
    exts.push(ext);
  }

  const smallExtCount = exts.filter((v) => v < 0.95).length;
  const bridgeDeckFallback = Boolean(surfaceExtent) && smallExtCount > exts.length * 0.5;
  const validExts = exts.filter((v) => v >= 1.25 && v <= 11.0);
  const medianExt = medianValue(validExts);
  const isOnewayMedianSide = outwardSign < 0 && sameSegCums.length > 1;
  const defaultShoulderOffset = isOnewayMedianSide
    ? Math.max(1.45, laneWidth * 0.5 + 0.10)
    : Math.max(1.45, laneWidth * 0.5 + 0.55);
  const maxShoulderOffset = isOnewayMedianSide
    ? Math.max(1.5, laneWidth * 0.5 + 0.15)
    : Math.max(1.6, laneWidth * 0.5 + 1.0);
  const baseOffset = medianExt != null
    ? Math.max(1.3, Math.min(medianExt - 0.22, maxShoulderOffset))
    : defaultShoulderOffset;

  // Precompute valid/clipped raw offsets per sample, then bidirectionally smooth
  // lateral offset rate-of-change so jagged PLATEAU triangle borders never cause edge kinks.
  const maxSampleOffset = isOnewayMedianSide ? maxShoulderOffset : baseOffset + 0.45;
  const rawOffsets = samples.map((_, i) => {
    const ext = exts[i];
    if (bridgeDeckFallback || !surfaceExtent) {
      return Math.max(1.45, laneWidth * 0.5 + 0.05);
    }
    if (ext < 0.95) return null;
    return Math.max(1.5, Math.min(ext - 0.22, maxSampleOffset));
  });
  const maxStepDelta = 2.0 * 0.15;
  for (let i = 1; i < rawOffsets.length; i++) {
    if (rawOffsets[i] != null && rawOffsets[i - 1] != null) {
      rawOffsets[i] = Math.min(rawOffsets[i], rawOffsets[i - 1] + maxStepDelta);
    }
  }
  for (let i = rawOffsets.length - 2; i >= 0; i--) {
    if (rawOffsets[i] != null && rawOffsets[i + 1] != null) {
      rawOffsets[i] = Math.min(rawOffsets[i], rawOffsets[i + 1] + maxStepDelta);
    }
  }

  const runs = [];
  let current = [];
  const flush = () => {
    if (current.length >= 2) {
      runs.push({
        from: fromNode,
        to: toNode,
        points: current,
      });
    }
    current = [];
  };

  for (let i = 0; i < samples.length; i++) {
    const p = samples[i];
    const [ox, oz] = normals[i];
    let offset = rawOffsets[i];
    if (offset == null || offset < 1.2) {
      flush();
      continue;
    }

    // Clamp outward so the edge line never crosses inside any active lane centerline of this segment
    let cx = p[0] + ox * offset;
    let cz = p[2] + oz * offset;
    for (const lane of sameSegCums) {
      let bestDist = Infinity;
      for (const q of lane.points) {
        const d = Math.hypot(cx - q[0], cz - q[2]);
        if (d < bestDist) bestDist = d;
      }
      if (bestDist < 1.25) {
        for (let k = 1; k < lane.points.length; k++) {
          const a = lane.points[k - 1];
          const b = lane.points[k];
          const vx = b[0] - a[0];
          const vz = b[2] - a[2];
          const l2 = vx * vx + vz * vz;
          const u = l2 < 1e-9 ? 0 : Math.max(0, Math.min(1, ((cx - a[0]) * vx + (cz - a[2]) * vz) / l2));
          const px = a[0] + vx * u;
          const pz = a[2] + vz * u;
          const d = Math.hypot(cx - px, cz - pz);
          if (d < bestDist) bestDist = d;
        }
      }
      if (bestDist < 1.25) {
        offset = Math.max(offset, laneWidth * 0.5 + 0.05);
        cx = p[0] + ox * offset;
        cz = p[2] + oz * offset;
      }
    }

    current.push([cx, p[1], cz]);
  }
  flush();
  return runs;
}

function pointToSegmentDist2D(px, pz, ax, az, bx, bz) {
  const vx = bx - ax;
  const vz = bz - az;
  const l2 = vx * vx + vz * vz;
  const t = l2 < 1e-9 ? 0 : Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / l2));
  return Math.hypot(px - (ax + vx * t), pz - (az + vz * t));
}

function pointInPolygon2D(px, pz, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], zi = poly[i][1];
    const xj = poly[j][0], zj = poly[j][1];
    if ((zi > pz) !== (zj > pz)) {
      const xHit = ((xj - xi) * (pz - zi)) / (zj - zi) + xi;
      if (px < xHit) inside = !inside;
    }
  }
  return inside;
}

function pointInBufferedPolygon2D(px, pz, poly, margin) {
  if (!poly || poly.length < 3) return false;
  if (pointInPolygon2D(px, pz, poly)) return true;
  if (margin <= 0) return false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    if (pointToSegmentDist2D(px, pz, poly[j][0], poly[j][1], poly[i][0], poly[i][1]) <= margin) {
      return true;
    }
  }
  return false;
}

function convexHull2D(pts) {
  if (pts.length <= 3) return pts;
  const sorted = [...pts].sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

export function buildCrosswalkOBBs(crosswalks, margin = 0.35) {
  const out = [];
  for (const cw of crosswalks ?? []) {
    const pts = [];
    let ySum = 0;
    for (const stripe of cw.stripes ?? []) {
      for (const p of stripe) {
        pts.push(p);
        ySum += p[1];
      }
    }
    if (pts.length < 4) continue;
    // Derive primary axis along the first stripe (travel direction across zebra)
    const s0 = cw.stripes[0];
    const ax = s0[1][0] - s0[0][0];
    const az = s0[1][2] - s0[0][2];
    const alen = Math.hypot(ax, az) || 1;
    const ux = ax / alen;
    const uz = az / alen;
    const vx = -uz;
    const vz = ux;
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const p of pts) {
      const u = p[0] * ux + p[2] * uz;
      const v = p[0] * vx + p[2] * vz;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    out.push({
      y: ySum / pts.length,
      ux, uz, vx, vz,
      minU: minU - margin,
      maxU: maxU + margin,
      minV: minV - margin,
      maxV: maxV + margin,
      cx: (pts[0][0] + pts.at(-1)[0]) * 0.5,
      cz: (pts[0][2] + pts.at(-1)[2]) * 0.5,
      rBound: Math.hypot((maxU - minU) * 0.5 + margin, (maxV - minV) * 0.5 + margin) + 2,
    });
  }
  return out;
}

function buildIslandPolys(islands, margin = 0.25) {
  const out = [];
  for (const island of islands ?? []) {
    const raw3d = [];
    if (island.polygon?.length >= 3) {
      raw3d.push(...island.polygon);
    } else {
      for (const q of island.outlineQuads ?? []) raw3d.push(...q);
      for (const s of island.stripes ?? []) raw3d.push(...s);
    }
    if (raw3d.length < 3) continue;
    const y = raw3d.reduce((sum, p) => sum + p[1], 0) / raw3d.length;
    const hull = island.polygon?.length >= 3 && island.polygon.length <= 24
      ? island.polygon.map((p) => [p[0], p[2]])
      : convexHull2D(raw3d.map((p) => [p[0], p[2]]));
    if (hull.length < 3) continue;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const [x, z] of hull) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    const kind = island.kind ?? "zebra-island";
    const boxMargin = kind === "center-zebra" ? Math.max(margin, 1.6) : margin;
    out.push({
      kind,
      y,
      margin,
      centerZebraMargin: boxMargin,
      poly: hull,
      minX: minX - boxMargin,
      maxX: maxX + boxMargin,
      minZ: minZ - boxMargin,
      maxZ: maxZ + boxMargin,
    });
  }
  return out;
}

function buildMedianQuads(medians, margin = 0.15) {
  const out = [];
  for (const med of medians ?? []) {
    const rows = med.rows ?? [];
    if (rows.length < 2) continue;
    const quads = [];
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    let ySum = 0, yCount = 0;
    for (let i = 1; i < rows.length; i++) {
      const r0 = rows[i - 1];
      const r1 = rows[i];
      if (!r0 || !r1 || r0.length < 2 || r1.length < 2) continue;
      const quad = [
        [r0[0][0], r0[0][2]],
        [r0[1][0], r0[1][2]],
        [r1[1][0], r1[1][2]],
        [r1[0][0], r1[0][2]],
      ];
      quads.push(quad);
      for (const p of [...r0, ...r1]) {
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[2] < minZ) minZ = p[2];
        if (p[2] > maxZ) maxZ = p[2];
        ySum += p[1];
        yCount++;
      }
    }
    if (!quads.length) continue;
    out.push({
      y: ySum / yCount,
      margin,
      quads,
      minX: minX - margin,
      maxX: maxX + margin,
      minZ: minZ - margin,
      maxZ: maxZ + margin,
    });
  }
  return out;
}

function buildConnectorsByNode(connectors = []) {
  const byNode = new Map();
  for (const c of connectors ?? []) {
    if (!c?.node || c.zeroLength || !Array.isArray(c.points) || c.points.length < 2) continue;
    let sampled;
    if (c.points.length === 4) {
      const [a, cA, cB, b] = c.points;
      sampled = [];
      const steps = 8;
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const inv = 1 - t;
        const w0 = inv ** 3;
        const w1 = 3 * inv ** 2 * t;
        const w2 = 3 * inv * t ** 2;
        const w3 = t ** 3;
        sampled.push([
          w0 * a[0] + w1 * cA[0] + w2 * cB[0] + w3 * b[0],
          w0 * a[1] + w1 * cA[1] + w2 * cB[1] + w3 * b[1],
          w0 * a[2] + w1 * cA[2] + w2 * cB[2] + w3 * b[2],
        ]);
      }
    } else {
      sampled = c.points;
    }
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, ySum = 0;
    for (const p of sampled) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[2] < minZ) minZ = p[2];
      if (p[2] > maxZ) maxZ = p[2];
      ySum += p[1];
    }
    if (!byNode.has(c.node)) byNode.set(c.node, []);
    byNode.get(c.node).push({
      points: sampled,
      y: ySum / sampled.length,
      minX: minX - 1.6,
      maxX: maxX + 1.6,
      minZ: minZ - 1.6,
      maxZ: maxZ + 1.6,
    });
  }
  return byNode;
}

export function crosswalkContains(crosswalkBoxes, [x, y, z]) {
  for (const cw of crosswalkBoxes) {
    if (Math.abs(y - cw.y) >= 2.5) continue;
    const u = x * cw.ux + z * cw.uz;
    if (u < cw.minU || u > cw.maxU) continue;
    const v = x * cw.vx + z * cw.vz;
    if (v >= cw.minV && v <= cw.maxV) return true;
  }
  return false;
}

function overlapsLane([x, y, z], points) {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    if (Math.abs(y - a[1]) < 2.5 &&
        pointToSegmentDist2D(x, z, a[0], a[2], b[0], b[2]) < 1.3) return true;
  }
  return false;
}

function pointHitsClipZone(pt, kind, line, state) {
  const [x, y, z] = pt;
  if (crosswalkContains(state.crosswalkBoxes, pt)) return true;
  // At a split two lane paths may share an endpoint. A midpoint there
  // would paint directly through the vehicle before the lanes separate.
  if (line.adjacentLanes?.some(points => overlapsLane(pt, points))) return true;
  if (kind === "edge") {
    const lanes = state.nearbyLanes.get(Math.floor(x / 10) + "," + Math.floor(z / 10));
    if (lanes?.some(points => overlapsLane(pt, points))) return true;
  }
  for (const island of state.islandPolys) {
    if (Math.abs(y - island.y) >= 2.5) continue;
    if (x < island.minX || x > island.maxX || z < island.minZ || z > island.maxZ) continue;
    const effMargin = (kind === "center" && island.kind === "center-zebra")
      ? island.centerZebraMargin
      : island.margin;
    if (pointInBufferedPolygon2D(x, z, island.poly, effMargin)) return true;
  }
  if (kind !== "edge") {
    for (const med of state.medianQuads) {
      if (Math.abs(y - med.y) >= 2.5) continue;
      if (x < med.minX || x > med.maxX || z < med.minZ || z > med.maxZ) continue;
      for (const quad of med.quads) {
        if (pointInBufferedPolygon2D(x, z, quad, med.margin)) return true;
      }
    }
  }
  for (const nodeId of [line.from, line.to]) {
    if (!nodeId || state.continuationNodes?.has(nodeId)) continue;
    const jm = state.junctionsByNode.get(nodeId);
    if (jm) {
      const trimR = kind === "edge" ? (state.edgeTrimRadiusByNode?.get(nodeId) ?? 0) : 0;
      const clipR = kind === "edge" ? Math.max(jm.edgeRadius ?? jm.radius, trimR) : jm.radius;
      if (Math.abs(y - jm.point[1]) < 2.5 && Math.hypot(x - jm.point[0], z - jm.point[2]) < clipR) {
        return true;
      }
    } else if (state.signalClipByNode?.has(nodeId)) {
      const sc = state.signalClipByNode.get(nodeId);
      const trimR = kind === "edge" ? (state.edgeTrimRadiusByNode?.get(nodeId) ?? 0) : 0;
      const clipR = kind === "edge" ? Math.max(sc.edgeRadius ?? sc.radius, trimR) : sc.radius;
      if (Math.abs(y - sc.y) < 2.5 && Math.hypot(x - sc.x, z - sc.z) < clipR) {
        return true;
      }
    }
    if (kind === "edge" && state.connectorsByNode) {
      const conns = state.connectorsByNode.get(nodeId);
      if (conns) {
        for (const conn of conns) {
          if (Math.abs(y - conn.y) >= 2.5) continue;
          if (x < conn.minX || x > conn.maxX || z < conn.minZ || z > conn.maxZ) continue;
          for (let i = 1; i < conn.points.length; i++) {
            const a = conn.points[i - 1], b = conn.points[i];
            if (pointToSegmentDist2D(x, z, a[0], a[2], b[0], b[2]) < 1.45) return true;
          }
        }
      }
    }
    if (kind === "edge" && state.crossArmsByNode?.has(nodeId)) {
      const lpts = line.points;
      const la = nodeId === line.from ? lpts[0] : lpts.at(-2);
      const lb = nodeId === line.from ? lpts[1] : lpts.at(-1);
      const ldx = (lb?.[0] ?? 0) - (la?.[0] ?? 0), ldz = (lb?.[2] ?? 0) - (la?.[2] ?? 0);
      const lLen = Math.hypot(ldx, ldz) || 1;
      const ltx = ldx / lLen, ltz = ldz / lLen;
      for (const arm of state.crossArmsByNode.get(nodeId)) {
        if (arm.wayId === line.wayId) continue;
        if (Math.abs(arm.tx * ltx + arm.tz * ltz) >= 0.88) continue;
        if (Math.abs(y - arm.y) >= 2.5) continue;
        const dx = x - arm.nx0, dz = z - arm.nz0;
        const along = Math.abs(dx * arm.tx + dz * arm.tz);
        const perp = Math.abs(-dx * arm.tz + dz * arm.tx);
        if (along <= Math.max(12, arm.halfW * 1.45) && perp < arm.halfW) return true;
      }
    }
  }
  return false;
}

function buildStopLineLookup(stopLines, edgesById) {
  const byNode = new Map();
  for (const sl of stopLines ?? []) {
    const quad = sl.quad ?? [];
    if (quad.length < 4) continue;
    const cx = quad.reduce((s, p) => s + p[0], 0) * 0.25;
    const cy = quad.reduce((s, p) => s + p[1], 0) * 0.25;
    const cz = quad.reduce((s, p) => s + p[2], 0) * 0.25;
    const barPt = [cx, cy, cz];
    for (const edgeId of sl.approachEdges ?? []) {
      const edge = edgesById.get(edgeId);
      if (!edge) continue;
      const key = `${edge.wayId}:${edge.segmentIndex}:${edge.to}`;
      if (!byNode.has(key)) byNode.set(key, []);
      byNode.get(key).push({ stopLine: sl, center: barPt, edge });
    }
  }
  return byNode;
}

function applyStopLineTrimOrExtend(line, stopEntry, state) {
  if (!stopEntry || line.points.length < 2) return line.points;
  const pts = [...line.points];
  const bar = stopEntry.center;
  // Determine which end of `line.points` approaches `stopEntry.edge.to`
  // On a short skew arm the setback may exceed half the segment.
  // The bar can then be closer to the upstream end.
  const atEnd = line.to === stopEntry.edge.to;
  const ordered = atEnd ? pts : [...pts].reverse();
  const cum = polylineCum(ordered);
  const total = cum.at(-1);
  if (total < 1.0) return line.points;

  // Intersect the actual transverse bar plane, not the tangent at
  // the mouth of a bend. The incoming side is behind the painted bar.
  const [a, b, c] = stopEntry.stopLine.quad;
  const depth = xzDist(b, c);
  if (depth > 0) {
    const side = p => ((p[0] - bar[0]) * (c[0] - b[0]) + (p[2] - bar[2]) * (c[2] - b[2])) / depth;
    // A crossing may push the stop bar upstream of the trimmed edge.
    // In that case the entire remaining stub lies inside the junction.
    if (side(ordered[0]) >= 0 && side(ordered.at(-1)) > side(ordered[0]) &&
        xzDist(ordered[0], bar) < xzDist(a, b) / 2 + 8) return [];
    for (let i = 1; i < ordered.length; i++) {
      const u = side(ordered[i - 1]), v = side(ordered[i]);
      if (u > 0 || v < 0 || v <= u) continue;
      const d = cum[i - 1] - (cum[i] - cum[i - 1]) * u / (v - u);
      if (xzDist(sampleAtDist(ordered, cum, d), bar) > xzDist(a, b) / 2 + 1) continue;
      const end = Math.max(0, d - depth / 2);
      const trimmed = ordered.filter((_, k) => cum[k] < end);
      trimmed.push(sampleAtDist(ordered, cum, end));
      return atEnd ? trimmed : trimmed.reverse();
    }
  }

  const tailIdx = Math.max(0, ordered.length - 2);
  const pPrev = ordered[tailIdx];
  const pLast = ordered.at(-1);
  const tdx = pLast[0] - pPrev[0];
  const tdz = pLast[2] - pPrev[2];
  const tlen = Math.hypot(tdx, tdz) || 1;
  const ux = tdx / tlen;
  const uz = tdz / tlen;

  // Longitudinal offset of the stop bar relative to `pLast` along travel tangent
  const stopRel = (bar[0] - pLast[0]) * ux + (bar[2] - pLast[2]) * uz;
  const lateralOffset = Math.abs(-(bar[0] - pLast[0]) * uz + (bar[2] - pLast[2]) * ux);
  if (lateralOffset > 10.0) return line.points;

  const targetRel = stopRel - 0.15;
  let result = ordered;
  if (targetRel < -0.05 && total + targetRel > 1.2) {
    // Trim line cleanly at targetDist = total + targetRel
    const targetDist = total + targetRel;
    const clipped = [];
    for (let i = 0; i < ordered.length; i++) {
      if (cum[i] < targetDist - 1e-4) clipped.push(ordered[i]);
      else break;
    }
    clipped.push(sampleAtDist(ordered, cum, targetDist));
    result = clipped;
  } else if (targetRel > 0.2 && targetRel <= 8.0) {
    // Extend straight along tail tangent to stop line - 0.15m if unobstructed
    const slopeY = (pLast[1] - pPrev[1]) / Math.max(1e-4, xzDist(pPrev, pLast));
    const extEnd = [
      pLast[0] + ux * targetRel,
      pLast[1] + slopeY * targetRel,
      pLast[2] + uz * targetRel,
    ];
    const mid = [
      (pLast[0] + extEnd[0]) * 0.5,
      (pLast[1] + extEnd[1]) * 0.5,
      (pLast[2] + extEnd[2]) * 0.5,
    ];
    const blocked = pointHitsClipZone(mid, line.kind, line, { ...state, junctionsByNode: new Map() })
      || pointHitsClipZone(extEnd, line.kind, line, { ...state, junctionsByNode: new Map() });
    if (!blocked) {
      result = [...ordered, extEnd];
    }
  }
  return atEnd ? result : [...result].reverse();
}

function roundPoint([x, y, z]) {
  return [+x.toFixed(3), +y.toFixed(3), +z.toFixed(3)];
}

function simplifyLinearPoints(points, eps = 0.015, maxSpan = 4.0) {
  if (points.length <= 2) return points;
  const out = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    const a = out.at(-1);
    const b = points[i];
    const c = points[i + 1];
    const span = xzDist(a, c);
    const dXZ = pointToSegmentDist2D(b[0], b[2], a[0], a[2], c[0], c[2]);
    const dy = Math.abs(b[1] - (a[1] + c[1]) * 0.5);
    if (span > maxSpan || dXZ > eps || dy > eps) out.push(b);
  }
  out.push(points.at(-1));
  return out;
}

function bridgeContinuationNodes(rawLines, eligibleEdges, trafficGraph, roadOverlays) {
  const signalNodes = new Set(
    (trafficGraph?.nodes ?? []).filter((n) => n.signal).map((n) => n.id),
  );
  const edgesById = new Map((trafficGraph?.edges ?? []).map((e) => [e.id, e]));
  const stopNodes = new Set();
  for (const sl of roadOverlays?.stopLines ?? []) {
    if (sl.signalNode) stopNodes.add(sl.signalNode);
    for (const eid of sl.approachEdges ?? []) {
      const e = edgesById.get(eid);
      if (e) stopNodes.add(e.to);
    }
  }
  const markedJunctionNodes = new Set(
    (roadOverlays?.junctionMarkings ?? [])
      .filter((jm) => jm.markings?.length > 0)
      .map((jm) => jm.node),
  );

  // Check ALL trafficGraph edges (including service driveways) so 3-arm driveway junctions
  // are never mistaken for 2-arm mid-block continuation nodes.
  const allArmsByNode = new Map();
  for (const edge of trafficGraph?.edges ?? []) {
    if (!edge.points || edge.points.length < 2) continue;
    const segKey = `${edge.wayId}:${edge.segmentIndex}`;
    for (const nid of [edge.from, edge.to]) {
      if (!allArmsByNode.has(nid)) allArmsByNode.set(nid, new Set());
      allArmsByNode.get(nid).add(segKey);
    }
  }

  // Deduplicate eligible road arms at every node by `${wayId}:${segmentIndex}`
  const armsByNode = new Map();
  const addArm = (nodeId, segKey, pAtNode, pAway) => {
    if (!armsByNode.has(nodeId)) armsByNode.set(nodeId, new Map());
    const map = armsByNode.get(nodeId);
    if (map.has(segKey)) return;
    const dx = pAway[0] - pAtNode[0];
    const dz = pAway[2] - pAtNode[2];
    const len = Math.hypot(dx, dz) || 1;
    map.set(segKey, [dx / len, dz / len]);
  };
  for (const edge of eligibleEdges) {
    if (!edge.points || edge.points.length < 2) continue;
    const segKey = `${edge.wayId}:${edge.segmentIndex}`;
    addArm(edge.from, segKey, edge.points[0], edge.points[1]);
    addArm(edge.to, segKey, edge.points.at(-1), edge.points[edge.points.length - 2]);
  }

  // Group marking endpoints attached to nodes
  const endpointsByNode = new Map();
  const pushEndpoint = (nodeId, entry) => {
    if (!nodeId) return;
    if (!endpointsByNode.has(nodeId)) endpointsByNode.set(nodeId, []);
    endpointsByNode.get(nodeId).push(entry);
  };
  for (const line of rawLines) {
    if (line.points.length < 2) continue;
    const [tx0, tz0] = tangentAt(line.points, 0);
    const [tx1, tz1] = tangentAt(line.points, line.points.length - 1);
    if (line.kind === "center") {
      pushEndpoint(line.from, { line, point: line.points[0], dirAway: [tx0, tz0], sideKey: "center" });
      pushEndpoint(line.to, { line, point: line.points.at(-1), dirAway: [-tx1, -tz1], sideKey: "center" });
    } else if (line.kind === "lane") {
      pushEndpoint(line.from, { line, point: line.points[0], dirAway: [tx0, tz0], role: "start", sideKey: "lane" });
      pushEndpoint(line.to, { line, point: line.points.at(-1), dirAway: [-tx1, -tz1], role: "end", sideKey: "lane" });
    } else if (line.kind === "edge") {
      pushEndpoint(line.from, { line, point: line.points[0], dirAway: [tx0, tz0], sideKey: line.side ?? "edge" });
      pushEndpoint(line.to, { line, point: line.points.at(-1), dirAway: [-tx1, -tz1], sideKey: line.side ?? "edge" });
    }
  }

  const continuationNodes = new Set();
  const bridges = [];
  let bridgeSeq = 0;
  for (const [nodeId, arms] of armsByNode) {
    if (arms.size !== 2 || allArmsByNode.get(nodeId)?.size !== 2) continue;
    if (signalNodes.has(nodeId) || stopNodes.has(nodeId) || markedJunctionNodes.has(nodeId)) continue;
    const [tA, tB] = [...arms.values()];
    if (tA[0] * tB[0] + tA[1] * tB[1] > -0.85) continue;
    continuationNodes.add(nodeId);

    const endpoints = endpointsByNode.get(nodeId) ?? [];
    const used = new Set();
    for (let i = 0; i < endpoints.length; i++) {
      if (used.has(i)) continue;
      const a = endpoints[i];
      let bestJ = -1;
      let bestDist = Infinity;
      for (let j = i + 1; j < endpoints.length; j++) {
        if (used.has(j)) continue;
        const b = endpoints[j];
        if (a.line.kind !== b.line.kind) continue;
        if (`${a.line.wayId}:${a.line.segmentIndex}` === `${b.line.wayId}:${b.line.segmentIndex}`) continue;
        const armDot = a.dirAway[0] * b.dirAway[0] + a.dirAway[1] * b.dirAway[1];
        if (armDot > -0.85) continue;
        if (a.line.kind === "lane" && a.role === b.role) continue;

        const d = xzDist(a.point, b.point);
        if (d < 0.05 || d > 20.0) continue;

        const vx = b.point[0] - a.point[0];
        const vz = b.point[2] - a.point[2];
        const ux = vx / d;
        const uz = vz / d;
        // Chord from a to b must continue cleanly opposite a.dirAway and along b.dirAway
        if (-(ux * a.dirAway[0] + uz * a.dirAway[1]) <= 0.85) continue;
        if (ux * b.dirAway[0] + uz * b.dirAway[1] <= 0.85) continue;

        const avgX = b.dirAway[0] - a.dirAway[0];
        const avgZ = b.dirAway[1] - a.dirAway[1];
        const avgLen = Math.hypot(avgX, avgZ) || 1;
        const ax = avgX / avgLen;
        const az = avgZ / avgLen;
        const latErr = Math.abs(-vx * az + vz * ax);
        const maxLat = a.line.kind === "edge" ? 0.9 : a.line.kind === "lane" ? 1.5 : 1.5;
        if (latErr > maxLat) continue;

        if (d < bestDist) {
          bestDist = d;
          bestJ = j;
        }
      }
      if (bestJ < 0) continue;
      used.add(i);
      used.add(bestJ);
      const b = endpoints[bestJ];
      const steps = Math.max(1, Math.ceil(bestDist / 2.0));
      const pts = [];
      const startPt = (a.line.kind === "lane" && a.role === "start") ? b.point : a.point;
      const endPt = (a.line.kind === "lane" && a.role === "start") ? a.point : b.point;
      for (let s = 0; s <= steps; s++) {
        const u = s / steps;
        pts.push([
          startPt[0] + (endPt[0] - startPt[0]) * u,
          startPt[1] + (endPt[1] - startPt[1]) * u,
          startPt[2] + (endPt[2] - startPt[2]) * u,
        ]);
      }
      bridges.push({
        id: `bridge-${a.line.kind}-${bridgeSeq++}`,
        kind: a.line.kind,
        style: a.line.style,
        from: nodeId,
        to: nodeId,
        wayId: a.line.wayId,
        segmentIndex: a.line.segmentIndex,
        isBridge: true,
        points: pts,
      });
    }
  }
  return { bridges, continuationNodes };
}

/**
 * Build unified World road lane markings from `trafficGraph.edges` and `roadOverlays`.
 *
 * @param {object} trafficGraph
 * @param {object} roadOverlays
 * @param {{ surfaceExtent?: Function|null, laneWidth?: number }} [options]
 * @returns {Array<{ id: string, kind: "center"|"lane"|"edge", style: "solid"|"dashed", from: string, to: string, wayId: string|number, segmentIndex: number, points: number[][] }>}
 */
export function buildRoadLaneMarkings(trafficGraph, roadOverlays = {}, options = {}) {
  const { surfaceExtent = null, surfaceYAt = null, laneWidth = 3.15 } = options;
  const eligibleEdges = (trafficGraph?.edges ?? []).filter((edge) =>
    !edge.busOnly
    && !edge.insideSignalJunction
    && !SKIP_HIGHWAYS.has(edge.highway)
    && Array.isArray(edge.points)
    && edge.points.length >= 2,
  );

  const bySegment = new Map();
  for (const edge of eligibleEdges) {
    const key = `${edge.wayId}:${edge.segmentIndex}`;
    if (!bySegment.has(key)) bySegment.set(key, { forward: [], reverse: [], edge });
    const entry = bySegment.get(key);
    if (edge.direction >= 0) entry.forward.push(edge);
    else entry.reverse.push(edge);
  }

  // Adjacent carriageways can have separate OSM nodes even where a
  // median tapers to zero. Index the lane segments at their actual height.
  const nearbyLanes = new Map();
  for (const edge of eligibleEdges) {
    for (let i = 1; i < edge.points.length; i++) {
      const a = edge.points[i - 1], b = edge.points[i];
      const cell = v => Math.floor(v / 10);
      for (let x = cell(Math.min(a[0], b[0]) - 1.3); x <= cell(Math.max(a[0], b[0]) + 1.3); x++) {
        for (let z = cell(Math.min(a[2], b[2]) - 1.3); z <= cell(Math.max(a[2], b[2]) + 1.3); z++) {
          const key = x + "," + z;
          if (!nearbyLanes.has(key)) nearbyLanes.set(key, []);
          nearbyLanes.get(key).push([a, b]);
        }
      }
    }
  }
  const rawLines = [];
  for (const [segKey, { forward, reverse, edge: sampleEdge }] of bySegment) {
    forward.sort((a, b) => a.lane - b.lane);
    reverse.sort((a, b) => a.lane - b.lane);
    const isMarkedRoad = (Number(sampleEdge.roadWidth) || 0) >= 5.5
      || forward.length >= 2
      || reverse.length >= 2
      || ARTERIAL_HIGHWAYS.has(sampleEdge.highway);

    if (isMarkedRoad && forward.length > 0 && reverse.length > 0) {
      const f0 = forward[0];
      const r0 = reverse[0];
      const r0Rev = [...r0.points].reverse();
      const centerPts = pairMidline(f0.points, r0Rev, 2.0, surfaceYAt);
      const midF = f0.points[f0.points.length >> 1];
      const midR = r0Rev[r0Rev.length >> 1];
      const gap = xzDist(midF, midR);
      if (gap >= 1.8 && gap <= 7.0 && centerPts.length >= 2) {
        rawLines.push({
          id: `center:${segKey}`,
          kind: "center",
          style: "solid",
          from: f0.from,
          to: f0.to,
          wayId: f0.wayId,
          segmentIndex: f0.segmentIndex,
          points: centerPts,
        });
      }
    }

    for (const [dirTag, dirEdges] of [["f", forward], ["r", reverse]]) {
      if (dirEdges.length < 2) continue;
      const distinct = selectDistinctLanes(dirEdges, 2.0);
      for (let i = 0; i < distinct.length - 1; i++) {
        const ea = distinct[i];
        const eb = distinct[i + 1];
        const divPts = pairMidline(ea.points, eb.points, 2.0, surfaceYAt);
        if (divPts.length >= 2) {
          rawLines.push({
            id: `lane:${segKey}:${dirTag}:${ea.lane}-${eb.lane}`,
            kind: "lane",
            style: "dashed",
            from: ea.from,
            to: ea.to,
            wayId: ea.wayId,
            segmentIndex: ea.segmentIndex,
            direction: ea.direction,
            adjacentLanes: [ea.points, eb.points],
            points: divPts,
          });
        }
      }
    }

    if (isMarkedRoad) {
      const allSegEdges = [...forward, ...reverse];
      if (forward.length > 0) {
        const outerF = forward.at(-1);
        const runs = buildEdgeLineRuns({
          outerEdge: outerF,
          sameSegEdges: allSegEdges,
          outwardSign: 1,
          surfaceExtent,
          laneWidth,
          fromNode: outerF.from,
          toNode: outerF.to,
        });
        runs.forEach((run, runIdx) => {
          rawLines.push({
            id: `edge:${segKey}:f:${runIdx}`,
            kind: "edge",
            style: "solid",
            from: run.from,
            to: run.to,
            wayId: outerF.wayId,
            segmentIndex: outerF.segmentIndex,
            side: "left",
            points: run.points,
          });
        });
      }
      if (reverse.length > 0) {
        const outerR = reverse.at(-1);
        const runs = buildEdgeLineRuns({
          outerEdge: outerR,
          sameSegEdges: allSegEdges,
          outwardSign: 1,
          surfaceExtent,
          laneWidth,
          fromNode: outerR.from,
          toNode: outerR.to,
        });
        runs.forEach((run, runIdx) => {
          rawLines.push({
            id: `edge:${segKey}:r:${runIdx}`,
            kind: "edge",
            style: "solid",
            from: run.from,
            to: run.to,
            wayId: outerR.wayId,
            segmentIndex: outerR.segmentIndex,
            side: "left",
            points: run.points,
          });
        });
      } else if (forward.length > 0) {
        // Oneway carriageway: also mark right edge outside lane 0
        const innerF = forward[0];
        const runs = buildEdgeLineRuns({
          outerEdge: innerF,
          sameSegEdges: allSegEdges,
          outwardSign: -1,
          surfaceExtent,
          laneWidth,
          fromNode: innerF.from,
          toNode: innerF.to,
        });
        runs.forEach((run, runIdx) => {
          rawLines.push({
            id: `edge:${segKey}:owR:${runIdx}`,
            kind: "edge",
            style: "solid",
            from: run.from,
            to: run.to,
            wayId: innerF.wayId,
            segmentIndex: innerF.segmentIndex,
            side: "right",
            points: run.points,
          });
        });
      }
    }
  }

  const { bridges, continuationNodes } = bridgeContinuationNodes(rawLines, eligibleEdges, trafficGraph, roadOverlays);
  const allLines = [...rawLines, ...bridges];

  const nodeById = new Map((trafficGraph?.nodes ?? []).map((n) => [n.id, n]));
  const nodeSegs = new Map();
  const nodeMaxTrim = new Map();
  for (const edge of eligibleEdges) {
    const segKey = `${edge.wayId}:${edge.segmentIndex}`;
    for (const [nid, pt] of [[edge.from, edge.points[0]], [edge.to, edge.points.at(-1)]]) {
      const node = nodeById.get(nid);
      if (!node?.point) continue;
      if (!nodeSegs.has(nid)) nodeSegs.set(nid, new Set());
      nodeSegs.get(nid).add(segKey);
      const d = Math.hypot(pt[0] - node.point[0], pt[2] - node.point[1]);
      if (d <= 14 && d > (nodeMaxTrim.get(nid) ?? 0)) nodeMaxTrim.set(nid, d);
    }
  }
  const edgeTrimRadiusByNode = new Map();
  for (const [nodeId, segSet] of nodeSegs) {
    if (segSet.size < 3 || continuationNodes.has(nodeId)) continue;
    const maxDist = nodeMaxTrim.get(nodeId) ?? 0;
    // Leave room for the rear overhang at offset, multi-arm junctions.
    const overhang = segSet.size >= 4 ? 3.5 : 1.5;
    if (maxDist > 0) edgeTrimRadiusByNode.set(nodeId, Math.min(14, maxDist + overhang));
  }

  const signalClipByNode = new Map();
  for (const node of trafficGraph?.nodes ?? []) {
    if (!node.signal || !node.point) continue;
    const ys = [];
    for (const edge of eligibleEdges) {
      if (edge.from === node.id) ys.push(edge.points[0][1]);
      else if (edge.to === node.id) ys.push(edge.points.at(-1)[1]);
    }
    if (!ys.length) continue;
    const avgY = ys.reduce((a, b) => a + b, 0) / ys.length;
    signalClipByNode.set(node.id, {
      x: node.point[0],
      y: avgY,
      z: node.point[1],
      radius: 9.0,
      edgeRadius: 11.6,
    });
  }

  const crossArmsByNode = new Map();
  for (const edge of eligibleEdges) {
    const rw = Number(edge.roadWidth) || 0;
    if (rw < 6 || (edge.points?.length ?? 0) < 2) continue;
    for (const [nid, a, b] of [
      [edge.from, edge.points[0], edge.points[1]],
      [edge.to, edge.points.at(-2), edge.points.at(-1)],
    ]) {
      const node = nodeById.get(nid);
      if (!node?.point || continuationNodes.has(nid)) continue;
      const dx = b[0] - a[0], dz = b[2] - a[2], len = Math.hypot(dx, dz);
      if (len < 1e-3) continue;
      if (!crossArmsByNode.has(nid)) crossArmsByNode.set(nid, []);
      crossArmsByNode.get(nid).push({
        wayId: edge.wayId,
        nx0: node.point[0],
        nz0: node.point[1],
        y: nid === edge.from ? a[1] : b[1],
        tx: dx / len,
        tz: dz / len,
        halfW: rw * 0.5 + 0.35,
      });
    }
  }

  const edgesById = new Map((trafficGraph?.edges ?? []).map((e) => [e.id, e]));
  const clipState = {
    nearbyLanes,
    crosswalkBoxes: buildCrosswalkOBBs(roadOverlays.crosswalks, 0.35),
    islandPolys: buildIslandPolys(roadOverlays.channelizingIslands, 0.25),
    medianQuads: buildMedianQuads(roadOverlays.medians, 0.15),
    junctionsByNode: new Map((roadOverlays.junctionMarkings ?? []).map((jm) => [jm.node, jm])),
    signalClipByNode,
    edgeTrimRadiusByNode,
    crossArmsByNode,
    connectorsByNode: buildConnectorsByNode(trafficGraph?.connectors),
    continuationNodes,
    stopBySegNode: buildStopLineLookup(roadOverlays.stopLines, edgesById),
  };

  const out = [];
  for (const line of allLines) {
    let pts = line.points;
    if (!line.isBridge && (line.kind === "center" || line.kind === "lane")) {
      const segPrefix = `${line.wayId}:${line.segmentIndex}:`;
      const endStop = clipState.stopBySegNode.get(`${segPrefix}${line.to}`)?.[0];
      if (endStop) pts = applyStopLineTrimOrExtend(line, endStop, clipState);
      const startStop = clipState.stopBySegNode.get(`${segPrefix}${line.from}`)?.[0];
      if (startStop) pts = applyStopLineTrimOrExtend({ ...line, points: pts }, startStop, clipState);
    }

    const dense = resamplePolyline(pts, 1.0);
    let current = [];
    let partIdx = 0;
    const flushClipped = () => {
      if (current.length >= 2) {
        const cum = polylineCum(current);
        // A fragment between the junction cut and the first zebra would
        // paint an isolated stripe across a turning vehicle's path.
        const atMouth = [line.from, line.to].some(id => {
          const j = clipState.junctionsByNode.get(id);
          return j && current.some(p => xzDist(p, j.point) < j.radius + 9);
        });
        if (cum.at(-1) >= (atMouth && !line.isBridge ? 6 : 1.2)) {
          const simplified = simplifyLinearPoints(current, 0.012).map(roundPoint);
          if (simplified.length >= 2) {
            out.push({
              id: partIdx === 0 ? line.id : `${line.id}:p${partIdx}`,
              kind: line.kind,
              style: line.style,
              from: line.from,
              to: line.to,
              wayId: line.wayId,
              segmentIndex: line.segmentIndex,
              points: simplified,
            });
            partIdx++;
          }
        }
      }
      current = [];
    };

    for (const pt of dense) {
      if (pointHitsClipZone(pt, line.kind, line, clipState)) {
        flushClipped();
      } else {
        current.push(pt);
      }
    }
    flushClipped();
  }

  return out;
}

// Priority is established on the untrimmed OSM arms. Their coordinates may
// differ from the fitted lanes by more than a metre. Join only the unpainted
// gap between the two matching World stripes, never redraw the approaches.
export function junctionPaint(junctions, lines) {
  const byNode = new Map();
  for (const line of lines) {
    if (line.kind === "edge") continue;
    for (const node of [line.from, line.to]) {
      if (!byNode.has(node)) byNode.set(node, []);
      byNode.get(node).push(line);
    }
  }
  const result = [];
  for (const junction of junctions) {
    const candidates = byNode.get(junction.node) ?? [];
    const used = new Set();
    for (const marking of junction.markings) {
      const { points, kind } = marking;
      if (!lines.length) {
        result.push(marking);
        continue;
      }
      const a = points[0], b = points.at(-1);
      const span = Math.hypot(b[0] - a[0], b[2] - a[2]);
      if (span < 1) continue;
      const tx = (b[0] - a[0]) / span, tz = (b[2] - a[2]) / span;
      const ends = [null, null];
      for (const line of candidates) {
        if (line.kind !== kind || used.has(line)) continue;
        const pts = line.points;
        for (const [p, q] of [[pts[0], pts[1]], [pts.at(-1), pts.at(-2)]]) {
          const dx = q[0] - p[0], dz = q[2] - p[2];
          const dot = dx * tx + dz * tz;
          if (Math.abs(dot) < 0.9 * Math.hypot(dx, dz)) continue;
          const side = dot < 0 ? 0 : 1;
          const ref = side ? b : a;
          const x = p[0] - ref[0], z = p[2] - ref[2];
          const lateral = Math.abs(x * tz - z * tx);
          const along = Math.abs(x * tx + z * tz);
          if (lateral > 2 || along > span / 2 + 1 || Math.abs(p[1] - ref[1]) > 1.5) continue;
          const score = lateral + along * 0.15;
          if (!ends[side] || score < ends[side].score) ends[side] = { p, line, score, dx, dz };
        }
      }
      if (!ends[0] || !ends[1]) continue;
      const [{ p }, { p: q }] = ends;
      const length = Math.hypot(q[0] - p[0], q[2] - p[2]);
      if (length < 0.3 || length > span + 1 ||
          (q[0] - p[0]) * tx + (q[2] - p[2]) * tz < 0.94 * length) continue;
      const [start, end] = ends;
      const cosine = -(start.dx * end.dx + start.dz * end.dz) /
        (Math.hypot(start.dx, start.dz) * Math.hypot(end.dx, end.dz));
      // A chord through a bend cuts across the inside lane.
      if (cosine < 0.94) continue;
      ends.forEach(end => used.add(end.line));
      const steps = Math.ceil(length);
      result.push({ kind, points: Array.from({ length: steps + 1 }, (_, i) =>
        p.map((v, k) => v + (q[k] - v) * i / steps)) });
    }
  }
  return result;
}
