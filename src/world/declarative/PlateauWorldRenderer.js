import { junctionPaint } from "../traffic/roadLaneMarkings.js";
import { centerMarkingGaps, junctionMarkingGaps, roadEdgeMarking, roadMarkingGaps, routeBoundaryMarkings, routeBoundaryRows } from "../../route/roadMarkings.js";
import * as THREE from "three";
import { RIVER_TERRAIN_DIP_DEPTH, buildRiverDips, distToPolyline, riverDipDepthAt } from "../riverGeometry.js";
import { createMedianFurnishingsGroup, resolveMedianStyle } from "./medianFurnishings.js";

const DEFAULT_MATERIALS = {
  lowrise: 0xcfc8ba,
  midrise: 0xb9bec1,
  highrise: 0xaab3b9,
  commercial: 0xb9afa2,
  heritage: 0x87634a,
};

function colorValue(value, fallback) {
  if (typeof value === "number") return value;
  if (typeof value === "string") return new THREE.Color(value).getHex();
  return fallback;
}

function polygonCenter(polygon) {
  let x = 0;
  let z = 0;
  for (const point of polygon) {
    x += point[0];
    z += point[2];
  }
  return [x / polygon.length, z / polygon.length];
}

function shiftedPolygon(polygon, heightAt, followSurface = false) {
  if (!heightAt || !polygon?.length) return polygon;
  if (followSurface) {
    return polygon.map(([px, py, pz]) => {
      const target = heightAt(px, pz);
      return [px, Number.isFinite(target) ? target : py, pz];
    });
  }
  const [x, z] = polygonCenter(polygon);
  const sourceBase = Math.min(...polygon.map((point) => point[1]));
  const delta = heightAt(x, z) - sourceBase;
  return polygon.map(([px, py, pz]) => [px, py + delta, pz]);
}

function appendSurface(polygon, positions, indices, yOffset = 0) {
  if (!Array.isArray(polygon) || polygon.length < 3) return;
  let nx = 0;
  let ny = 0;
  let nz = 0;
  for (let i = 0; i < polygon.length; i++) {
    const [x1, y1, z1] = polygon[i];
    const [x2, y2, z2] = polygon[(i + 1) % polygon.length];
    nx += (y1 - y2) * (z1 + z2);
    ny += (z1 - z2) * (x1 + x2);
    nz += (x1 - x2) * (y1 + y2);
  }
  const axes = [["x", Math.abs(nx)], ["y", Math.abs(ny)], ["z", Math.abs(nz)]]
    .sort((a, b) => b[1] - a[1])
    .map(([axis]) => axis);
  let faces = [];
  for (const axis of axes) {
    const shape = polygon.map(([x, y, z]) => axis === "x"
      ? new THREE.Vector2(y, z)
      : axis === "y" ? new THREE.Vector2(x, z) : new THREE.Vector2(x, y));
    faces = THREE.ShapeUtils.triangulateShape(shape, []);
    if (faces.length) break;
  }
  if (!faces.length) return;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const [x, y, z] of polygon) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
  }
  const maxPlausibleEdge = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) * 1.01 + 0.05;
  const base = positions.length / 3;
  for (const [x, y, z] of polygon) positions.push(x, y + yOffset, z);
  for (const face of faces) {
    const [a, b, c] = face.map((index) => polygon[index]);
    const edge = Math.max(
      Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]),
      Math.hypot(b[0] - c[0], b[1] - c[1], b[2] - c[2]),
      Math.hypot(c[0] - a[0], c[1] - a[1], c[2] - a[2]),
    );
    if (edge <= maxPlausibleEdge) indices.push(base + face[0], base + face[1], base + face[2]);
  }
}

function surfaceMesh(features, material, heightAt, yOffset = 0, followSurface = false) {
  const positions = [];
  const indices = [];
  for (const feature of features ?? []) {
    const polygon = shiftedPolygon(feature.polygon, heightAt, followSurface);
    appendSurface(polygon, positions, indices, yOffset);
  }
  if (!indices.length) return null;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return new THREE.Mesh(geometry, material);
}

function area2d(polygon) {
  let area = 0;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area * 0.5;
}

function cross2(a, b, p) {
  return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
}

function clipPolygonByEdge(polygon, a, b, keepPositive) {
  if (!polygon.length) return [];
  const inside = (point) => (keepPositive ? cross2(a, b, point) : -cross2(a, b, point)) >= -1e-5;
  const intersection = (from, to) => {
    const fromSide = cross2(a, b, from);
    const toSide = cross2(a, b, to);
    const denominator = fromSide - toSide;
    const t = Math.abs(denominator) < 1e-9 ? 0 : fromSide / denominator;
    return [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t];
  };
  const clipped = [];
  let previous = polygon.at(-1);
  let previousInside = inside(previous);
  for (const current of polygon) {
    const currentInside = inside(current);
    if (currentInside !== previousInside) clipped.push(intersection(previous, current));
    if (currentInside) clipped.push(current);
    previous = current;
    previousInside = currentInside;
  }
  return clipped;
}

function pointInPolygon(point, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    const crosses = yi > point[1] !== yj > point[1]
      && point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi || 1e-9) + xi;
    if (crosses) inside = !inside;
  }
  return inside;
}

function roadFeatureIndex(features, originX, originZ, stepX, stepZ, width, height) {
  const index = new Map();
  const add = (ix, iz, feature) => {
    const key = `${ix}:${iz}`;
    const list = index.get(key) ?? [];
    list.push(feature);
    index.set(key, list);
  };
  for (const feature of features ?? []) {
    const polygon = feature.polygon;
    if (!Array.isArray(polygon) || polygon.length < 3) continue;
    const xs = polygon.map((point) => point[0]);
    const zs = polygon.map((point) => point[2]);
    const ix0 = Math.max(0, Math.floor((Math.min(...xs) - originX) / stepX) - 1);
    const ix1 = Math.min(width - 2, Math.floor((Math.max(...xs) - originX) / stepX) + 1);
    const iz0 = Math.max(0, Math.floor((Math.min(...zs) - originZ) / stepZ) - 1);
    const iz1 = Math.min(height - 2, Math.floor((Math.max(...zs) - originZ) / stepZ) + 1);
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) add(ix, iz, feature);
    }
  }
  return index;
}

function roadSectionAt(routeData, s) {
  for (const section of routeData?.roadSections ?? []) {
    if (s >= (section.from ?? 0) && s < (section.to ?? Infinity)) {
      const lanes = Math.max(1, Number(section.lanes) || 2);
      const defaultWidth = Math.max(4, lanes * 1.6 + 0.8);
      return {
        wL: section.wL ?? defaultWidth,
        wR: section.wR ?? defaultWidth,
      };
    }
  }
  return { wL: 4, wR: 4 };
}

export function structuralRoadZones(path, routeData) {
  if (!path) return [];
  const inputs = [
    ...(routeData?.elevations ?? [])
      .filter((item) => item.profile === "flat-deck" || Number(item.height) > 0)
      .map((item) => ({
        ...item,
        from: Math.max(0, Number(item.from) - (item.profile === "flat-deck" ? 0 : Number(item.approachIn ?? 50))),
        to: Math.min(path.length, Number(item.to) + (item.profile === "flat-deck" ? 0 : Number(item.approachOut ?? 50))),
        reason: "structure",
      })),
  ];
  return inputs.map((item) => {
    const xs = [];
    const zs = [];
    for (let s = item.from; s <= item.to + 0.01; s += 10) {
      const [x, z] = path.getPoint(Math.min(item.to, s));
      xs.push(x);
      zs.push(z);
    }
    const margin = 18;
    return {
      ...item,
      centerS: (item.from + item.to) / 2,
      searchWindow: (item.to - item.from) / 2 + 80,
      minX: Math.min(...xs) - margin,
      maxX: Math.max(...xs) + margin,
      minZ: Math.min(...zs) - margin,
      maxZ: Math.max(...zs) + margin,
    };
  });
}

function polygonBounds(polygon) {
  const xs = polygon.map((point) => point[0]);
  const zs = polygon.map((point) => point[2]);
  return {
    minX: Math.min(...xs),
    maxX: Math.max(...xs),
    minZ: Math.min(...zs),
    maxZ: Math.max(...zs),
  };
}

function boundsOverlap(a, b) {
  return a.maxX >= b.minX && a.minX <= b.maxX && a.maxZ >= b.minZ && a.minZ <= b.maxZ;
}

function triangulatedXZ(polygon) {
  if (!Array.isArray(polygon) || polygon.length < 3) return [];
  const shape = polygon.map(([x, , z]) => new THREE.Vector2(x, z));
  return THREE.ShapeUtils.triangulateShape(shape, []).map((face) =>
    face.map((index) => [polygon[index][0], polygon[index][2]]),
  );
}

/** Split a polygon by one directed edge into the kept and rejected half-planes. */
function splitPolygonByEdge(polygon, a, b, keepPositive) {
  return {
    inside: clipPolygonByEdge(polygon, a, b, keepPositive),
    outside: clipPolygonByEdge(polygon, a, b, !keepPositive),
  };
}

/**
 * Partition a polygon into the part inside a convex clip polygon and the
 * non-overlapping fragments outside it. The outside fragments plus the inside
 * fragment cover the original polygon exactly, so the bridge lane can replace
 * (rather than duplicate) the ground-level PLATEAU surface.
 */
function partitionPolygonByConvex(polygon, clip) {
  const keepPositive = area2d(clip) >= 0;
  let candidates = [polygon];
  const outside = [];
  for (let i = 0; i < clip.length && candidates.length; i++) {
    const next = [];
    const a = clip[i];
    const b = clip[(i + 1) % clip.length];
    for (const candidate of candidates) {
      const split = splitPolygonByEdge(candidate, a, b, keepPositive);
      if (split.outside.length >= 3 && Math.abs(area2d(split.outside)) > 1e-5) {
        outside.push(split.outside);
      }
      if (split.inside.length >= 3 && Math.abs(area2d(split.inside)) > 1e-5) {
        next.push(split.inside);
      }
    }
    candidates = next;
  }
  return { inside: candidates, outside };
}

function appendXZSurface(polygon, positions, indices, heightAt, yOffset = 0) {
  if (!Array.isArray(polygon) || polygon.length < 3) return;
  const faces = THREE.ShapeUtils.triangulateShape(
    polygon.map(([x, z]) => new THREE.Vector2(x, z)),
    [],
  );
  if (!faces.length) return;
  const base = positions.length / 3;
  for (const [x, z] of polygon) positions.push(x, heightAt(x, z) + yOffset, z);
  for (const face of faces) indices.push(base + face[0], base + face[1], base + face[2]);
}

/**
 * Tessellate a ground transportation polygon until its linear triangles track
 * the authoritative PLATEAU terrain sampler.  A PLATEAU road feature often
 * spans several terrain-grid cells; a single large triangle through its
 * vertices otherwise cuts across the grid surface and leaves a visible gap
 * under a vehicle even though both datasets use the same heights.
 */
