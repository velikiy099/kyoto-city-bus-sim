const ASPHALT_KINDS = new Set(["road", "lane", "intersection"]);

function cleanPolygon2D(points) {
  if (!Array.isArray(points) || points.length < 3) return null;
  const cleaned = [];
  for (const pt of points) {
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const x = pt[0];
    const z = pt.length >= 3 ? pt[2] : pt[1];
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    const prev = cleaned.at(-1);
    if (prev && Math.hypot(x - prev[0], z - prev[1]) < 1e-4) continue;
    cleaned.push([x, z]);
  }
  if (cleaned.length >= 2 && Math.hypot(cleaned[0][0] - cleaned.at(-1)[0], cleaned[0][1] - cleaned.at(-1)[1]) < 1e-4) {
    cleaned.pop();
  }
  return cleaned.length >= 3 ? cleaned : null;
}

function extractQuadPolygonsFromRows(rows) {
  if (!Array.isArray(rows) || rows.length < 2) return [];
  const polys = [];
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1];
    const curr = rows[i];
    if (!prev || !curr || prev.length < 2 || curr.length < 2) continue;
    const [a0, a1] = prev;
    const [b0, b1] = curr;
    const poly = cleanPolygon2D([
      [a0[0], a0[2]],
      [a1[0], a1[2]],
      [b1[0], b1[2]],
      [b0[0], b0[2]],
    ]);
    if (poly) polys.push(poly);
  }
  return polys;
}

function pointInPolygon(x, z, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, zi] = pts[i];
    const [xj, zj] = pts[j];
    const intersects = zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi || 1e-9) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function distSqPointToSegment(x, z, ax, az, bx, bz) {
  const vx = bx - ax;
  const vz = bz - az;
  const l2 = vx * vx + vz * vz;
  if (l2 < 1e-12) {
    const dx = x - ax;
    const dz = z - az;
    return dx * dx + dz * dz;
  }
  const t = Math.max(0, Math.min(1, ((x - ax) * vx + (z - az) * vz) / l2));
  const dx = x - (ax + vx * t);
  const dz = z - (az + vz * t);
  return dx * dx + dz * dz;
}

/**
 * Spatial index over all world polygons rendered with asphalt surfaces:
 * PLATEAU transportation polygons (`road`, `lane`, `intersection`), compiled
 * driving-network surface patches, Nijo Station rotary, and landmark bus lots.
 */
export function createAsphaltSurfaceIndex({
  roadFeatures = [],
  drivingNetwork = null,
  extraPolygons = [],
  cellSize = 40,
} = {}) {
  const entries = [];
  const grid = new Map();

  const addPolygon = (rawPoly) => {
    const pts = cleanPolygon2D(rawPoly);
    if (!pts) return;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const [x, z] of pts) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    const entry = { pts, minX, maxX, minZ, maxZ };
    entries.push(entry);
    const ix0 = Math.floor(minX / cellSize);
    const ix1 = Math.floor(maxX / cellSize);
    const iz0 = Math.floor(minZ / cellSize);
    const iz1 = Math.floor(maxZ / cellSize);
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        const key = `${ix}:${iz}`;
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        bucket.push(entry);
      }
    }
  };

  for (const feature of roadFeatures ?? []) {
    if (!ASPHALT_KINDS.has(feature?.kind ?? "road")) continue;
    addPolygon(feature?.polygon);
  }
  for (const patch of drivingNetwork?.surfacePatches ?? []) {
    for (const poly of extractQuadPolygonsFromRows(patch?.rows)) {
      addPolygon(poly);
    }
  }
  for (const poly of extractQuadPolygonsFromRows(drivingNetwork?.overlays?.nijoRotary?.road?.rows)) {
    addPolygon(poly);
  }
  for (const poly of extraPolygons ?? []) {
    addPolygon(poly);
  }

  return {
    polygonCount: entries.length,
    contains(x, z, margin = 0) {
      if (!Number.isFinite(x) || !Number.isFinite(z) || !entries.length) return false;
      const m = Math.max(0, margin);
      const ix0 = Math.floor((x - m) / cellSize);
      const ix1 = Math.floor((x + m) / cellSize);
      const iz0 = Math.floor((z - m) / cellSize);
      const iz1 = Math.floor((z + m) / cellSize);

      let candidates;
      if (ix0 === ix1 && iz0 === iz1) {
        candidates = grid.get(`${ix0}:${iz0}`);
        if (!candidates?.length) return false;
      } else {
        candidates = new Set();
        for (let iz = iz0; iz <= iz1; iz++) {
          for (let ix = ix0; ix <= ix1; ix++) {
            const bucket = grid.get(`${ix}:${iz}`);
            if (!bucket) continue;
            for (const entry of bucket) candidates.add(entry);
          }
        }
        if (!candidates.size) return false;
      }

      for (const entry of candidates) {
        if (x >= entry.minX && x <= entry.maxX && z >= entry.minZ && z <= entry.maxZ) {
          if (pointInPolygon(x, z, entry.pts)) return true;
        }
      }

      if (m > 0) {
        const m2 = m * m;
        for (const entry of candidates) {
          if (
            x < entry.minX - m ||
            x > entry.maxX + m ||
            z < entry.minZ - m ||
            z > entry.maxZ + m
          ) {
            continue;
          }
          const pts = entry.pts;
          for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
            if (distSqPointToSegment(x, z, pts[j][0], pts[j][1], pts[i][0], pts[i][1]) <= m2) {
              return true;
            }
          }
        }
      }

      return false;
    },
  };
}
