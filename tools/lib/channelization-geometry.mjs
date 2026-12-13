const METERS_PER_DEG_LAT = 111320;

export function latLonToXZ(latlon, projOrigin) {
  const [lat, lon] = latlon;
  const [oLat, oLon] = projOrigin;
  const mLon = METERS_PER_DEG_LAT * Math.cos((oLat * Math.PI) / 180);
  return [(lon - oLon) * mLon, -(lat - oLat) * METERS_PER_DEG_LAT];
}

export function polygonArea2D(ring) {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    sum += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  return sum / 2;
}

export function pointInPolygon2D(x, z, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i];
    const [xj, zj] = ring[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

export function pointToSegmentDist2D(px, pz, ax, az, bx, bz) {
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz;
  if (len2 <= 1e-12) return Math.hypot(px - ax, pz - az);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / len2));
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

function clipPolygonHalfPlane(poly, nx, nz, limit, keepGreater) {
  if (poly.length < 3) return [];
  const out = [];
  const signed = ([x, z]) => {
    const val = x * nx + z * nz - limit;
    return keepGreater ? val : -val;
  };
  for (let i = 0; i < poly.length; i++) {
    const cur = poly[i];
    const prev = poly[(i + poly.length - 1) % poly.length];
    const dCur = signed(cur);
    const dPrev = signed(prev);
    const inCur = dCur >= -1e-6;
    const inPrev = dPrev >= -1e-6;
    if (inCur !== inPrev) {
      const denom = dPrev - dCur;
      const t = Math.abs(denom) > 1e-12 ? dPrev / denom : 0.5;
      out.push([
        prev[0] + (cur[0] - prev[0]) * t,
        prev[1] + (cur[1] - prev[1]) * t,
      ]);
    }
    if (inCur) out.push(cur);
  }
  return out;
}

function ensureCCW2D(ring) {
  const clean = [];
  for (const pt of ring) {
    if (!clean.length || Math.hypot(pt[0] - clean.at(-1)[0], pt[1] - clean.at(-1)[1]) > 1e-4) {
      clean.push([Number(pt[0]), Number(pt[1])]);
    }
  }
  if (clean.length >= 2 && Math.hypot(clean[0][0] - clean.at(-1)[0], clean[0][1] - clean.at(-1)[1]) <= 1e-4) {
    clean.pop();
  }
  if (clean.length < 3) return clean;
  // In XZ plane, signed area > 0 means CCW in (x, z); inward left-hand normal for CCW edge (dx, dz) is (-dz, dx).
  return polygonArea2D(clean) >= 0 ? clean : [...clean].reverse();
}

function liftXZ(x, z, surfaceYAt) {
  return [+x.toFixed(3), +surfaceYAt(x, z).toFixed(3), +z.toFixed(3)];
}

/**
 * Compile a 2D channelizing island polygon into 3D outline quads and clipped diagonal zebra stripes.
 */