function appendTerrainConformingXZSurface(polygon, positions, indices, heightAt, yOffset = 0) {
  if (!Array.isArray(polygon) || polygon.length < 3) return;
  const faces = THREE.ShapeUtils.triangulateShape(
    polygon.map(([x, z]) => new THREE.Vector2(x, z)),
    [],
  );
  const addTriangle = (a, b, c, depth = 0) => {
    const ya = heightAt(a[0], a[1]);
    const yb = heightAt(b[0], b[1]);
    const yc = heightAt(c[0], c[1]);
    const center = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3];
    const planarY = (ya + yb + yc) / 3;
    const terrainY = heightAt(center[0], center[1]);
    if (depth < 6 && Math.abs(terrainY - planarY) > 0.01) {
      const ab = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const bc = [(b[0] + c[0]) / 2, (b[1] + c[1]) / 2];
      const ca = [(c[0] + a[0]) / 2, (c[1] + a[1]) / 2];
      addTriangle(a, ab, ca, depth + 1);
      addTriangle(ab, b, bc, depth + 1);
      addTriangle(ca, bc, c, depth + 1);
      addTriangle(ab, bc, ca, depth + 1);
      return;
    }
    const base = positions.length / 3;
    positions.push(a[0], ya + yOffset, a[1], b[0], yb + yOffset, b[1], c[0], yc + yOffset, c[1]);
    indices.push(base, base + 1, base + 2);
  };
  for (const face of faces) addTriangle(polygon[face[0]], polygon[face[1]], polygon[face[2]]);
}

function structuralCorridorQuads(path, routeData, zones, step = 4) {
  const quads = [];
  for (const zone of zones) {
    for (let s = zone.from; s < zone.to; s += step) {
      const s0 = s;
      const s1 = Math.min(zone.to, s + step);
      const [aX, aZ] = path.getPoint(s0);
      const [bX, bZ] = path.getPoint(s1);
      const [taX, taZ] = path.getTangent(s0);
      const [tbX, tbZ] = path.getTangent(s1);
      const aSec = roadSectionAt(routeData, s0);
      const bSec = roadSectionAt(routeData, s1);
      const aNx = -taZ;
      const aNz = taX;
      const bNx = -tbZ;
      const bNz = tbX;
      const polygon = [
        [aX - aNx * aSec.wL, aZ - aNz * aSec.wL],
        [bX - bNx * bSec.wL, bZ - bNz * bSec.wL],
        [bX + bNx * bSec.wR, bZ + bNz * bSec.wR],
        [aX + aNx * aSec.wR, aZ + aNz * aSec.wR],
      ];
      quads.push({
        polygon,
        centerS: (s0 + s1) / 2,
        bounds: {
          minX: Math.min(...polygon.map((point) => point[0])),
          maxX: Math.max(...polygon.map((point) => point[0])),
          minZ: Math.min(...polygon.map((point) => point[1])),
          maxZ: Math.max(...polygon.map((point) => point[1])),
        },
      });
    }
  }
  return quads;
}

function lanePathMarkingMeshes(routeData, routeHeightAtS) {
  const network = routeData?.drivingNetwork;
  const paths = (network?.trafficPaths ?? []).filter((item) => item.role === "main");
  if (!network?.nodes?.length || !paths.length) return [];
  const distances = network.nodes.map((node) => node.s);
  const markingGaps = roadMarkingGaps(network, routeData);
  const boundaryGaps = [...markingGaps, ...junctionMarkingGaps(network, routeHeightAtS)];
  const centerGaps = [...boundaryGaps, ...centerMarkingGaps(network, routeHeightAtS)];
  const edgePaths = [-1, 1].map(side => roadEdgeMarking(network, paths, side));
  const segmentIndex = s => {
    let lo = 0, hi = distances.length - 1;
    const target = Math.max(0, Math.min(distances.at(-1), s));
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (distances[mid] <= target) lo = mid;
      else hi = mid;
    }
    return lo;
  };
  const sample = (item, s) => {
    const target = Math.max(0, Math.min(distances.at(-1), s));
    const lo = segmentIndex(target), hi = lo + 1;
    if (item.active && (!item.active[lo] || !item.active[hi])) return null;
    const t = (target - distances[lo]) / Math.max(1e-6, distances[hi] - distances[lo]);
    const a = item.points[lo], b = item.points[hi];
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  };
  const groups = new Map();
  const pushStripSample = (target, rowActive, x, y, z, nx, nz, halfWidth) => {
    const base = target.positions.length / 3;
    target.positions.push(x - nx * halfWidth, y, z - nz * halfWidth);
    target.positions.push(x + nx * halfWidth, y, z + nz * halfWidth);
    if (rowActive) {
      target.indices.push(base - 2, base - 1, base, base - 1, base + 1, base);
    }
  };
  const addBoundary = (marking) => {
    const { kind, to, first, second } = marking;
    if (!groups.has(kind)) groups.set(kind, { positions: [], indices: [] });
    const target = groups.get(kind);
    let row = 0;
    const activeGaps = kind === "center" ? centerGaps : boundaryGaps;
    for (const { s: ss, paint } of routeBoundaryRows(marking, network.nodes, activeGaps)) {
      if (!paint) {
        row = 0;
        continue;
      }
      const a = sample(first, ss), b = sample(second, ss);
      const nextA = sample(first, Math.min(to, ss + 0.5)) ?? a;
      const nextB = sample(second, Math.min(to, ss + 0.5)) ?? b;
      if (a && b) {
        const x = (a[0] + b[0]) / 2;
        const z = (a[1] + b[1]) / 2;
        const tx = nextA[0] + nextB[0] - a[0] - b[0];
        const tz = nextA[1] + nextB[1] - a[1] - b[1];
        const length = Math.hypot(tx, tz) || 1;
        const nx = -tz / length, nz = tx / length;
        const y = routeHeightAtS(ss) + 0.052;
        pushStripSample(target, row > 0, x, y, z, nx, nz, 0.075);
        row++;
      }
    }
  };
  const addEdgeLine = (from, to, edge) => {
    if (to - from < 2) return;
    if (!groups.has("edge")) groups.set("edge", { positions: [], indices: [] });
    const target = groups.get("edge");
    let connected = false;
    for (let i = segmentIndex(from); i < distances.length - 1 && distances[i] < to; i++) {
      const start = Math.max(from, distances[i]), end = Math.min(to, distances[i + 1]);
      if (!edge.connects[i + 1] || markingGaps.some(gap => gap.from < end && gap.to > start)) {
        connected = false;
        continue;
      }
      const a = edge.points[i], b = edge.points[i + 1];
      const dx = b[0] - a[0], dz = b[1] - a[1], length = Math.hypot(dx, dz) || 1;
      const add = (s, join) => {
        const t = (s - distances[i]) / (distances[i + 1] - distances[i]);
        pushStripSample(target, join, a[0] + dx * t, routeHeightAtS(s) + 0.05, a[1] + dz * t,
          -dz / length, dx / length, 0.06);
      };
      if (!connected) add(start, false);
      add(end, true);
      connected = true;
    }
  };
  const meshes = [];
  for (const marking of routeBoundaryMarkings(network, routeData.roadSections)) addBoundary(marking);
  for (const section of routeData.roadSections ?? []) {
    if (section.overlay === "terminus-bay" || String(section.source ?? "").includes("terminus")) continue;
    const from = Math.max(0, Number(section.from) || 0);
    const to = Math.min(distances.at(-1), Number(section.to) || distances.at(-1));
    if (section.sidewalk !== "none" && !String(section.source ?? "").includes("rotary")) {
      for (const edge of edgePaths) addEdgeLine(from, to, edge);
    }
  }
  const materials = { center: 0xe5a817, lane: 0xf4f4f0, edge: 0xededeb };
  for (const [kind, data] of groups) {
    if (!data.indices.length) continue;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(data.positions, 3));
    geometry.setIndex(data.indices);
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(
      geometry,
      new THREE.MeshBasicMaterial({
        color: materials[kind],
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      }),
    );
    mesh.name = `plateau-lane-markings:${kind}`;
    meshes.push(mesh);
  }
  return meshes;
}

/** OSM supplies lane topology only. These thin overlays are rendered on the
 * PLATEAU transportation surface, never as a second OSM road plate. */
function plateauRouteMarkingMeshes(path, routeData, routeHeightAtS) {
  if (routeData?.drivingNetwork?.overlays?.roads?.laneMarkings?.length) return [];
  if (!path || !routeHeightAtS) return [];
  if (routeData?.drivingNetwork?.trafficPaths?.length) {
    return lanePathMarkingMeshes(routeData, routeHeightAtS);
  }
  const groups = new Map();
  const addRibbon = (color, from, to, latFrom, latTo) => {
    if (to - from < 1) return;
    if (!groups.has(color)) groups.set(color, { positions: [], indices: [] });
    const target = groups.get(color);
    const base = target.positions.length / 3;
    let row = 0;
    for (let s = from; ; s += 4) {
      const ss = Math.min(s, to);
      const [x, z] = path.getPoint(ss);
      const [tx, tz] = path.getTangent(ss);
      const nx = -tz;
      const nz = tx;
      // A rendering-only lift prevents z-fighting; it is not an independent
      // elevation model and the underlying height remains routeHeightAtS().
      const y = routeHeightAtS(ss) + 0.022;
      target.positions.push(x + nx * latFrom, y, z + nz * latFrom);
      target.positions.push(x + nx * latTo, y, z + nz * latTo);
      if (row) {
        const b = base + row * 2;
        target.indices.push(b - 2, b - 1, b, b - 1, b + 1, b);
      }
      row++;
      if (ss >= to) break;
    }
  };

  for (const section of routeData?.roadSections ?? []) {
    const from = Math.max(0, Number(section.from) || 0);
    const to = Math.min(path.length, Number(section.to) || path.length);
    if (to <= from) continue;
    const lanesF = Math.max(1, Number(section.lanesF) || 1);
    const lanesB = Math.max(0, Number(section.lanesB) || 0);
    const wL = Number(section.wL) || 4;
    const wR = Number(section.wR) || 4;
    const width = 0.09;
    if (lanesB && section.center !== "none") addRibbon("center", from, to, -width, width);
    const usable = Math.max(1, wL + wR - 1.1);
    const forwardWidth = usable * (lanesF / (lanesF + lanesB || lanesF));
    for (let lane = 1; lane < lanesF; lane++) {
      const lateral = -forwardWidth * lane / lanesF;
      addRibbon("lane", from, to, lateral - width / 2, lateral + width / 2);
    }
    const backwardWidth = usable - forwardWidth;
    for (let lane = 1; lane < lanesB; lane++) {
      const lateral = backwardWidth * lane / lanesB;
      addRibbon("lane", from, to, lateral - width / 2, lateral + width / 2);
    }
  }
  return [...groups].map(([kind, data]) => {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(data.positions, 3));
    geometry.setIndex(data.indices);
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(
      geometry,
      new THREE.MeshBasicMaterial({ color: kind === "center" ? 0xd8a017 : 0xffffff }),
    );
    mesh.name = `plateau-route-markings:${kind}`;
    return mesh;
  });
}

/** Small, build-authored joins between adjacent PLATEAU transportation
 * polygons.  These are emitted by driving-network, never inferred while the
 * simulator runs. */
function drivingSurfacePatchMeshes(network) {
  const meshFromRows = (rows, name, material, lift = 0.018) => {
    const positions = [];
    const indices = [];
    for (const row of rows) {
      for (const [x, y, z] of row) positions.push(x, y + lift, z);
    }
    for (let row = 1; row < rows.length; row++) {
      const i = row * 2;
      indices.push(i - 2, i - 1, i, i - 1, i + 1, i);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    return mesh;
  };
  const asphalt = new THREE.MeshLambertMaterial({ color: 0x55585a, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1 });
  const meshes = (network?.surfacePatches ?? []).map((patch, patchIndex) =>
    meshFromRows(patch.rows ?? [], `driving-network-surface-patch:${patchIndex}`, asphalt),
  );
  const rotary = network?.overlays?.nijoRotary?.road;
  if (rotary?.rows?.length >= 2)
    meshes.push(meshFromRows(rotary.rows, "nijo-rotary-road", asphalt));
  if (rotary?.laneDividerRows?.length >= 2) {
    const white = new THREE.MeshBasicMaterial({ color: 0xf4f4f0, side: THREE.DoubleSide });
    meshes.push(meshFromRows(rotary.laneDividerRows, "nijo-rotary-lane-divider", white, 0.04));
  }
  return meshes;
}

/** Keep only connected pedestrian overpass assemblies whose deck span reaches `minDeckLengthM`, dropping isolated ground-level moat/step stubs. */
function filterValidFootbridges(footbridges, minDeckLengthM = 15) {
  if (!footbridges.length) return [];
  const ptSegDist = (p, a, b) => {
    const vx = b[0] - a[0], vz = b[2] - a[2];
    const l2 = vx * vx + vz * vz;
    const t = l2 < 1e-9 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[2] - a[2]) * vz) / l2));
    return Math.hypot(p[0] - (a[0] + vx * t), p[2] - (a[2] + vz * t));
  };
  const touches = (f1, f2) => {
    const p1 = f1.points ?? [], p2 = f2.points ?? [];
    for (const p of p1) {
      for (let k = 1; k < p2.length; k++) {
        if (ptSegDist(p, p2[k - 1], p2[k]) <= 0.6) return true;
      }
    }
    return false;
  };
  const parent = footbridges.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < footbridges.length; i++) {
    for (let j = i + 1; j < footbridges.length; j++) {
      if (find(i) !== find(j) && (touches(footbridges[i], footbridges[j]) || touches(footbridges[j], footbridges[i]))) {
        parent[find(i)] = find(j);
      }
    }
  }
  const deckLengthByRoot = new Map();
  for (let i = 0; i < footbridges.length; i++) {
    const fb = footbridges[i];
    const root = find(i);
    if (!deckLengthByRoot.has(root)) deckLengthByRoot.set(root, 0);
    if (fb.kind !== "deck") continue;
    const pts = fb.points ?? [];
    let len = 0;
    for (let k = 1; k < pts.length; k++) {
      len += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][2] - pts[k - 1][2]);
    }
    deckLengthByRoot.set(root, deckLengthByRoot.get(root) + len);
  }
  return footbridges.filter((_, i) => (deckLengthByRoot.get(find(i)) ?? 0) >= minDeckLengthM);
}

/** Plan structural pier locations for validated footbridge assemblies without placing piers inside roadway spans. */
export function planFootbridgePiers(validFootbridges) {
  const piers = [];
  const hasPierNear = (x, z, minDist) =>
    piers.some((p) => Math.hypot(p.x - x, p.z - z) < minDist);
  const xzLength = (points) => {
    let total = 0;
    for (let i = 1; i < points.length; i++) {
      total += Math.hypot(points[i][0] - points[i - 1][0], points[i][2] - points[i - 1][2]);
    }
    return total;
  };
  const cornerTurnThreshold = (35 * Math.PI) / 180;

  // Pass 1: Stout main corner piers (or wide river-span piers for isolated long straight decks)
  for (const structure of validFootbridges ?? []) {
    if (structure.kind !== "deck") continue;
    const points = structure.points ?? [];
    const totalLen = xzLength(points);
    if (totalLen >= 15 && points.length >= 3) {
      for (let i = 1; i < points.length - 1; i++) {
        const prev = points[i - 1];
        const curr = points[i];
        const next = points[i + 1];
        const dx1 = curr[0] - prev[0];
        const dz1 = curr[2] - prev[2];
        const dx2 = next[0] - curr[0];
        const dz2 = next[2] - curr[2];
        const l1 = Math.hypot(dx1, dz1);
        const l2 = Math.hypot(dx2, dz2);
        if (l1 < 0.2 || l2 < 0.2) continue;
        const dot = (dx1 * dx2 + dz1 * dz2) / (l1 * l2);
        const turnAngle = Math.acos(Math.max(-1, Math.min(1, dot)));
        if (turnAngle >= cornerTurnThreshold && !hasPierNear(curr[0], curr[2], 4.0)) {
          piers.push({
            structureId: structure.id,
            x: curr[0],
            deckY: curr[1],
            z: curr[2],
            kind: "main",
          });
        }
      }
    } else if (totalLen >= 45 && points.length === 2) {
      const a = points[0];
      const b = points[1];
      const spanCount = Math.max(1, Math.round(totalLen / 32));
      const ts = [0];
      for (let k = 1; k < spanCount; k++) ts.push(k / spanCount);
      ts.push(1);
      for (const t of ts) {
        const x = a[0] + (b[0] - a[0]) * t;
        const deckY = a[1] + (b[1] - a[1]) * t;
        const z = a[2] + (b[2] - a[2]) * t;
        if (!hasPierNear(x, z, 4.0)) {
          piers.push({ structureId: structure.id, x, deckY, z, kind: "main" });
        }
      }
    }
  }

  // Pass 2: Spiral staircase central core column
  for (const structure of validFootbridges ?? []) {
    if (structure.kind !== "stairs") continue;
    const points = structure.points ?? [];
    if (points.length < 6) continue;
    const loopPts = points.slice(1);
    const cx = loopPts.reduce((sum, p) => sum + p[0], 0) / loopPts.length;
    const cz = loopPts.reduce((sum, p) => sum + p[2], 0) / loopPts.length;
    const deckY = Math.max(...points.map((p) => p[1]));
    if (!hasPierNear(cx, cz, 2.0)) {
      piers.push({ structureId: structure.id, x: cx, deckY, z: cz, kind: "core" });
    }
  }

  // Pass 3: Slender auxiliary staircase & landing posts
  for (const structure of validFootbridges ?? []) {
    const points = structure.points ?? [];
    const totalLen = xzLength(points);
    if (structure.kind === "deck" && totalLen < 8 && points.length >= 3) {
      const cx = points.reduce((sum, p) => sum + p[0], 0) / points.length;
      const cy = points.reduce((sum, p) => sum + p[1], 0) / points.length;
      const cz = points.reduce((sum, p) => sum + p[2], 0) / points.length;
      if (!hasPierNear(cx, cz, 3.5)) {
        piers.push({ structureId: structure.id, x: cx, deckY: cy, z: cz, kind: "aux" });
      }
    } else if (structure.kind === "deck" && totalLen >= 3 && totalLen < 15 && points.length === 2) {
      for (const p of points) {
        if (!hasPierNear(p[0], p[2], 4.5)) {
          piers.push({ structureId: structure.id, x: p[0], deckY: p[1], z: p[2], kind: "aux" });
        }
      }
    } else if (structure.kind === "stairs" && points.length === 2 && totalLen >= 10) {
      const a = points[0];
      const b = points[1];
      const mx = (a[0] + b[0]) / 2;
      const my = (a[1] + b[1]) / 2;
      const mz = (a[2] + b[2]) / 2;
      if (!hasPierNear(mx, mz, 4.0)) {
        piers.push({ structureId: structure.id, x: mx, deckY: my, z: mz, kind: "aux" });
      }
    }
  }

  return piers;
}

/** OSM topology details compiled with the driving network: medians, explicit
 * zebra crossings, bridge-attached sidewalks and pedestrian bridges. Their
 * vertices already carry the selected PLATEAU road elevation, so they never
 * resample a competing surface at runtime. */