export function buildZebraIslandGeometry({
  id,
  kind = "zebra-island",
  node = null,
  polygonXZ,
  outlineWidth = 0.18,
  stripeWidth = 0.45,
  stripePitch = 1.25,
  stripeAngleDeg = 40,
  surfaceYAt,
}) {
  const ccw = ensureCCW2D(polygonXZ);
  if (ccw.length < 3) return null;

  const n = ccw.length;
  const edgeNormals = ccw.map((a, i) => {
    const b = ccw[(i + 1) % n];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz) || 1;
    // Left-hand normal (-dz, dx) points inward for positive polygonArea2D.
    return [-dz / len, dx / len];
  });

  const innerRing = ccw.map((pt, i) => {
    const nPrev = edgeNormals[(i + n - 1) % n];
    const nCurr = edgeNormals[i];
    const mx = nPrev[0] + nCurr[0];
    const mz = nPrev[1] + nCurr[1];
    const mLen2 = mx * mx + mz * mz;
    if (mLen2 < 1e-4) {
      return [pt[0] + nCurr[0] * outlineWidth, pt[1] + nCurr[1] * outlineWidth];
    }
    const denom = mx * nCurr[0] + mz * nCurr[1];
    const scale = Math.abs(denom) > 0.25 ? Math.min(outlineWidth * 2.5, outlineWidth / denom) : outlineWidth;
    return [pt[0] + mx * scale, pt[1] + mz * scale];
  });

  const outlineQuads = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    outlineQuads.push([
      liftXZ(ccw[i][0], ccw[i][1], surfaceYAt),
      liftXZ(ccw[j][0], ccw[j][1], surfaceYAt),
      liftXZ(innerRing[j][0], innerRing[j][1], surfaceYAt),
      liftXZ(innerRing[i][0], innerRing[i][1], surfaceYAt),
    ]);
  }

  const rad = (stripeAngleDeg * Math.PI) / 180;
  const vx = -Math.sin(rad);
  const vz = Math.cos(rad);
  let vMin = Infinity;
  let vMax = -Infinity;
  for (const [x, z] of ccw) {
    const p = x * vx + z * vz;
    if (p < vMin) vMin = p;
    if (p > vMax) vMax = p;
  }

  const stripes = [];
  const halfW = stripeWidth * 0.5;
  const startV = Math.floor(vMin / stripePitch) * stripePitch;
  for (let centerV = startV; centerV <= vMax + stripePitch; centerV += stripePitch) {
    let clipped = clipPolygonHalfPlane(ccw, vx, vz, centerV - halfW, true);
    clipped = clipPolygonHalfPlane(clipped, vx, vz, centerV + halfW, false);
    if (clipped.length >= 3 && Math.abs(polygonArea2D(clipped)) > 0.02) {
      stripes.push(clipped.map(([x, z]) => liftXZ(x, z, surfaceYAt)));
    }
  }

  return {
    id,
    kind,
    ...(node ? { node } : {}),
    polygon: ccw.map(([x, z]) => liftXZ(x, z, surfaceYAt)),
    outlineQuads,
    stripes,
  };
}

/**
 * Build a multi-point piecewise cubic Hermite polyline connector passing smoothly through viaPointsXZ.
 */
export function buildGuidedConnectorPolyline({
  start,
  end,
  inVector,
  outVector,
  viaPointsXZ = [],
  surfaceYAt,
  samplesPerSpan = 8,
}) {
  const waypoints = [
    [start[0], start[2]],
    ...viaPointsXZ.map(([x, z]) => [Number(x), Number(z)]),
    [end[0], end[2]],
  ];
  const tangents = waypoints.map((pt, idx) => {
    if (idx === 0) return inVector;
    if (idx === waypoints.length - 1) return outVector;
    const prev = waypoints[idx - 1];
    const next = waypoints[idx + 1];
    const dx = next[0] - prev[0];
    const dz = next[1] - prev[1];
    const len = Math.hypot(dx, dz) || 1;
    return [dx / len, dz / len];
  });

  const out = [];
  const spans = waypoints.length - 1;
  const steps = Math.max(4, samplesPerSpan);
  for (let s = 0; s < spans; s++) {
    const p0 = waypoints[s];
    const p1 = waypoints[s + 1];
    const chord = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    const scale = Math.max(0.4, chord * 0.85);
    const m0 = [tangents[s][0] * scale, tangents[s][1] * scale];
    const m1 = [tangents[s + 1][0] * scale, tangents[s + 1][1] * scale];
    for (let i = 0; i < steps; i++) {
      if (s > 0 && i === 0) continue;
      const t = i / steps;
      const t2 = t * t;
      const t3 = t2 * t;
      const h00 = 2 * t3 - 3 * t2 + 1;
      const h10 = t3 - 2 * t2 + t;
      const h01 = -2 * t3 + 3 * t2;
      const h11 = t3 - t2;
      const x = h00 * p0[0] + h10 * m0[0] + h01 * p1[0] + h11 * m1[0];
      const z = h00 * p0[1] + h10 * m0[1] + h01 * p1[1] + h11 * m1[1];
      if (s === 0 && i === 0) {
        out.push([...start]);
      } else {
        out.push(liftXZ(x, z, surfaceYAt));
      }
    }
  }
  out.push([...end]);
  return out;
}

/**
 * Verify that a 2D polyline swept by halfWidthM clears a 2D polygon.
 */