function compiledRoadDetailMeshes(network, terrainHeightAtWorld, routePath = null, streetscapeDefs = null) {
  const result = [];
  const rowsMesh = (rows, name, material, lift = 0.03) => {
    if (!rows || rows.length < 2) return null;
    const positions = [], indices = [];
    for (const row of rows) for (const [x, y, z] of row) positions.push(x, y + lift, z);
    for (let row = 1; row < rows.length; row++) {
      const i = row * 2;
      indices.push(i - 2, i - 1, i, i - 1, i + 1, i);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    return mesh;
  };
  const details = network?.overlays?.roads ?? {};
  const concreteCurbMat = new THREE.MeshLambertMaterial({ color: 0x85867c, side: THREE.DoubleSide });
  const concreteTopMat = new THREE.MeshLambertMaterial({ color: 0x8d8e85, side: THREE.DoubleSide });
  const grassBedMat = new THREE.MeshLambertMaterial({ color: 0x4c6436, side: THREE.DoubleSide });
  let hazardCurbMat = null;
  const getHazardCurbMat = () => {
    if (hazardCurbMat) return hazardCurbMat;
    if (typeof document === "undefined") {
      hazardCurbMat = new THREE.MeshLambertMaterial({ color: 0xd4a418, side: THREE.DoubleSide });
      return hazardCurbMat;
    }
    const cv = document.createElement("canvas");
    cv.width = 128;
    cv.height = 64;
    const ctx = cv.getContext("2d");
    ctx.fillStyle = "#eab308";
    ctx.fillRect(0, 0, 128, 64);
    ctx.fillStyle = "#1d1e20";
    for (let x = -64; x < 192; x += 48) {
      ctx.beginPath();
      ctx.moveTo(x, 64);
      ctx.lineTo(x + 24, 64);
      ctx.lineTo(x + 56, 0);
      ctx.lineTo(x + 32, 0);
      ctx.closePath();
      ctx.fill();
    }
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    hazardCurbMat = new THREE.MeshLambertMaterial({ map: tex, side: THREE.DoubleSide });
    return hazardCurbMat;
  };

  const buildMedianCurbGroup = (median) => {
    const rows = median.rows;
    if (!rows || rows.length < 2) return null;
    let totalLen = 0;
    let wSum = 0;
    let xSum = 0;
    const arc = [0];
    for (let i = 0; i < rows.length; i++) {
      const [a, b] = rows[i];
      wSum += Math.hypot(b[0] - a[0], b[2] - a[2]);
      xSum += (a[0] + b[0]) * 0.5;
      if (i > 0) {
        const [pa, pb] = rows[i - 1];
        totalLen += Math.hypot((a[0] + b[0] - pa[0] - pb[0]) * 0.5, (a[2] + b[2] - pa[2] - pb[2]) * 0.5);
        arc.push(totalLen);
      }
    }
    const avgW = wSum / rows.length;
    const avgX = xSum / rows.length;
    const style = resolveMedianStyle(median, { avgW, avgX }, streetscapeDefs?.MEDIANS);
    const curbH = style.curbH ?? 0.18;
    const baseOff = -0.04;
    const grassTop = Boolean(style.grassTop);
    const hasHazardNoses = Boolean(style.hasHazardNoses);
    const noseHazardLengthM = style.noseHazardLengthM ?? 3.6;

    const medianGroup = new THREE.Group();
    medianGroup.name = `osm-median:${median.id}`;
    medianGroup.userData.obstacle = true;

    // Top concrete surface cap at y + curbH
    const topMesh = rowsMesh(rows, `${medianGroup.name}:top`, grassTop ? concreteTopMat : concreteCurbMat, curbH);
    if (topMesh) medianGroup.add(topMesh);

    // Inset grassy soil/turf bed for planted/grass medians (keeps 0.18m concrete curb border visible)
    if (grassTop && rows.length >= 2 && avgW > 0.8) {
      const grassRows = [];
      for (let i = 0; i < rows.length; i++) {
        const [a, b] = rows[i];
        const dx = b[0] - a[0];
        const dz = b[2] - a[2];
        const w = Math.hypot(dx, dz);
        if (w < 0.5) continue;
        const insetFrac = Math.min(0.42, 0.18 / w);
        grassRows.push([
          [a[0] + dx * insetFrac, a[1] + (b[1] - a[1]) * insetFrac, a[2] + dz * insetFrac],
          [b[0] - dx * insetFrac, b[1] - (b[1] - a[1]) * insetFrac, b[2] - dz * insetFrac],
        ]);
      }
      const grassMesh = rowsMesh(grassRows, `${medianGroup.name}:grass`, grassBedMat, curbH + 0.012);
      if (grassMesh) medianGroup.add(grassMesh);
    }

    // Extruded vertical curb walls (with separate hazard-striped nose geometry where configured)
    const wallPos = [];
    const wallIdx = [];
    const hazPos = [];
    const hazUv = [];
    const hazIdx = [];
    const pushQuad = (pos, idx, uv, p0, p1, p2, p3, u0 = 0, u1 = 1) => {
      const base = pos.length / 3;
      pos.push(...p0, ...p1, ...p2, ...p3);
      idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
      if (uv) uv.push(u0, 0, u1, 0, u1, 1, u0, 1);
    };

    const emitSideWall = (pA, pB, u0, u1, isNose) => {
      const botA = [pA[0], pA[1] + baseOff, pA[2]];
      const botB = [pB[0], pB[1] + baseOff, pB[2]];
      const topA = [pA[0], pA[1] + curbH, pA[2]];
      const topB = [pB[0], pB[1] + curbH, pB[2]];
      if (isNose) pushQuad(hazPos, hazIdx, hazUv, botA, botB, topB, topA, u0, u1);
      else pushQuad(wallPos, wallIdx, null, botA, botB, topB, topA);
    };

    for (let i = 0; i < rows.length - 1; i++) {
      const sMid = (arc[i] + arc[i + 1]) * 0.5;
      const isNose = hasHazardNoses && (sMid < noseHazardLengthM || sMid > totalLen - noseHazardLengthM);
      const u0 = arc[i] / 0.7;
      const u1 = arc[i + 1] / 0.7;
      emitSideWall(rows[i][0], rows[i + 1][0], u0, u1, isNose);
      emitSideWall(rows[i + 1][1], rows[i][1], u1, u0, isNose);
    }
    // Start & end nose end-caps
    const endW0 = Math.hypot(rows[0][1][0] - rows[0][0][0], rows[0][1][2] - rows[0][0][2]);
    const endW1 = Math.hypot(rows[rows.length - 1][1][0] - rows[rows.length - 1][0][0], rows[rows.length - 1][1][2] - rows[rows.length - 1][0][2]);
    emitSideWall(rows[0][1], rows[0][0], 0, endW0 / 0.7, hasHazardNoses);
    emitSideWall(rows[rows.length - 1][0], rows[rows.length - 1][1], 0, endW1 / 0.7, hasHazardNoses);

    if (wallPos.length) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(wallPos, 3));
      geo.setIndex(wallIdx);
      geo.computeVertexNormals();
      medianGroup.add(new THREE.Mesh(geo, concreteCurbMat));
    }
    if (hazPos.length) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(hazPos, 3));
      geo.setAttribute("uv", new THREE.Float32BufferAttribute(hazUv, 2));
      geo.setIndex(hazIdx);
      geo.computeVertexNormals();
      medianGroup.add(new THREE.Mesh(geo, getHazardCurbMat()));
    }
    return medianGroup;
  };

  for (const median of details.medians ?? []) {
    const group = buildMedianCurbGroup(median);
    if (group) result.push(group);
  }
  const white = new THREE.MeshBasicMaterial({
    color: 0xf7f7f2,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
  });
  for (const crossing of details.crosswalks ?? []) {
    for (const stripe of crossing.stripes ?? []) {
      if (stripe.length < 3) continue;
      const shape = new THREE.BufferGeometry();
      const positions = stripe.flatMap(([x, y, z]) => [x, y + 0.06, z]);
      shape.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      shape.setIndex([0, 1, 2, 0, 2, 3]);
      shape.computeVertexNormals();
      const mesh = new THREE.Mesh(shape, white);
      mesh.name = `osm-crosswalk:${crossing.id}`;
      result.push(mesh);
    }
  }
  if (details.stopLines?.length) {
    const stopPositions = [];
    const stopIndices = [];
    for (const stopLine of details.stopLines) {
      const quad = stopLine.quad ?? [];
      if (quad.length < 4) continue;
      const base = stopPositions.length / 3;
      for (const [x, y, z] of quad) stopPositions.push(x, y + 0.064, z);
      stopIndices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    if (stopIndices.length) {
      const stopGeo = new THREE.BufferGeometry();
      stopGeo.setAttribute("position", new THREE.Float32BufferAttribute(stopPositions, 3));
      stopGeo.setIndex(stopIndices);
      stopGeo.computeVertexNormals();
      const stopMesh = new THREE.Mesh(stopGeo, white);
      stopMesh.name = "osm-stop-lines";
      result.push(stopMesh);
    }
  }
  if (details.channelizingIslands?.length) {
    const islandPositions = [];
    const islandIndices = [];
    const pushPolygon = (poly, yLift) => {
      if (!poly || poly.length < 3) return;
      const base = islandPositions.length / 3;
      for (const [x, y, z] of poly) islandPositions.push(x, y + yLift, z);
      for (let k = 1; k + 1 < poly.length; k++) {
        islandIndices.push(base, base + k, base + k + 1);
      }
    };
    for (const island of details.channelizingIslands) {
      for (const quad of island.outlineQuads ?? []) pushPolygon(quad, 0.056);
      for (const stripe of island.stripes ?? []) pushPolygon(stripe, 0.055);
    }
    if (islandIndices.length) {
      const islandGeo = new THREE.BufferGeometry();
      islandGeo.setAttribute("position", new THREE.Float32BufferAttribute(islandPositions, 3));
      islandGeo.setIndex(islandIndices);
      islandGeo.computeVertexNormals();
      const islandMesh = new THREE.Mesh(islandGeo, white);
      islandMesh.name = "osm-channelizing-islands";
      result.push(islandMesh);
    }
  }
  if (details.pavementArrows?.length) {
    const arrowPositions = [];
    const arrowIndices = [];
    for (const arrow of details.pavementArrows) {
      for (const poly of arrow.polygons ?? []) {
        if (!poly || poly.length < 3) continue;
        const base = arrowPositions.length / 3;
        for (const [x, y, z] of poly) arrowPositions.push(x, y + 0.058, z);
        for (let k = 1; k + 1 < poly.length; k++) {
          arrowIndices.push(base, base + k, base + k + 1);
        }
      }
    }
    if (arrowIndices.length) {
      const arrowGeo = new THREE.BufferGeometry();
      arrowGeo.setAttribute("position", new THREE.Float32BufferAttribute(arrowPositions, 3));
      arrowGeo.setIndex(arrowIndices);
      arrowGeo.computeVertexNormals();
      const arrowMesh = new THREE.Mesh(arrowGeo, white);
      arrowMesh.name = "osm-pavement-arrows";
      result.push(arrowMesh);
    }
  }
  if (details.junctionGuideLines?.length) {
    const guidePositions = [];
    const guideIndices = [];
    for (const guide of details.junctionGuideLines) {
      const pts = guide.points ?? [];
      if (pts.length < 2) continue;
      const dashOn = Number(guide.dashOn) || 1.5;
      const dashOff = Number(guide.dashOff) || 1.5;
      const period = dashOn + dashOff;
      const halfW = (Number(guide.width) || 0.15) * 0.5;
      const cum = [0];
      for (let i = 1; i < pts.length; i++) {
        cum.push(cum.at(-1) + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][2] - pts[i - 1][2]));
      }
      const total = cum.at(-1);
      const sampleAt = (d) => {
        const clamped = Math.max(0, Math.min(total, d));
        let idx = 0;
        while (idx < cum.length - 2 && cum[idx + 1] < clamped) idx++;
        const span = Math.max(1e-6, cum[idx + 1] - cum[idx]);
        const t = (clamped - cum[idx]) / span;
        const a = pts[idx], b = pts[Math.min(pts.length - 1, idx + 1)];
        return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
      };
      for (let d = 0; d < total; d += period) {
        const d0 = d;
        const d1 = Math.min(total, d + dashOn);
        if (d1 - d0 < 0.15) continue;
        const segSteps = Math.max(1, Math.ceil((d1 - d0) / 1.0));
        let prevBase = null;
        for (let s = 0; s <= segSteps; s++) {
          const dist = d0 + (d1 - d0) * (s / segSteps);
          const p = sampleAt(dist);
          const pNext = sampleAt(Math.min(total, dist + 0.3));
          const pPrev = sampleAt(Math.max(0, dist - 0.3));
          const dx = pNext[0] - pPrev[0];
          const dz = pNext[2] - pPrev[2];
          const len = Math.hypot(dx, dz) || 1;
          const nx = -dz / len;
          const nz = dx / len;
          const base = guidePositions.length / 3;
          guidePositions.push(p[0] - nx * halfW, p[1] + 0.054, p[2] - nz * halfW);
          guidePositions.push(p[0] + nx * halfW, p[1] + 0.054, p[2] + nz * halfW);
          if (prevBase != null) {
            guideIndices.push(prevBase, prevBase + 1, base, prevBase + 1, base + 1, base);
          }
          prevBase = base;
        }
      }
    }
    if (guideIndices.length) {
      const guideGeo = new THREE.BufferGeometry();
      guideGeo.setAttribute("position", new THREE.Float32BufferAttribute(guidePositions, 3));
      guideGeo.setIndex(guideIndices);
      guideGeo.computeVertexNormals();
      const guideMesh = new THREE.Mesh(guideGeo, white);
      guideMesh.name = "osm-junction-guide-lines";
      result.push(guideMesh);
    }
  }
  const worldLaneMarkings = details.laneMarkings ?? [];
  if (worldLaneMarkings.length) {
    const appendSolidStrip = (target, pts, halfW, yLift) => {
      if (!pts || pts.length < 2) return;
      let prev = null;
      for (let i = 0; i < pts.length; i++) {
        const pt = pts[i];
        const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
        const dx = b[0] - a[0], dz = b[2] - a[2];
        const len = Math.hypot(dx, dz) || 1;
        const nx = -dz / len, nz = dx / len;
        const base = target.positions.length / 3;
        target.positions.push(pt[0] - nx * halfW, pt[1] + yLift, pt[2] - nz * halfW);
        target.positions.push(pt[0] + nx * halfW, pt[1] + yLift, pt[2] + nz * halfW);
        if (prev != null) {
          target.indices.push(base - 2, base - 1, base, base - 1, base + 1, base);
        }
        prev = base;
      }
    };
    const appendDashedStrip = (target, pts, halfW, yLift, dashOn = 5.0, dashOff = 5.0) => {
      if (!pts || pts.length < 2) return;
      const period = dashOn + dashOff;
      const cum = [0];
      for (let i = 1; i < pts.length; i++) {
        cum.push(cum.at(-1) + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][2] - pts[i - 1][2]));
      }
      const total = cum.at(-1);
      if (total < 0.3) return;
      const sampleAt = (d) => {
        const clamped = Math.max(0, Math.min(total, d));
        let idx = 0;
        while (idx < cum.length - 2 && cum[idx + 1] < clamped) idx++;
        const span = Math.max(1e-6, cum[idx + 1] - cum[idx]);
        const t = (clamped - cum[idx]) / span;
        const a = pts[idx], b = pts[Math.min(pts.length - 1, idx + 1)];
        return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
      };
      for (let d = 0; d < total; d += period) {
        const d0 = d;
        const d1 = Math.min(total, d + dashOn);
        if (d1 - d0 < 0.2) continue;
        const segSteps = Math.max(1, Math.ceil((d1 - d0) / 1.0));
        let prevBase = null;
        for (let s = 0; s <= segSteps; s++) {
          const dist = d0 + (d1 - d0) * (s / segSteps);
          const p = sampleAt(dist);
          const pNext = sampleAt(Math.min(total, dist + 0.3));
          const pPrev = sampleAt(Math.max(0, dist - 0.3));
          const dx = pNext[0] - pPrev[0];
          const dz = pNext[2] - pPrev[2];
          const len = Math.hypot(dx, dz) || 1;
          const nx = -dz / len;
          const nz = dx / len;
          const base = target.positions.length / 3;
          target.positions.push(p[0] - nx * halfW, p[1] + yLift, p[2] - nz * halfW);
          target.positions.push(p[0] + nx * halfW, p[1] + yLift, p[2] + nz * halfW);
          if (prevBase != null) {
            target.indices.push(prevBase, prevBase + 1, base, prevBase + 1, base + 1, base);
          }
          prevBase = base;
        }
      }
    };

    const byKind = {
      center: { positions: [], indices: [], color: 0xe5a817, halfW: 0.075, yLift: 0.052 },
      lane: { positions: [], indices: [], color: 0xf4f4f0, halfW: 0.075, yLift: 0.052 },
      edge: { positions: [], indices: [], color: 0xededeb, halfW: 0.060, yLift: 0.050 },
    };
    for (const line of worldLaneMarkings) {
      const target = byKind[line.kind];
      if (!target) continue;
      if (line.style === "dashed") appendDashedStrip(target, line.points, target.halfW, target.yLift);
      else appendSolidStrip(target, line.points, target.halfW, target.yLift);
    }
    for (const [kind, data] of Object.entries(byKind)) {
      if (!data.indices.length) continue;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(data.positions, 3));
      geo.setIndex(data.indices);
      geo.computeVertexNormals();
      const mesh = new THREE.Mesh(
        geo,
        new THREE.MeshBasicMaterial({
          color: data.color,
          side: THREE.DoubleSide,
          polygonOffset: true,
          polygonOffsetFactor: -2,
          polygonOffsetUnits: -2,
        }),
      );
      mesh.name = `world-road-markings:${kind}`;
      result.push(mesh);
    }
  }

  const junctions = new Map((details.junctionMarkings ?? []).map(junction => [junction.node, junction]));
  const through = junctionPaint(junctions.values(), worldLaneMarkings);
  for (const [kind, dividers] of [
    ["lane", [...(details.graphLaneDividers ?? []), ...through.filter(line => line.kind === "lane")]],
    ["center", through.filter(line => line.kind === "center")],
  ]) {
    const divPositions = [];
    const divIndices = [];
    const divHalfW = 0.075;
    for (const divider of dividers) {
      const ends = [junctions.get(divider.from), junctions.get(divider.to)].filter(Boolean);
      const pts = divider.points ?? [];
      if (pts.length < 2) continue;
      let dist = 0;
      let prev = null;
      for (let i = 0; i < pts.length; i++) {
        const pt = pts[i];
        if (i > 0) dist += Math.hypot(pt[0] - pts[i - 1][0], pt[2] - pts[i - 1][2]);
        const paintOn = (kind === "center" || dist % 10 <= 5) && !ends.some(({ point, radius }) =>
          Math.abs(point[1] - pt[1]) < 2 && Math.hypot(point[0] - pt[0], point[2] - pt[2]) < radius);
        const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
        const dx = b[0] - a[0], dz = b[2] - a[2];
        const len = Math.hypot(dx, dz) || 1;
        const nx = -dz / len, nz = dx / len;
        if (!paintOn) {
          prev = null;
          continue;
        }
        const base = divPositions.length / 3;
        divPositions.push(pt[0] - nx * divHalfW, pt[1] + 0.052, pt[2] - nz * divHalfW);
        divPositions.push(pt[0] + nx * divHalfW, pt[1] + 0.052, pt[2] + nz * divHalfW);
        if (prev != null) {
          divIndices.push(base - 2, base - 1, base, base - 1, base + 1, base);
        }
        prev = base;
      }
    }
    if (divIndices.length) {
      const divGeo = new THREE.BufferGeometry();
      divGeo.setAttribute("position", new THREE.Float32BufferAttribute(divPositions, 3));
      divGeo.setIndex(divIndices);
      divGeo.computeVertexNormals();
      const divMat = new THREE.MeshBasicMaterial({
        color: kind === "center" ? 0xe5a817 : 0xf4f4f0,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      });
      const divMesh = new THREE.Mesh(divGeo, divMat);
      divMesh.name = kind === "center" ? "world-junction-centerlines" : "osm-graph-lane-dividers";
      result.push(divMesh);
    }
  }
  const sidewalkMat = new THREE.MeshLambertMaterial({ color: 0xcfd2cc, side: THREE.DoubleSide });
  for (const sidewalk of details.bridgeSidewalks ?? []) {
    const mesh = rowsMesh(sidewalk.rows, `osm-bridge-sidewalk:${sidewalk.id}`, sidewalkMat, 0.045);
    if (mesh) result.push(mesh);
  }
  const validFootbridges = filterValidFootbridges(details.footbridges ?? []);
  result.push(...buildFootbridgeMeshes(validFootbridges, terrainHeightAtWorld, streetscapeDefs?.FOOTBRIDGES));
  return result;
}

/** Build pedestrian overpass meshes with corner piers, spiral core column, open picket rails, and optional privacy screens. */
function buildFootbridgeMeshes(validFootbridges, terrainHeightAtWorld, footbridgeDefs = null) {
  if (!validFootbridges.length) return [];
  const matCfg = footbridgeDefs?.materials ?? {};
  const steelMat = new THREE.MeshLambertMaterial({ color: colorValue(matCfg.steelColor, 0xa3b2a5) });
  const railAccentMat = new THREE.MeshLambertMaterial({ color: colorValue(matCfg.railAccentColor, 0x91a394) });
  const walkwayMat = new THREE.MeshLambertMaterial({ color: colorValue(matCfg.walkwayColor, 0x858a8c) });
  const lowerPanelMat = new THREE.MeshLambertMaterial({ color: colorValue(matCfg.lowerPanelColor, 0xe2e4dc) });
  const baseCollarMat = new THREE.MeshLambertMaterial({ color: colorValue(matCfg.baseCollarColor, 0x9b9e99) });
  const privacyPanelMat = new THREE.MeshLambertMaterial({
    color: colorValue(matCfg.privacyPanelColor, 0xe6e8e0),
    transparent: true,
    opacity: matCfg.privacyPanelOpacity ?? 0.78,
    side: THREE.DoubleSide,
  });
  const postGeometry = new THREE.BoxGeometry(0.048, 1.02, 0.048);
  const tempObj = new THREE.Object3D();
  const cornerTurnThreshold = (35 * Math.PI) / 180;

  const privacyScreensBySeg = new Map();
  for (const screenDef of footbridgeDefs?.privacyScreens ?? []) {
    const key = `${screenDef.structureId}:${screenDef.segmentIndex}`;
    if (!privacyScreensBySeg.has(key)) privacyScreensBySeg.set(key, []);
    privacyScreensBySeg.get(key).push(screenDef);
  }

  const piers = planFootbridgePiers(validFootbridges);
  const piersByStructure = new Map();
  for (const pier of piers) {
    if (!piersByStructure.has(pier.structureId)) piersByStructure.set(pier.structureId, []);
    piersByStructure.get(pier.structureId).push(pier);
  }

  const meshes = [];
  for (const structure of validFootbridges) {
    const points = structure.points ?? [];
    const width = structure.width ?? 2.0;
    const group = new THREE.Group();
    const postTransforms = [];

    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i];
      const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
      const length = Math.hypot(dx, dz);
      if (length < 0.2) continue;
      const segLen3D = Math.hypot(length, dy);
      const heading = Math.atan2(dx, dz);
      const pitch = -Math.atan2(dy, length);
      const midX = (a[0] + b[0]) / 2;
      const midY = (a[1] + b[1]) / 2;
      const midZ = (a[2] + b[2]) / 2;

      if (structure.kind === "stairs") {
        const count = Math.max(1, Math.ceil(length / 0.38));
        const treadWidth = Math.max(0.6, width - 0.14);
        const treadGeo = new THREE.BoxGeometry(treadWidth, 0.14, length / count + 0.03);
        for (let step = 0; step < count; step++) {
          const t = (step + 0.5) / count;
          const x = a[0] + dx * t, y = a[1] + dy * t, z = a[2] + dz * t;
          const box = new THREE.Mesh(treadGeo, walkwayMat);
          box.position.set(x, y, z);
          box.rotation.y = heading;
          group.add(box);
        }
        for (const side of [-1, 1]) {
          const sOff = side * (width / 2 - 0.05);
          const stringer = new THREE.Mesh(
            new THREE.BoxGeometry(0.10, 0.30, segLen3D + 0.06),
            steelMat,
          );
          stringer.position.set(
            midX + Math.cos(heading) * sOff,
            midY - 0.06,
            midZ - Math.sin(heading) * sOff,
          );
          stringer.rotation.order = "YXZ";
          stringer.rotation.y = heading;
          stringer.rotation.x = pitch;
          group.add(stringer);
        }
      } else {
        const girder = new THREE.Mesh(
          new THREE.BoxGeometry(width, 0.50, segLen3D + 0.06),
          steelMat,
        );
        girder.position.set(midX, midY - 0.21, midZ);
        girder.rotation.order = "YXZ";
        girder.rotation.y = heading;
        girder.rotation.x = pitch;
        group.add(girder);

        const walkway = new THREE.Mesh(
          new THREE.BoxGeometry(Math.max(0.6, width - 0.14), 0.06, segLen3D + 0.04),
          walkwayMat,
        );
        walkway.position.set(midX, midY + 0.05, midZ);
        walkway.rotation.order = "YXZ";
        walkway.rotation.y = heading;
        walkway.rotation.x = pitch;
        group.add(walkway);
      }

      for (const side of [-1, 1]) {
        const off = side * (width / 2 - 0.04);
        const ox = Math.cos(heading) * off;
        const oz = -Math.sin(heading) * off;

        const addRail = (hOffset, thickness, height, mat, extraLen = 0.04) => {
          const bar = new THREE.Mesh(
            new THREE.BoxGeometry(thickness, height, segLen3D + extraLen),
            mat,
          );
          bar.position.set(midX + ox, midY + hOffset, midZ + oz);
          bar.rotation.order = "YXZ";
          bar.rotation.y = heading;
          bar.rotation.x = pitch;
          group.add(bar);
        };

        addRail(1.12, 0.075, 0.065, railAccentMat);
        addRail(0.62, 0.055, 0.045, steelMat);
        addRail(0.16, 0.065, 0.055, steelMat);
        if (structure.kind !== "stairs") {
          addRail(0.39, 0.03, 0.42, lowerPanelMat, 0.02);
        }

        const postCount = Math.max(2, Math.round(length / 1.6) + 1);
        for (let k = 0; k < postCount; k++) {
          const t = k / (postCount - 1);
          postTransforms.push({
            x: a[0] + dx * t + ox,
            y: a[1] + dy * t + 0.62,
            z: a[2] + dz * t + oz,
            heading,
          });
        }
      }

      for (const screenDef of privacyScreensBySeg.get(`${structure.id}:${i}`) ?? []) {
        const t0 = screenDef.tStart ?? 0;
        const t1 = screenDef.tEnd ?? 1;
        const panelLen = length * Math.max(0, t1 - t0);
        if (panelLen < 0.2) continue;
        const screenH = screenDef.heightM ?? 1.85;
        const mullionStep = screenDef.mullionStepM ?? 2.2;
        const tm = (t0 + t1) / 2;
        const off = (screenDef.side ?? -1) * (width / 2 - 0.04);
        const ox = Math.cos(heading) * off;
        const oz = -Math.sin(heading) * off;
        const px = a[0] + dx * tm + ox;
        const py = a[1] + dy * tm;
        const pz = a[2] + dz * tm + oz;

        const screen = new THREE.Mesh(
          new THREE.BoxGeometry(0.035, screenH, panelLen),
          privacyPanelMat,
        );
        screen.position.set(px, py + 0.095 + screenH / 2, pz);
        screen.rotation.y = heading;
        group.add(screen);

        const topFrame = new THREE.Mesh(
          new THREE.BoxGeometry(0.07, 0.06, panelLen + 0.04),
          steelMat,
        );
        topFrame.position.set(px, py + 0.11 + screenH, pz);
        topFrame.rotation.y = heading;
        group.add(topFrame);

        const mullionCount = Math.max(2, Math.round(panelLen / mullionStep) + 1);
        const mullionGeo = new THREE.BoxGeometry(0.055, screenH + 0.01, 0.055);
        for (let m = 0; m < mullionCount; m++) {
          const t = t0 + ((t1 - t0) * m) / (mullionCount - 1);
          const mullion = new THREE.Mesh(mullionGeo, steelMat);
          mullion.position.set(a[0] + dx * t + ox, a[1] + dy * t + 0.095 + screenH / 2, a[2] + dz * t + oz);
          mullion.rotation.y = heading;
          group.add(mullion);
        }
      }
    }

    if (structure.kind === "deck" && points.length >= 3) {
      const walkwayInner = Math.max(0.6, width - 0.14);
      for (let i = 1; i < points.length - 1; i++) {
        const prev = points[i - 1], curr = points[i], next = points[i + 1];
        const dx1 = curr[0] - prev[0], dz1 = curr[2] - prev[2];
        const dx2 = next[0] - curr[0], dz2 = next[2] - curr[2];
        const l1 = Math.hypot(dx1, dz1), l2 = Math.hypot(dx2, dz2);
        if (l1 < 0.2 || l2 < 0.2) continue;
        const dot = (dx1 * dx2 + dz1 * dz2) / (l1 * l2);
        const turnAngle = Math.acos(Math.max(-1, Math.min(1, dot)));
        if (turnAngle < cornerTurnThreshold) continue;

        const girderCorner = new THREE.Mesh(
          new THREE.BoxGeometry(width, 0.50, width),
          steelMat,
        );
        girderCorner.position.set(curr[0], curr[1] - 0.21, curr[2]);
        group.add(girderCorner);

        const walkCorner = new THREE.Mesh(
          new THREE.BoxGeometry(walkwayInner, 0.06, walkwayInner),
          walkwayMat,
        );
        walkCorner.position.set(curr[0], curr[1] + 0.05, curr[2]);
        group.add(walkCorner);
      }
    }

    if (postTransforms.length > 0) {
      const postMesh = new THREE.InstancedMesh(postGeometry, railAccentMat, postTransforms.length);
      for (let idx = 0; idx < postTransforms.length; idx++) {
        const pt = postTransforms[idx];
        tempObj.position.set(pt.x, pt.y, pt.z);
        tempObj.rotation.set(0, pt.heading, 0);
        tempObj.scale.set(1, 1, 1);
        tempObj.updateMatrix();
        postMesh.setMatrixAt(idx, tempObj.matrix);
      }
      postMesh.instanceMatrix.needsUpdate = true;
      group.add(postMesh);
    }

    for (const pier of piersByStructure.get(structure.id) ?? []) {
      const { x, deckY, z, kind } = pier;
      const groundY = terrainHeightAtWorld?.(x, z) ?? (deckY - 5.2);
      const soffitY = kind === "main" ? deckY - 0.46 : deckY - 0.14;
      if (soffitY - groundY < 0.6) continue;

      if (kind === "main") {
        const collar = new THREE.Mesh(
          new THREE.CylinderGeometry(0.42, 0.46, 0.44, 16),
          baseCollarMat,
        );
        collar.position.set(x, groundY + 0.17, z);
        group.add(collar);

        const shaftBottom = groundY + 0.28;
        const shaftTop = soffitY - 0.16;
        const shaftH = Math.max(0.4, shaftTop - shaftBottom);
        const shaft = new THREE.Mesh(
          new THREE.CylinderGeometry(0.33, 0.33, shaftH, 16),
          steelMat,
        );
        shaft.position.set(x, shaftBottom + shaftH / 2, z);
        group.add(shaft);

        const capital = new THREE.Mesh(
          new THREE.CylinderGeometry(0.46, 0.34, 0.24, 16),
          steelMat,
        );
        capital.position.set(x, soffitY - 0.08, z);
        group.add(capital);

        const capPlate = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.10, 1.1), steelMat);
        capPlate.position.set(x, soffitY + 0.02, z);
        group.add(capPlate);
      } else if (kind === "core") {
        const collar = new THREE.Mesh(
          new THREE.CylinderGeometry(0.38, 0.42, 0.40, 16),
          baseCollarMat,
        );
        collar.position.set(x, groundY + 0.15, z);
        group.add(collar);

        const shaftBottom = groundY + 0.25;
        const shaftTop = deckY + 0.10;
        const shaftH = Math.max(0.4, shaftTop - shaftBottom);
        const shaft = new THREE.Mesh(
          new THREE.CylinderGeometry(0.30, 0.30, shaftH, 16),
          steelMat,
        );
        shaft.position.set(x, shaftBottom + shaftH / 2, z);
        group.add(shaft);

        const cap = new THREE.Mesh(
          new THREE.CylinderGeometry(0.34, 0.34, 0.08, 16),
          steelMat,
        );
        cap.position.set(x, deckY + 0.12, z);
        group.add(cap);
      } else {
        const collar = new THREE.Mesh(
          new THREE.CylinderGeometry(0.20, 0.23, 0.32, 12),
          baseCollarMat,
        );
        collar.position.set(x, groundY + 0.11, z);
        group.add(collar);

        const shaftBottom = groundY + 0.18;
        const shaftTop = soffitY + 0.05;
        const shaftH = Math.max(0.4, shaftTop - shaftBottom);
        const shaft = new THREE.Mesh(
          new THREE.CylinderGeometry(0.14, 0.14, shaftH, 12),
          steelMat,
        );
        shaft.position.set(x, shaftBottom + shaftH / 2, z);
        group.add(shaft);
      }
    }

    group.name = `osm-pedestrian-structure:${structure.id}`;
    group.userData.obstacle = true;
    meshes.push(group);
  }
  return meshes;
}