export function polylineClearOfPolygon(pointsXZ, polygonXZ, halfWidthM = 1.15) {
  if (!pointsXZ?.length || !polygonXZ || polygonXZ.length < 3) {
    return { clear: true, minDistance: Infinity, worstPoint: null };
  }
  let minDistance = Infinity;
  let worstPoint = null;
  const checkPt = (x, z) => {
    if (pointInPolygon2D(x, z, polygonXZ)) {
      minDistance = 0;
      worstPoint = [x, z];
      return true;
    }
    for (let i = 0; i < polygonXZ.length; i++) {
      const a = polygonXZ[i];
      const b = polygonXZ[(i + 1) % polygonXZ.length];
      const d = pointToSegmentDist2D(x, z, a[0], a[1], b[0], b[1]);
      if (d < minDistance) {
        minDistance = d;
        worstPoint = [x, z];
      }
    }
    return minDistance < halfWidthM;
  };

  for (let i = 0; i < pointsXZ.length; i++) {
    const a = pointsXZ[i];
    if (checkPt(a[0], a[1]) && minDistance === 0) {
      return { clear: false, minDistance: 0, worstPoint };
    }
    if (i + 1 < pointsXZ.length) {
      const b = pointsXZ[i + 1];
      const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const steps = Math.max(1, Math.ceil(segLen / 0.5));
      for (let k = 1; k < steps; k++) {
        const t = k / steps;
        if (checkPt(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t) && minDistance === 0) {
          return { clear: false, minDistance: 0, worstPoint };
        }
      }
    }
  }
  return {
    clear: minDistance >= halfWidthM,
    minDistance,
    worstPoint,
  };
}

function wayCumDistancesLocal(points) {
  const cum = [0];
  for (let i = 1; i < points.length; i++) {
    cum.push(cum.at(-1) + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]));
  }
  return cum;
}

function sampleWayPose(points, cum, offsetM) {
  const total = cum.at(-1) || 0;
  const s = Math.max(0, Math.min(total, offsetM));
  let idx = 0;
  while (idx < cum.length - 2 && cum[idx + 1] < s) idx++;
  const segLen = Math.max(1e-6, cum[idx + 1] - cum[idx]);
  const t = (s - cum[idx]) / segLen;
  const a = points[idx];
  const b = points[Math.min(points.length - 1, idx + 1)];
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const len = Math.hypot(dx, dz) || 1;
  const tx = dx / len;
  const tz = dz / len;
  return { x: a[0] + dx * t, z: a[1] + dz * t, tx, tz, nx: -tz, nz: tx };
}

/**
 * Build convex 3D pavement directional arrow polygons aligned to a lane frame.
 * Local coordinates: side (+right/-left of travel), along (+forward along travel).
 */
export function buildPavementArrowGeometry({
  id,
  type = "straight",
  wayId = null,
  centerXZ,
  forwardXZ,
  surfaceYAt,
  scale = 1.0,
}) {
  const [cx, cz] = centerXZ;
  const fLen = Math.hypot(forwardXZ[0], forwardXZ[1]) || 1;
  const tx = forwardXZ[0] / fLen;
  const tz = forwardXZ[1] / fLen;
  // Right-hand side perpendicular to forwardXZ in XZ (matches nx=-tz, nz=tx).
  const rx = -tz;
  const rz = tx;
  const to3D = (side, along) => {
    const x = cx + rx * side * scale + tx * along * scale;
    const z = cz + rz * side * scale + tz * along * scale;
    return liftXZ(x, z, surfaceYAt);
  };
  const rect = (s0, s1, a0, a1) => [
    to3D(s0, a0),
    to3D(s1, a0),
    to3D(s1, a1),
    to3D(s0, a1),
  ];
  const makeBranch = (sign) => {
    const sOut = sign * 0.85;
    const sTip = sign * 1.15;
    const aStart = 0.05;
    const aEnd = 1.15;
    const stemQuad = [
      to3D(sign * 0.14, aStart - 0.16),
      to3D(sign * 0.14, aStart + 0.24),
      to3D(sign * 0.56, aEnd + 0.15),
      to3D(sign * 0.56, aEnd - 0.25),
    ];
    const ux = sign * 0.72;
    const uz = 0.69;
    const px = -uz;
    const pz = ux;
    const hx = sign * 0.50;
    const hz = 1.05;
    const head = [
      to3D(hx + px * 0.52, hz + pz * 0.52),
      to3D(hx - px * 0.52, hz - pz * 0.52),
      to3D(sTip, aEnd + 0.48),
    ];
    return [stemQuad, head];
  };

  const polygons = [];
  if (type === "straight") {
    polygons.push(rect(-0.18, 0.18, -2.1, 0.9));
    polygons.push([to3D(-0.62, 0.85), to3D(0.62, 0.85), to3D(0, 2.2)]);
  } else if (type === "left" || type === "right") {
    const sign = type === "right" ? 1 : -1;
    polygons.push(rect(-0.18, 0.18, -2.0, 0.25));
    polygons.push(...makeBranch(sign));
  } else if (type === "straight-left" || type === "straight-right") {
    const sign = type === "straight-right" ? 1 : -1;
    polygons.push(rect(-0.18, 0.18, -2.1, 0.9));
    polygons.push([to3D(-0.56, 0.85), to3D(0.56, 0.85), to3D(0, 2.15)]);
    polygons.push(...makeBranch(sign));
  }
  return { id, type, ...(wayId != null ? { wayId: Number(wayId) } : {}), polygons };
}