/**
 * Build one PLATEAU transportation mesh with structural lanes edited in-place.
 *
 * A source triangle is partitioned into ground and bridge-lane fragments. The
 * bridge fragment replaces the corresponding ground fragment and is assigned
 * routeHeightAtS(s). No second road-coloured object is layered above the source
 * polygon, and parts outside the carriageway corridor (including Omiya's outer
 * service roads) remain at the PLATEAU terrain height.
 */
export function transportationSurfaceMesh(
  features,
  material,
  terrainHeightAtWorld,
  path,
  routeData,
  routeHeightAtS,
  zones,
  yOffset = 0,
) {
  const positions = [];
  const indices = [];
  const quads = path && routeHeightAtS && zones?.length
    ? structuralCorridorQuads(path, routeData, zones)
    : [];

  for (const feature of features ?? []) {
    const polygon = feature.polygon ?? [];
    if (polygon.length < 3) continue;
    const sourceId = feature.source?.gmlId ?? feature.id?.replace(/#.*$/, "");
    const fullPolygonZones = (zones ?? []).filter((zone) =>
      (zone.sourceFeatureIds ?? []).includes(sourceId),
    );
    // Elevate a complete, authoritative PLATEAU road polygon in place for
    // wide bridge decks, rather than leaving its outer fragments on ground.
    if (fullPolygonZones.length) {
      for (const sourceTriangle of triangulatedXZ(polygon)) {
        appendTerrainConformingXZSurface(
          sourceTriangle,
          positions,
          indices,
          (x, z) => {
            for (const zone of fullPolygonZones) {
              const projection = path.closestS([x, z], zone.centerS, zone.searchWindow);
              // A PLATEAU source polygon can include the bridge approaches and
              // the east-end junction as one feature.  Only its declared
              // structural interval is a bridge surface; assigning the
              // path-centre height to the rest made that ground road tilt and
              // left a lateral height mismatch below vehicles.
              if (
                projection.s >= zone.from
                && projection.s <= zone.to
                && Math.abs(projection.lateral) <= 28
              ) {
                return routeHeightAtS(projection.s);
              }
            }
            return terrainHeightAtWorld(x, z);
          },
          yOffset,
        );
      }
      continue;
    }
    const featureBounds = polygonBounds(polygon);
    const candidates = quads.filter((quad) => boundsOverlap(featureBounds, quad.bounds));

    if (!candidates.length) {
      // Transportation is a horizontal surface in the map plane.  Use the
      // same XZ triangulation as the clipped/structural branches; the former
      // generic 3D polygon projection could create a long stray triangle at
      // concave road and junction polygons.
      appendTerrainConformingXZSurface(
        polygon.map(([x, , z]) => [x, z]),
        positions,
        indices,
        terrainHeightAtWorld,
        yOffset,
      );
      continue;
    }

    for (const sourceTriangle of triangulatedXZ(polygon)) {
      let groundFragments = [sourceTriangle];
      const triangleBounds = {
        minX: Math.min(...sourceTriangle.map((point) => point[0])),
        maxX: Math.max(...sourceTriangle.map((point) => point[0])),
        minZ: Math.min(...sourceTriangle.map((point) => point[1])),
        maxZ: Math.max(...sourceTriangle.map((point) => point[1])),
      };

      for (const quad of candidates) {
        if (!boundsOverlap(triangleBounds, quad.bounds) || !groundFragments.length) continue;
        const remaining = [];
        for (const fragment of groundFragments) {
          const fragmentBounds = {
            minX: Math.min(...fragment.map((point) => point[0])),
            maxX: Math.max(...fragment.map((point) => point[0])),
            minZ: Math.min(...fragment.map((point) => point[1])),
            maxZ: Math.max(...fragment.map((point) => point[1])),
          };
          if (!boundsOverlap(fragmentBounds, quad.bounds)) {
            remaining.push(fragment);
            continue;
          }
          const partition = partitionPolygonByConvex(fragment, quad.polygon);
          for (const inside of partition.inside) {
            appendXZSurface(
              inside,
              positions,
              indices,
              (x, z) => {
                const projection = path.closestS([x, z], quad.centerS, 14);
                return routeHeightAtS(projection.s);
              },
              yOffset,
            );
          }
          remaining.push(...partition.outside);
        }
        groundFragments = remaining;
      }

      for (const fragment of groundFragments) {
        appendTerrainConformingXZSurface(fragment, positions, indices, terrainHeightAtWorld, yOffset);
      }
    }
  }

  if (!indices.length) return null;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  const mesh = new THREE.Mesh(geometry, material);
  mesh.userData.structuralLaneReplacement = true;
  return mesh;
}

export function terrainGridMesh(
  grid,
  roadFeatures = [],
  path = null,
  bridges = [],
  rivers = [],
  waterPolygons = [],
) {
  if (!grid || !Array.isArray(grid.heights)) return null;
  const width = Number(grid.width);
  const height = Number(grid.height);
  const [originX, originZ] = grid.origin ?? [];
  const [stepX, stepZ] = Array.isArray(grid.spacing) ? grid.spacing : [grid.spacing, grid.spacing];
  if (!(width >= 2 && height >= 2) || grid.heights.length !== width * height) return null;
  const positions = [];
  const indices = [];
  const riverDips = path ? buildRiverDips(path, bridges, rivers) : [];
  const waterBankMeters = 14;
  const waterZones = (waterPolygons ?? [])
    .filter((item) => item?.name && Array.isArray(item.polygon) && item.polygon.length >= 3)
    .map((item) => {
      const xs = item.polygon.map((p) => p[0]);
      const zs = item.polygon.map((p) => p[1]);
      return {
        polygon: item.polygon,
        minX: Math.min(...xs) - waterBankMeters,
        maxX: Math.max(...xs) + waterBankMeters,
        minZ: Math.min(...zs) - waterBankMeters,
        maxZ: Math.max(...zs) + waterBankMeters,
      };
    });
  const waterPolygonDipAt = (x, z) => {
    if (!waterZones.length) return 0;
    let best = 0;
    for (const zone of waterZones) {
      if (x < zone.minX || x > zone.maxX || z < zone.minZ || z > zone.maxZ) continue;
      if (pointInPolygon([x, z], zone.polygon)) return RIVER_TERRAIN_DIP_DEPTH;
      let minDist2 = Infinity;
      const poly = zone.polygon;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const ax = poly[j][0], az = poly[j][1];
        const vx = poly[i][0] - ax, vz = poly[i][1] - az;
        const l2 = vx * vx + vz * vz;
        const t = l2 <= 1e-12 ? 0 : Math.max(0, Math.min(1, ((x - ax) * vx + (z - az) * vz) / l2));
        const d2 = (x - (ax + vx * t)) ** 2 + (z - (az + vz * t)) ** 2;
        if (d2 < minDist2) minDist2 = d2;
      }
      const dist = Math.sqrt(minDist2);
      if (dist < waterBankMeters) {
        const u = (waterBankMeters - dist) / waterBankMeters;
        const smooth = u * u * (3 - 2 * u);
        best = Math.max(best, smooth * RIVER_TERRAIN_DIP_DEPTH);
      }
    }
    return best;
  };
  const roads = roadFeatureIndex(
    roadFeatures,
    originX,
    originZ,
    stepX,
    stepZ,
    width,
    height,
  );
  const carvedHeights = new Float32Array(width * height);
  for (let iz = 0; iz < height; iz++) {
    const z = originZ + iz * stepZ;
    for (let ix = 0; ix < width; ix++) {
      const x = originX + ix * stepX;
      const idx = iz * width + ix;
      const dip = Math.max(riverDipDepthAt(x, z, riverDips), waterPolygonDipAt(x, z));
      carvedHeights[idx] = Number(grid.heights[idx] ?? 0) - dip;
    }
  }
  const heightAtGrid = (ix, iz) => carvedHeights[iz * width + ix];
  const heightAtTriangle = (point, triangle, values) => {
    const [a, b, c] = triangle;
    const denominator = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
    if (Math.abs(denominator) < 1e-9) return values[0];
    const wa = ((b[1] - c[1]) * (point[0] - c[0]) + (c[0] - b[0]) * (point[1] - c[1])) / denominator;
    const wb = ((c[1] - a[1]) * (point[0] - c[0]) + (a[0] - c[0]) * (point[1] - c[1])) / denominator;
    const wc = 1 - wa - wb;
    return wa * values[0] + wb * values[1] + wc * values[2];
  };
  const sourceTriangles = new WeakMap();
  const trianglesFor = (feature) => {
    if (!sourceTriangles.has(feature)) {
      sourceTriangles.set(feature, triangulatedXZ(feature.polygon ?? []));
    }
    return sourceTriangles.get(feature);
  };
  const appendTriangle = (triangle, values, candidates) => {
    // Subtract every PLATEAU transportation triangle in sequence. This is a
    // true polygon union by repeated difference, so overlapping TrafficArea
    // rings cannot leave terrain slivers or require a jagged OSM route mask.
    let groundFragments = [triangle];
    for (const feature of candidates ?? []) {
      for (const roadTriangle of trianglesFor(feature)) {
        if (!groundFragments.length) break;
        const roadBounds = {
          minX: Math.min(...roadTriangle.map((point) => point[0])),
          maxX: Math.max(...roadTriangle.map((point) => point[0])),
          minZ: Math.min(...roadTriangle.map((point) => point[1])),
          maxZ: Math.max(...roadTriangle.map((point) => point[1])),
        };
        const next = [];
        for (const fragment of groundFragments) {
          const fragmentBounds = {
            minX: Math.min(...fragment.map((point) => point[0])),
            maxX: Math.max(...fragment.map((point) => point[0])),
            minZ: Math.min(...fragment.map((point) => point[1])),
            maxZ: Math.max(...fragment.map((point) => point[1])),
          };
          if (!boundsOverlap(fragmentBounds, roadBounds)) {
            next.push(fragment);
            continue;
          }
          next.push(...partitionPolygonByConvex(fragment, roadTriangle).outside);
        }
        groundFragments = next;
      }
    }
    for (const fragment of groundFragments) {
      appendXZSurface(
        fragment,
        positions,
        indices,
        (x, z) => heightAtTriangle([x, z], triangle, values),
      );
    }
  };

  for (let iz = 0; iz < height - 1; iz++) {
    for (let ix = 0; ix < width - 1; ix++) {
      const x = originX + ix * stepX;
      const z = originZ + iz * stepZ;
      const a = [x, z];
      const b = [x + stepX, z];
      const c = [x, z + stepZ];
      const d = [x + stepX, z + stepZ];
      const candidates = roads.get(`${ix}:${iz}`) ?? [];
      appendTriangle([a, c, b], [heightAtGrid(ix, iz), heightAtGrid(ix, iz + 1), heightAtGrid(ix + 1, iz)], candidates);
      appendTriangle([b, c, d], [heightAtGrid(ix + 1, iz), heightAtGrid(ix, iz + 1), heightAtGrid(ix + 1, iz + 1)], candidates);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return new THREE.Mesh(
    geometry,
    new THREE.MeshLambertMaterial({ color: 0x798b66, side: THREE.DoubleSide }),
  );
}

function detailedShell(building) {
  const surfaces = Array.isArray(building.surfaces) ? building.surfaces : [];
  const values = surfaces.flatMap((surface) => surface.map((point) => point[1]));
  if (surfaces.length < 4 || values.length < 12) return null;
  const low = Math.min(...values);
  const spread = Math.max(...values) - low;
  const expected = Math.max(1.5, Number(building.height ?? 6) * 0.3);
  if (spread < expected) return null;
  let vertical = 0;
  let roof = 0;
  for (const surface of surfaces) {
    const ys = surface.map((point) => point[1]);
    const surfaceSpread = Math.max(...ys) - Math.min(...ys);
    if (surfaceSpread >= expected * 0.65) vertical++;
    else if (surfaceSpread < 1.2 && ys.reduce((sum, value) => sum + value, 0) / ys.length > low + expected * 0.6) roof++;
  }
  return vertical >= 2 && roof >= 1 ? surfaces : null;
}

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) * 0.5;
}

function appendBuilding(building, positions, indices, heightAt, collisions) {
  const footprint = building.footprint ?? [];
  if (footprint.length < 3) return;
  const center = building.center ?? footprint.reduce((sum, point) => [sum[0] + point[0] / footprint.length, sum[1] + point[1] / footprint.length], [0, 0]);
  const terrainSamples = heightAt
    ? [heightAt(center[0], center[1]), ...footprint.map(([x, z]) => heightAt(x, z))]
    : [];
  const targetBase = heightAt ? median(terrainSamples) : Number(building.baseHeight ?? 0);
  const shell = detailedShell(building);
  if (shell) {
    const sourceBase = Math.min(...shell.flatMap((surface) => surface.map((point) => point[1])));
    const delta = targetBase - sourceBase;
    const first = indices.length;
    for (const polygon of shell) appendSurface(polygon.map(([x, y, z]) => [x, y + delta, z]), positions, indices);
    if (collisions) {
      // Preserve openings and overhangs in a detailed shell before the citywide material merge.
      const vertices = [];
      for (let i = first; i < indices.length; i++) {
        const p = 3 * indices[i];
        vertices.push(positions[p], positions[p + 1], positions[p + 2]);
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3));
      collisions.addStaticObject(new THREE.Mesh(geometry));
    }
    return;
  }

  const base = positions.length / 3;
  const y0 = targetBase;
  const y1 = y0 + Math.max(2.8, Number(building.height ?? 6));
  collisions?.addPrism(footprint, y0, y1);
  const shape = footprint.map(([x, z]) => new THREE.Vector2(x, z));
  const faces = THREE.ShapeUtils.triangulateShape(shape, []);
  for (const [x, z] of footprint) positions.push(x, y0, z);
  for (const [x, z] of footprint) positions.push(x, y1, z);
  const n = footprint.length;
  for (const face of faces) {
    indices.push(base + face[2] + n, base + face[1] + n, base + face[0] + n);
    indices.push(base + face[0], base + face[1], base + face[2]);
  }
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    indices.push(base + i, base + j, base + j + n, base + i, base + j + n, base + i + n);
  }
}

function distToClosedPolygonEdge(x, z, polygon) {
  let best = Infinity;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[j];
    const b = polygon[i];
    const abx = b[0] - a[0];
    const abz = b[1] - a[1];
    const ab2 = abx * abx + abz * abz || 1e-9;
    const t = Math.max(0, Math.min(1, ((x - a[0]) * abx + (z - a[1]) * abz) / ab2));
    best = Math.min(best, Math.hypot(x - (a[0] + abx * t), z - (a[1] + abz * t)));
  }
  return best;
}

export function prepareExclusions(exclusions) {
  return (exclusions ?? []).map((entry) => {
    if (!entry) return entry;
    if (entry.type === "polygon" && Array.isArray(entry.polygon) && entry.polygon.length >= 3) {
      const margin = Number(entry.margin ?? 0);
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const [x, z] of entry.polygon) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      return {
        ...entry,
        margin,
        _bounds: { minX: minX - margin, maxX: maxX + margin, minZ: minZ - margin, maxZ: maxZ + margin },
      };
    }
    if (entry.type === "polyline" && Array.isArray(entry.points) && entry.points.length >= 2) {
      const hw = Number(entry.halfWidth ?? 0);
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const [x, z] of entry.points) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      return {
        ...entry,
        halfWidth: hw,
        _bounds: { minX: minX - hw, maxX: maxX + hw, minZ: minZ - hw, maxZ: maxZ + hw },
      };
    }
    return entry;
  });
}