/**
 * Compile configured PAVEMENT_ARROWS entries onto lane centers and ground elevations.
 */
export function compilePavementArrows(
  specs = [],
  osmRoadsById,
  trafficGraphEdges = [],
  surfaceYAt,
) {
  const out = [];
  for (const spec of specs ?? []) {
    if (!spec?.wayId) continue;
    const way = osmRoadsById.get(Number(spec.wayId));
    if (!way?.points?.length || way.points.length < 2) continue;
    const cum = wayCumDistancesLocal(way.points);
    const total = cum.at(-1);
    const offsetM = Math.max(1, Math.min(total - 1, Number(spec.offsetM) || 0));
    const pose = sampleWayPose(way.points, cum, offsetM);
    const dir = Number(spec.direction) < 0 ? -1 : 1;
    const fwd = [pose.tx * dir, pose.tz * dir];
    const laneIdx = Math.max(0, Number(spec.laneIndex) || 0);

    // Prefer exact compiled edge geometry if present near offsetM for accurate lane centering.
    let bestPt = null;
    let bestD = Infinity;
    for (const edge of trafficGraphEdges) {
      if (Number(edge.wayId) !== Number(spec.wayId)) continue;
      if (Number(edge.direction) !== dir || Number(edge.lane) !== laneIdx) continue;
      const pts = edge.points ?? [];
      for (let i = 0; i < pts.length - 1; i++) {
        const x0 = pts[i][0];
        const z0 = pts[i][2];
        const x1 = pts[i + 1][0];
        const z1 = pts[i + 1][2];
        const dx = x1 - x0;
        const dz = z1 - z0;
        const len2 = dx * dx + dz * dz;
        const t = len2 > 1e-9 ? Math.max(0, Math.min(1, ((pose.x - x0) * dx + (pose.z - z0) * dz) / len2)) : 0;
        const px = x0 + dx * t;
        const pz = z0 + dz * t;
        const d = Math.hypot(px - pose.x, pz - pose.z);
        if (d < bestD) {
          bestD = d;
          bestPt = [px, pz];
        }
      }
    }
    const centerXZ = bestPt && bestD < 12
      ? bestPt
      : [
          pose.x + pose.nx * dir * (spec.lateralOffsetM ?? (dir > 0 ? -(1.6 + laneIdx * 3.15) : (1.6 + laneIdx * 3.15))),
          pose.z + pose.nz * dir * (spec.lateralOffsetM ?? (dir > 0 ? -(1.6 + laneIdx * 3.15) : (1.6 + laneIdx * 3.15))),
        ];
    const arrow = buildPavementArrowGeometry({
      id: spec.id,
      type: spec.type ?? "straight",
      wayId: spec.wayId,
      centerXZ,
      forwardXZ: fwd,
      surfaceYAt,
      scale: Number(spec.scale) || 1.0,
    });
    if (arrow.polygons.length) out.push(arrow);
  }
  return out;
}