export function isBuildingExcluded(building, exclusions) {
  const center = building.center ?? [0, 0];
  const cx = center[0];
  const cz = center[1];
  return (exclusions ?? []).some((entry) => {
    if (!entry) return false;
    if (entry.buildingClass != null && building.attributes?.class !== entry.buildingClass) return false;
    if (entry.maxHeight != null && Number(building.height ?? Infinity) > entry.maxHeight) return false;
    if (entry.maxStoreys != null && Number(building.attributes?.storeysAboveGround ?? 0) > entry.maxStoreys) return false;

    if (entry.type === "obb") {
      const dx = cx - entry.x;
      const dz = cz - entry.z;
      const ry = entry.rotationY ?? 0;
      const c = Math.cos(ry);
      const s = Math.sin(ry);
      const lx = dx * c - dz * s;
      const lz = dx * s + dz * c;
      return Math.abs(lx) <= entry.halfW && Math.abs(lz) <= entry.halfD;
    }

    if (entry.type === "polygon") {
      if (!Array.isArray(entry.polygon) || entry.polygon.length < 3) return false;
      const b = entry._bounds;
      if (b && (cx < b.minX || cx > b.maxX || cz < b.minZ || cz > b.maxZ)) return false;
      if (pointInPolygon(center, entry.polygon)) return true;
      const margin = Number(entry.margin ?? 0);
      return margin > 0 && distToClosedPolygonEdge(cx, cz, entry.polygon) < margin;
    }

    if (entry.type === "polyline") {
      if (!Array.isArray(entry.points) || entry.points.length < 2) return false;
      const b = entry._bounds;
      if (b && (cx < b.minX || cx > b.maxX || cz < b.minZ || cz > b.maxZ)) return false;
      return distToPolyline(cx, cz, entry.points) < Number(entry.halfWidth ?? 0);
    }

    return (cx - entry.x) ** 2 + (cz - entry.z) ** 2 < entry.r ** 2;
  });
}

function buildingMeshes(document, exclusions, heightAt, collisions) {
  const BUILDING_CHUNK_SIZE = 450;
  const groups = new Map();
  const preparedExclusions = prepareExclusions(exclusions);
  for (const building of document.features ?? []) {
    if (isBuildingExcluded(building, preparedExclusions)) continue;
    const name = building.material ?? "lowrise";
    const anchor = building.center ?? building.footprint?.[0] ?? [0, 0];
    const cx = Math.floor((anchor[0] ?? 0) / BUILDING_CHUNK_SIZE);
    const cz = Math.floor((anchor[1] ?? 0) / BUILDING_CHUNK_SIZE);
    const key = `${name}:${cx},${cz}`;
    if (!groups.has(key)) groups.set(key, { name, cx, cz, positions: [], indices: [] });
    const target = groups.get(key);
    appendBuilding(building, target.positions, target.indices, heightAt, collisions);
  }
  const sourceMaterials = { ...DEFAULT_MATERIALS, ...(document.materials ?? {}) };
  const materialsByName = new Map();
  const meshes = [];
  for (const data of groups.values()) {
    if (!data.indices.length) continue;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(data.positions, 3));
    geometry.setIndex(data.indices);
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    let material = materialsByName.get(data.name);
    if (!material) {
      material = new THREE.MeshLambertMaterial({ color: colorValue(sourceMaterials[data.name], DEFAULT_MATERIALS.lowrise) });
      materialsByName.set(data.name, material);
    }
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `plateau-buildings:${data.name}:${data.cx},${data.cz}`;
    meshes.push(mesh);
  }
  return meshes;
}

function furnitureGroup(features, heightAt) {
  const signals = (features ?? []).filter((feature) => feature.kind === "traffic-signal");
  if (!signals.length) return null;
  const group = new THREE.Group();
  group.name = "plateau-city-furniture";
  const poleGeometry = new THREE.CylinderGeometry(0.07, 0.09, 3.4, 8);
  const poleMaterial = new THREE.MeshLambertMaterial({ color: 0x555555 });
  const headGeometry = new THREE.BoxGeometry(0.28, 0.8, 0.22);
  const headMaterial = new THREE.MeshLambertMaterial({ color: 0x262626 });
  for (const feature of signals) {
    const [x, sourceY, z] = feature.position;
    const y = heightAt ? heightAt(x, z) : sourceY;
    const pole = new THREE.Mesh(poleGeometry, poleMaterial);
    pole.position.set(x, y + 1.7, z);
    const head = new THREE.Mesh(headGeometry, headMaterial);
    head.position.set(x, y + 3.25, z);
    group.add(pole, head);
  }
  return group;
}

async function fetchJson(url) {
  const response = await fetch(url, { cache: "no-cache" });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}: ${url}`);
  return response.json();
}

export class PlateauWorldRenderer {
  constructor(scene, options = {}) {
    this.scene = scene;
    this.exclusions = options.exclusions ?? [];
    this.collisions = options.collisions;
    this.enabled = options.enabled ?? {};
    this.terrainHeightAtWorld = options.terrainHeightAtWorld;
    this.roadHeightAtWorld = options.roadHeightAtWorld ?? options.terrainHeightAtWorld;
    this.routeHeightAtS = options.routeHeightAtS;
    this.routePath = options.routePath;
    this.routeData = options.routeData;
    this.groups = [];
  }

  async load(manifest) {
    const layers = new Map((manifest.layers ?? []).map((layer) => [layer.id, layer]));
    const wanted = ["terrain", "transportation", "osm-road-overlays", "water", "vegetation", "bridges", "buildings", "furniture"]
      .filter((id) => this.enabled[id] !== false && layers.get(id)?.url)
      .filter((id) => id !== "terrain" || layers.get(id)?.geometry === "connected-grid");
    const documents = Object.fromEntries(await Promise.all(wanted.map(async (id) => [id, await fetchJson(layers.get(id).url)])));

    const structuralZones = structuralRoadZones(this.routePath, this.routeData);
    const transportationFeatures = documents.transportation?.features ?? [];
    const terrain = terrainGridMesh(
      documents.terrain?.grid,
      documents.transportation?.features,
      this.routePath,
      this.routeData?.bridges ?? [],
      this.routeData?.rivers ?? [],
      this.routeData?.waterPolygons ?? [],
    );
    if (terrain) this.add("terrain", terrain);
    if (documents.transportation) {
      const byKind = transportationFeatures.reduce((acc, feature) => {
        (acc[feature.kind ?? "road"] ??= []).push(feature);
        return acc;
      }, {});
      const materials = {
        road: new THREE.MeshLambertMaterial({ color: 0x55585a, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1 }),
        lane: new THREE.MeshLambertMaterial({ color: 0x515456, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1 }),
        intersection: new THREE.MeshLambertMaterial({ color: 0x4c4f51, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1 }),
        sidewalk: new THREE.MeshLambertMaterial({ color: 0x99958d, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1 }),
        island: new THREE.MeshLambertMaterial({ color: 0x8c8b82, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1 }),
      };
      // Edit the original PLATEAU transportation mesh: only the bridge-lane
      // portion is moved to elevationAt(s), while the same portion is removed
      // from ground level. No additional road-coloured plate is generated.
      for (const [kind, features] of Object.entries(byKind)) {
        this.add(`transportation:${kind}`, transportationSurfaceMesh(
          features,
          materials[kind] ?? materials.road,
          this.terrainHeightAtWorld,
          this.routePath,
          this.routeData,
          this.routeHeightAtS,
          structuralZones,
        ));
      }
      for (const mesh of plateauRouteMarkingMeshes(this.routePath, this.routeData, this.routeHeightAtS)) {
        this.add(mesh.name, mesh);
      }
      for (const mesh of drivingSurfacePatchMeshes(this.routeData?.drivingNetwork)) this.add(mesh.name, mesh);
      const streetscapeDefs = this.routeData?.definitions?.streetscape ?? null;
      for (const mesh of compiledRoadDetailMeshes(this.routeData?.drivingNetwork, this.terrainHeightAtWorld, this.routePath, streetscapeDefs)) this.add(mesh.name, mesh);
      this.add("osm-median-furnishings", createMedianFurnishingsGroup(this.routeData?.drivingNetwork, streetscapeDefs?.MEDIANS, this.collisions));
    }
    if (documents["osm-road-overlays"]) {
      // Road markings come from the compiled driving network above. Ignore
      // legacy OSM line overlays, which otherwise draw a second white/yellow
      // line on top of the generated marking.
      const overlayFeatures = (documents["osm-road-overlays"].features ?? [])
        .filter((feature) => feature.kind === "sidewalk");
      const byKind = overlayFeatures.reduce((acc, feature) => {
        (acc[feature.kind ?? "lane-divider"] ??= []).push(feature);
        return acc;
      }, {});
      const materials = {
        centerline: new THREE.MeshLambertMaterial({ color: 0xd8a017, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2 }),
        "lane-divider": new THREE.MeshLambertMaterial({ color: 0xf4f4f0, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2 }),
        sidewalk: new THREE.MeshLambertMaterial({ color: 0xcfd2cc, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2 }),
      };
      for (const [kind, features] of Object.entries(byKind)) {
        this.add(`osm-road-overlay:${kind}`, surfaceMesh(
          features,
          materials[kind] ?? materials["lane-divider"],
          this.roadHeightAtWorld,
          kind === "sidewalk" ? 0.045 : 0.065,
          true,
        ));
      }
    }
    if (documents.water) this.add("water", surfaceMesh(documents.water.features, new THREE.MeshLambertMaterial({ color: 0x4b86a6, transparent: true, opacity: 0.78, side: THREE.DoubleSide }), this.terrainHeightAtWorld, -0.12));
    if (documents.vegetation) this.add("vegetation", surfaceMesh(documents.vegetation.features, new THREE.MeshLambertMaterial({ color: 0x547448, side: THREE.DoubleSide }), this.terrainHeightAtWorld, 0.025));
    if (documents.bridges) this.add("bridges", surfaceMesh(documents.bridges.features, new THREE.MeshLambertMaterial({ color: 0x777777, side: THREE.DoubleSide }), this.roadHeightAtWorld, 0.02));
    if (documents.buildings) for (const mesh of buildingMeshes(documents.buildings, this.exclusions, this.terrainHeightAtWorld, this.collisions)) this.add(mesh.name, mesh);
    if (documents.furniture) this.add("furniture", furnitureGroup(documents.furniture.features, this.roadHeightAtWorld));

    return {
      groups: this.groups,
      counts: Object.fromEntries(Object.entries(documents).map(([id, doc]) => [id, (doc.features ?? doc.triangles ?? doc.grid?.heights ?? []).length])),
      hasPlateauBuildings: Boolean(documents.buildings?.features?.length),
      hasConnectedTerrain: Boolean(terrain),
      roadFeatures: transportationFeatures,
      sidewalkFeatures: (documents["osm-road-overlays"]?.features ?? []).filter((feature) => feature.kind === "sidewalk"),
    };
  }

  add(name, object) {
    if (!object) return;
    object.name ||= `plateau:${name}`;
    this.scene.add(object);
    if (object.userData.obstacle || name === "furniture") this.collisions?.addStaticObject(object);
    this.groups.push(object);
  }
}

export async function loadWorldManifest(url) {
  const manifest = await fetchJson(url);
  if (manifest.status !== "ready") throw new Error(`World manifest is not ready (${manifest.status ?? "unknown"})`);
  return manifest;
}
