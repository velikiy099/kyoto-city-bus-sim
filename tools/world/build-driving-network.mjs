#!/usr/bin/env node
/**
 * Compile the OSM route semantics onto authoritative PLATEAU transportation
 * surfaces.  Nothing in the simulator is allowed to re-snap this route: a
 * missing or ambiguous surface is a map-build error.
 */
import { CFG } from "../../src/config.js";
import fs from "node:fs";
import path from "node:path";
import { valueAfter, writeJson } from "./lib.mjs";
import { loadPipelineContext, routeIdFromArgv } from "../lib/pipeline-context.mjs";
import { DRIVING_NETWORK_VERSION, OSM_ROAD_SOURCE_VERSION, TRAFFIC_GRAPH_VERSION } from "../lib/road-data-versions.mjs";
import { extractWorldRouteFeatures } from "../lib/world-route-features.mjs";
import { routeMarkingVisits, setMarkedPriorityRoads } from "../lib/marked-priority-roads.mjs";
import { bindApproachControls, setApproachControls } from "../lib/junction-controls.mjs";
import { buildGuidedConnectorPolyline, compilePavementArrows, latLonToXZ } from "../lib/channelization-geometry.mjs";
import {
  buildLaneProfileZebraIslands,
  evaluateLaneProfile,
  laneProfileSplitOffsets,
  profileMaxLanes,
  projectPointToWay,
} from "../lib/lane-profiles.mjs";
import {
  compileJunctionGuideLines,
  compileJunctionIslands,
  findConnectorGuide,
} from "../lib/junction-layouts.mjs";
import { RoutePath } from "../../src/route/path.js";
import { bindPaintedStopSigns, projectRouteStopLines } from "../../src/world/traffic/stopLines.js";
import { buildRoadStopLines, dividedSignalLinks } from "../../src/world/traffic/roadStopLines.js";
import { buildRoadLaneMarkings, buildCrosswalkOBBs, crosswalkContains } from "../../src/world/traffic/roadLaneMarkings.js";
import { archedDeckElevation } from "../../src/route/structureProfiles.js";

const ctx = loadPipelineContext(routeIdFromArgv());
const cfg = ctx.worldConfig;
const PATCHES_ROADS = ctx.patches.roads;
const PATCHES_INTERSECTIONS = ctx.patches.intersections ?? {};
const PATCHES_STRUCTURES = ctx.patches.structures;
const PATCHES_TURNAROUNDS = ctx.patches.terminusTurnarounds;
const PATCHES_SIGNALS = ctx.patches.signals ?? {};
const SIGNAL_LAYOUTS = PATCHES_SIGNALS.SIGNALS ?? [];
const LANE_PROFILES = PATCHES_ROADS.LANE_PROFILES ?? [];
const NO_PHYSICAL_MEDIAN_WAY_IDS = new Set((PATCHES_ROADS.NO_PHYSICAL_MEDIAN_WAY_IDS ?? []).map(Number));
const EXTRA_MEDIAN_WAY_PAIRS = PATCHES_ROADS.EXTRA_MEDIAN_WAY_PAIRS ?? [];
const JUNCTION_LAYOUTS = PATCHES_INTERSECTIONS.JUNCTION_LAYOUTS ?? [];
const TURN_RESTRICTIONS = PATCHES_INTERSECTIONS.TURN_RESTRICTIONS ?? [];
const TURN_LANE_EXCEPTIONS = PATCHES_INTERSECTIONS.TURN_LANE_EXCEPTIONS ?? [];
const routeFile = path.resolve(valueAfter("--route") ?? ctx.resolveRoot(cfg.osm.generatedRoute));
const transportFile = path.resolve(valueAfter("--transportation") ?? ctx.resolveRoot(cfg.output.plateauTransportation));
const terrainFile = path.resolve(valueAfter("--terrain") ?? ctx.resolveRoot(cfg.output.plateauTerrain));
const outputFile = path.resolve(valueAfter("--output") ?? ctx.resolveRoot(cfg.output.drivingNetwork));
const osmSourceFile = path.resolve(valueAfter("--osm-source") ?? ctx.resolveRoot(cfg.output.osmVisualSource));
const buildingsFile = ctx.resolveRoot(cfg.output.plateauBuildings);
const osmOverlaysFile = ctx.resolveRoot(cfg.output.osmOverlays);
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const route = read(routeFile);
const transport = read(transportFile);
const terrain = read(terrainFile).grid;
const osmSource = read(osmSourceFile);
if (!(osmSource.version >= OSM_ROAD_SOURCE_VERSION) || !Array.isArray(osmSource.junctionControls)) {
  throw new Error(`道路標識を含むOSM生成データが必要です。npm run build-data -- --route-id ${ctx.routeId}`);
}
const worldFeatures = extractWorldRouteFeatures({
  route,
  osmSource,
  region: ctx.region,
  patches: ctx.patches,
});
const TRAFFIC_BRANCH_METERS = Number(cfg.osm.trafficBranchMeters ?? 250);

const DN_DEFAULTS = PATCHES_STRUCTURES.DRIVING_NETWORK_DEFAULTS ?? {};
const CELL = DN_DEFAULTS.CELL ?? 40;
const SNAP_LIMIT = DN_DEFAULTS.SNAP_LIMIT ?? 12;
const BUS_HALF_WIDTH = DN_DEFAULTS.BUS_HALF_WIDTH ?? 1.28;
const LANE_WIDTH = DN_DEFAULTS.LANE_WIDTH ?? 3.2;
const key = (x, z) => `${Math.floor(x / CELL)}:${Math.floor(z / CELL)}`;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function area(points) {
  let value = 0;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++)
    value += points[j][0] * points[i][1] - points[i][0] * points[j][1];
  return value / 2;
}

function contains(points, x, z) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, zi] = points[i];
    const [xj, zj] = points[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

function nearestOnSegment(x, z, a, b) {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const t = clamp(((x - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz || 1), 0, 1);
  const q = [a[0] + dx * t, a[1] + dz * t];
  return { point: q, distance: Math.hypot(x - q[0], z - q[1]), t };
}

function nearestBoundary(feature, x, z) {
  let best = { point: null, distance: Infinity };
  for (let i = 0, j = feature.points.length - 1; i < feature.points.length; j = i++) {
    const hit = nearestOnSegment(x, z, feature.points[j], feature.points[i]);
    if (hit.distance < best.distance) best = hit;
  }
  return best;
}

function inwardPoint(feature, boundary) {
  const dx = feature.center[0] - boundary[0];
  const dz = feature.center[1] - boundary[1];
  const length = Math.hypot(dx, dz) || 1;
  for (let d = 0.08; d <= 8; d += 0.08) {
    const point = [boundary[0] + (dx / length) * d, boundary[1] + (dz / length) * d];
    if (contains(feature.points, point[0], point[1])) return point;
  }
  // Concave carriageway polygons can have a vertex-average outside the local
  // strip (for example at a tapered slip-road end). Search a small radial fan
  // around the nearest boundary point before treating the surface as invalid.
  for (let angle = 0; angle < Math.PI * 2; angle += Math.PI / 12) {
    for (let d = 0.08; d <= 8; d += 0.08) {
      const point = [boundary[0] + Math.cos(angle) * d, boundary[1] + Math.sin(angle) * d];
      if (contains(feature.points, point[0], point[1])) return point;
    }
  }
  return null;
}

const features = (transport.features ?? [])
  .filter((f) => ["road", "lane", "intersection", "sidewalk"].includes(f.kind) && (f.polygon?.length ?? 0) >= 3)
  .map((f) => {
    const points = f.polygon.map(([x, , z]) => [x, z]);
    const xs = points.map((p) => p[0]);
    const zs = points.map((p) => p[1]);
    return {
      id: f.id,
      gmlId: f.source?.gmlId ?? f.id,
      kind: f.kind,
      points,
      center: [xs.reduce((a, b) => a + b, 0) / xs.length, zs.reduce((a, b) => a + b, 0) / zs.length],
      bounds: { minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) },
      area: Math.abs(area(points)),
    };
  });
const cells = new Map();
for (const feature of features) {
  for (let x = Math.floor(feature.bounds.minX / CELL); x <= Math.floor(feature.bounds.maxX / CELL); x++) {
    for (let z = Math.floor(feature.bounds.minZ / CELL); z <= Math.floor(feature.bounds.maxZ / CELL); z++) {
      const k = `${x}:${z}`;
      if (!cells.has(k)) cells.set(k, []);
      cells.get(k).push(feature);
    }
  }
}

function candidates(x, z) {
  const all = new Map();
  for (let radius = 0; radius <= 1; radius++) {
    for (let ix = Math.floor(x / CELL) - radius; ix <= Math.floor(x / CELL) + radius; ix++) {
      for (let iz = Math.floor(z / CELL) - radius; iz <= Math.floor(z / CELL) + radius; iz++) {
        for (const feature of cells.get(`${ix}:${iz}`) ?? []) all.set(feature.id, feature);
      }
    }
    if (all.size) break;
  }
  return [...all.values()];
}

function snapToSurface(x, z, previousId = null) {
  const nearby = candidates(x, z);
  const inside = nearby.filter((f) => f.kind !== "sidewalk" && contains(f.points, x, z));
  if (inside.length) {
    const selected = inside.find((f) => f.id === previousId)
      ?? inside.sort((a, b) => (a.kind === "intersection") - (b.kind === "intersection") || a.area - b.area)[0];
    return { point: [x, z], feature: selected };
  }
  const ranked = nearby.filter((feature) => feature.kind !== "sidewalk")
    .map((feature) => ({ feature, ...nearestBoundary(feature, x, z) }))
    .sort((a, b) => a.distance - b.distance || (a.feature.id === previousId ? -1 : 1));
  const best = ranked[0];
  if (!best || best.distance > SNAP_LIMIT) {
    throw new Error(`PLATEAU road coverage missing at ${x.toFixed(2)},${z.toFixed(2)} (nearest=${best?.distance?.toFixed(2) ?? "none"}m)`);
  }
  const point = inwardPoint(best.feature, best.point);
  if (!point) throw new Error(`PLATEAU road polygon cannot accept route point: ${best.feature.id} @ ${x.toFixed(3)},${z.toFixed(3)} nearest=${best.distance.toFixed(3)}`);
  return { point, feature: best.feature };
}

function gridHeight(x, z) {
  const [ox, oz] = terrain.origin;
  const [sx, sz] = terrain.spacing;
  const gx = clamp((x - ox) / sx, 0, terrain.width - 1);
  const gz = clamp((z - oz) / sz, 0, terrain.height - 1);
  const ix = Math.min(terrain.width - 2, Math.floor(gx));
  const iz = Math.min(terrain.height - 2, Math.floor(gz));
  const tx = gx - ix;
  const tz = gz - iz;
  const at = (a, b) => Number(terrain.heights[b * terrain.width + a] ?? 0);
  const a = at(ix, iz), b = at(ix + 1, iz), c = at(ix, iz + 1), d = at(ix + 1, iz + 1);
  return tx + tz <= 1 ? a + (b - a) * tx + (c - a) * tz : d + (c - d) * (1 - tx) + (b - d) * (1 - tz);
}

function sectionAt(s) {
  return worldFeatures.roadSections.find((section) => s >= section.from && s < section.to)
    ?? worldFeatures.roadSections.at(-1)
    ?? { from: 0, to: Infinity, lanes: 2, lanesF: 1, lanesB: 1, wL: 4, wR: 4, center: "line" };
}
// Generate the route road centre first. Physical lanes are derived together
// from one cross-section of that selected PLATEAU surface; no lane is snapped
// independently to whichever nearby polygon happens to contain it.
const rawRoute = route.path;
const firstPlatform = route.stops?.[0]?.platform;
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const nearestPointIndex = (points, point) => points.reduce((best, candidate, index) => {
  const d = distance(candidate, point);
  return d < best.distance ? { index, distance: d } : best;
}, { index: 0, distance: Infinity });
function resample(points, spacing = 2) {
  const sampled = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    const length = distance(a, b);
    const count = Math.max(1, Math.ceil(length / spacing));
    for (let step = 1; step <= count; step++) {
      const t = step / count;
      sampled.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return sampled;
}

function effectiveLaneOverride(wayId) {
  return PATCHES_ROADS.WAY_LANE_OVERRIDES?.[String(wayId)] ?? null;
}
function effectiveMaxspeedOverride(wayId) {
  const value = PATCHES_ROADS.WAY_MAXSPEED_OVERRIDES?.[String(wayId)];
  return Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;
}
function filletCorner(prev, corner, next, radius = 6, steps = 4) {
  const dx1 = prev[0] - corner[0], dz1 = prev[1] - corner[1];
  const dx2 = next[0] - corner[0], dz2 = next[1] - corner[1];
  const len1 = Math.hypot(dx1, dz1), len2 = Math.hypot(dx2, dz2);
  if (len1 < 1 || len2 < 1) return [corner];
  const trim = Math.min(radius, len1 * 0.4, len2 * 0.4);
  const p0 = [corner[0] + (dx1 / len1) * trim, corner[1] + (dz1 / len1) * trim];
  const p2 = [corner[0] + (dx2 / len2) * trim, corner[1] + (dz2 / len2) * trim];
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps, u = 1 - t;
    pts.push([
      u * u * p0[0] + 2 * u * t * corner[0] + t * t * p2[0],
      u * u * p0[1] + 2 * u * t * corner[1] + t * t * p2[1],
    ]);
  }
  return pts;
}

// The route relation omits the one-way station loop.  Recover it from the two
// OSM oneway service ways connected to the first platform: the inbound branch
// ends at the berth, and the outbound branch leaves it and rejoins the route.
function nijoRotarySource() {
  if (!Array.isArray(firstPlatform)) return null;
  const oneWayRoads = (osmSource.stationRoads ?? []).filter((road) => road.tags?.oneway === "yes" && road.points?.length >= 2);
  const inbound = oneWayRoads
    .map((road) => ({ road, distance: distance(road.points.at(-1), firstPlatform) }))
    .filter((item) => item.distance <= SNAP_LIMIT)
    .sort((a, b) => a.distance - b.distance)[0]?.road;
  const outbound = oneWayRoads
    .map((road) => ({ road, distance: distance(road.points[0], firstPlatform) }))
    .filter((item) => item.distance <= SNAP_LIMIT)
    .sort((a, b) => a.distance - b.distance)[0]?.road;
  if (!inbound || !outbound || inbound.id === outbound.id) return null;
  const rejoin = nearestPointIndex(rawRoute, outbound.points.at(-1));
  if (rejoin.distance > SNAP_LIMIT) {
    throw new Error(`Nijo rotary cannot rejoin route (${rejoin.distance.toFixed(1)}m from OSM exit)`);
  }
  const centerline = resample([...inbound.points, ...outbound.points.slice(1)]);
  const rejoinRawS = rejoin.index * 2;
  const prefix = centerline.map((point, index) => ({
    point,
    rawS: rejoinRawS * (index / Math.max(1, centerline.length - 1)),
    overlay: "nijo-rotary",
  }));

  let afterRotary = rawRoute.slice(rejoin.index + 1).map((point, index) => ({
    point,
    rawS: (rejoin.index + 1 + index) * 2,
  }));
  const onewayPatches = PATCHES_ROADS.ONEWAY_CORRIDOR_PATCHES ?? [];
  let onewayMatch = null;
  for (const patch of onewayPatches) {
    const candidateRoad = (osmSource.roads ?? []).find((road) => Number(road.id) === Number(patch.eastboundWayId));
    if (candidateRoad?.points?.length >= 2 && distance(candidateRoad.points[0], outbound.points.at(-1)) <= 60) {
      onewayMatch = { patch, eastbound: candidateRoad };
      break;
    }
  }
  if (onewayMatch) {
    const oikePatch = onewayMatch.patch;
    const eastbound = onewayMatch.eastbound;
    if (eastbound?.points?.length >= 2) {
      const ebPts = eastbound.points;
      const junctionEnd = ebPts.at(-1);
      const nearestToJunction = nearestPointIndex(rawRoute, junctionEnd);
      // Join Senbon-dori cleanly past the corner rounding (~20 m south of junction)
      const senbonJoinIndex = Math.min(rawRoute.length - 2, nearestToJunction.index + 15);
      const senbonTarget = rawRoute[senbonJoinIndex];
      const entryCorner = ebPts[0];
      const exitPrev = ebPts.length >= 4 ? ebPts.at(-3) : ebPts.at(-2);
      const exitCorner = ebPts.at(-1);
      // Replace the sharp hairpin at the rotary-exit / Oike corner (ebPts[0]) with
      // a smooth ~14m fillet anchored well back on the outbound leg and onto Oike EB.
      const rotaryOutEnd = outbound.points.at(-1);
      const rotaryAnchorIdx = Math.max(0, centerline.length - 8);
      const trimStart = centerline[rotaryAnchorIdx];
      const oDx = ebPts[1][0] - entryCorner[0], oDz = ebPts[1][1] - entryCorner[1];
      const oLen = Math.hypot(oDx, oDz) || 1;
      const oTargetDist = Math.min(16, oLen * 0.85);
      const trimEnd = [
        entryCorner[0] + (oDx / oLen) * oTargetDist,
        entryCorner[1] + (oDz / oLen) * oTargetDist,
      ];
      // Use quadratic Bezier around the intersection corner rather than kissing the acute tip
      const ctrl = [
        (rotaryOutEnd[0] + entryCorner[0]) * 0.5,
        (rotaryOutEnd[1] + entryCorner[1]) * 0.5,
      ];
      const cornerCurve = [];
      for (let step = 0; step <= 10; step++) {
        const t = step / 10, u = 1 - t;
        cornerCurve.push([
          u * u * trimStart[0] + 2 * u * t * ctrl[0] + t * t * trimEnd[0],
          u * u * trimStart[1] + 2 * u * t * ctrl[1] + t * t * trimEnd[1],
        ]);
      }
      const prefixKeep = centerline.slice(0, rotaryAnchorIdx);
      const rDx1 = exitPrev[0] - exitCorner[0], rDz1 = exitPrev[1] - exitCorner[1];
      const rDx2 = senbonTarget[0] - exitCorner[0], rDz2 = senbonTarget[1] - exitCorner[1];
      const rLen1 = Math.hypot(rDx1, rDz1) || 1, rLen2 = Math.hypot(rDx2, rDz2) || 1;
      const rightTrim = Math.min(16, rLen1 * 0.85, rLen2 * 0.65);
      const rp0 = [exitCorner[0] + (rDx1 / rLen1) * rightTrim, exitCorner[1] + (rDz1 / rLen1) * rightTrim];
      const rp2 = [exitCorner[0] + (rDx2 / rLen2) * rightTrim, exitCorner[1] + (rDz2 / rLen2) * rightTrim];
      const senbonRightFillet = [];
      for (let step = 0; step <= 12; step++) {
        const t = step / 12, u = 1 - t;
        senbonRightFillet.push([
          u * u * rp0[0] + 2 * u * t * exitCorner[0] + t * t * rp2[0],
          u * u * rp0[1] + 2 * u * t * exitCorner[1] + t * t * rp2[1],
        ]);
      }
      const middlePts = ebPts.length >= 4 ? ebPts.slice(1, -2) : ebPts.slice(1, -1);
      const oikeRawPoly = [
        ...cornerCurve,
        ...middlePts,
        ...senbonRightFillet,
      ];
      const oikeSamples = resample(oikeRawPoly, 2);
      const totalPrefixPts = prefixKeep.length;
      prefix.length = 0;
      for (let index = 0; index < prefixKeep.length; index++) {
        prefix.push({
          point: prefixKeep[index],
          rawS: rejoinRawS * (index / Math.max(1, centerline.length - 1)),
          overlay: "nijo-rotary",
        });
      }
      const oikeStartRawS = rejoinRawS * (totalPrefixPts / Math.max(1, centerline.length - 1));
      const joinRawS = senbonJoinIndex * 2;
      const oikeOverride = effectiveLaneOverride(oikePatch.eastboundWayId);
      const senbonSection = sectionAt(joinRawS);
      const oikeCum = [0];
      for (let k = 1; k < oikeSamples.length; k++) {
        oikeCum.push(oikeCum[k - 1] + distance(oikeSamples[k - 1], oikeSamples[k]));
      }
      const oikeTotal = oikeCum.at(-1) || 1;
      const oikeTail = oikeSamples.map((pt, idx) => {
        const frac = oikeCum[idx] / oikeTotal;
        const rawS = oikeStartRawS + (joinRawS - oikeStartRawS) * frac;
        const stillInRotary = idx < 8;
        // Once south of exitCorner heading into Senbon-dori, hand off to Senbon section
        const pastCorner = distance(pt, exitCorner) < distance(senbonTarget, exitCorner) && Math.abs(pt[0] - senbonTarget[0]) < 6 && pt[1] > exitCorner[1] + 5;
        return {
          point: pt,
          rawS,
          ...(stillInRotary ? { overlay: "nijo-rotary" } : {}),
          ...(!stillInRotary && oikeOverride && !pastCorner ? { sectionOverride: oikeOverride, sourceWayId: Number(oikePatch.eastboundWayId) } : (!stillInRotary ? { sectionOverride: senbonSection } : {})),
        };
      });
      afterRotary = [
        ...oikeTail,
        ...rawRoute.slice(senbonJoinIndex).map((point, index) => ({ point, rawS: (senbonJoinIndex + index) * 2 })),
      ];
    }
  }

  const source = [...prefix, ...afterRotary];
  const tail = inbound.points.at(-2);
  const end = inbound.points.at(-1);
  const tx = end[0] - tail[0], tz = end[1] - tail[1];
  const length = Math.hypot(tx, tz) || 1;
  const nx = -tz / length, nz = tx / length;
  const platformLateral = (firstPlatform[0] - end[0]) * nx + (firstPlatform[1] - end[1]) * nz;
  const busLateral = platformLateral - Math.sign(platformLateral || -1) * (BUS_HALF_WIDTH + 0.9);
  return { source, inbound, outbound, rejoin, centerline, busLateral };
}

function applyTerminusTurnaround(baseSource) {
  const turnarounds = PATCHES_TURNAROUNDS.TERMINUS_TURNAROUNDS ?? [];
  const ts = route.terminalStop;
  const stopX = Array.isArray(ts) ? Number(ts[0]) : Number(ts?.x);
  const stopZ = Array.isArray(ts) ? Number(ts[1]) : Number(ts?.z);
  if (!Number.isFinite(stopX) || !Number.isFinite(stopZ)) return baseSource;
  const terminalStopName = route.stops?.at(-1)?.name ?? null;
  const tailPt = baseSource.at(-1)?.point;
  const cfgTurn = turnarounds.find((item) => {
    if (item.stopName && terminalStopName && item.stopName !== terminalStopName) return false;
    const radius = Number(item.corridorRadiusM ?? 250);
    return !tailPt || Math.hypot(tailPt[0] - stopX, tailPt[1] - stopZ) <= radius;
  }) ?? null;
  if (!cfgTurn) return baseSource;

  const entryX = stopX + Number(cfgTurn.entryXOffsetM ?? 22.5);
  const approachZ = stopZ + Number(cfgTurn.approachZOffsetM ?? -4.5);
  const r1 = Number(cfgTurn.entryRadiusM ?? 7.0);
  const southTurnZ = stopZ + Number(cfgTurn.southTurnZOffsetM ?? 9.0);
  const r2 = Number(cfgTurn.loopRadiusM ?? 6.6);
  const stopLaneX = stopX + Number(cfgTurn.stopXOffsetM ?? 2.3);
  const stopEndZ = stopZ + Number(cfgTurn.stopEndZOffsetM ?? -1.5);

  const tailSearchStart = Math.max(0, baseSource.length - 120);
  let cutIndex = baseSource.length - 1;
  let bestDist = Infinity;
  for (let i = tailSearchStart; i < baseSource.length; i++) {
    const pt = baseSource[i].point;
    if (pt[0] < entryX - 0.5) continue;
    const d = Math.hypot(pt[0] - entryX, pt[1] - (approachZ - 2.0));
    if (d < bestDist) {
      bestDist = d;
      cutIndex = i;
    }
  }
  const trimmed = baseSource.slice(0, cutIndex + 1);
  const baseRawS = trimmed.at(-1)?.rawS ?? 0;

  const arcPoints = (cx, cz, radius, a0, a1, steps = 16) => {
    const out = [];
    for (let i = 0; i <= steps; i++) {
      const a = a0 + (a1 - a0) * (i / steps);
      out.push([cx + Math.cos(a) * radius, cz + Math.sin(a) * radius]);
    }
    return out;
  };
  const bayPolyline = [
    [entryX, approachZ],
    ...arcPoints(entryX, approachZ + r1, r1, -Math.PI / 2, -Math.PI, 16).slice(1),
    [stopLaneX + 2 * r2, southTurnZ],
    ...arcPoints(stopLaneX + r2, southTurnZ, r2, 0, Math.PI, 24).slice(1),
    [stopLaneX, stopEndZ],
  ];
  const baySamples = resample(bayPolyline, 2);
  const terminusSection = {
    lanes: 1,
    lanesF: 1,
    lanesB: 0,
    wL: 2.3,
    wR: 2.3,
    center: "none",
    oneWay: true,
    sidewalk: "none",
    overlay: "terminus-bay",
    source: "OSM terminus turnaround bay",
  };
  const cum = [0];
  for (let k = 1; k < baySamples.length; k++) {
    cum.push(cum[k - 1] + distance(baySamples[k - 1], baySamples[k]));
  }
  const bayTail = baySamples.map((pt, idx) => ({
    point: pt,
    rawS: +(baseRawS + cum[idx] + 2).toFixed(3),
    overlay: "terminus-bay",
    sectionOverride: terminusSection,
  }));
  return [...trimmed, ...bayTail];
}

const nijoRotary = nijoRotarySource();
const raw = applyTerminusTurnaround(
  nijoRotary?.source ?? rawRoute.map((point, index) => ({ point, rawS: index * 2 })),
);
const center = [];
let previousFeature = null;
for (let i = 0; i < raw.length; i++) {
  const sample = raw[i];
  if (sample.overlay === "nijo-rotary" || sample.overlay === "terminus-bay") {
    center.push({ rawS: sample.rawS, x: sample.point[0], z: sample.point[1], feature: { id: `osm-${sample.overlay}` }, overlay: sample.overlay });
    continue;
  }
  const hit = snapToSurface(sample.point[0], sample.point[1], previousFeature?.id);
  previousFeature = hit.feature;
  center.push({ rawS: sample.rawS, x: hit.point[0], z: hit.point[1], feature: hit.feature });
}
// PLATEAU surfaces are split into many polygons.  Snapping every 2 m sample
// independently preserves tiny seams as violent kinks in the route.  Smooth
// only the PLATEAU correction vector relative to the original OSM axis; the
// OSM turns themselves therefore remain intact.
const rawCorrections = center.map((point, index) => ({
  x: point.x - raw[index].point[0],
  z: point.z - raw[index].point[1],
}));
const median = (values) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};
for (let index = 0; index < center.length; index++) {
  if (center[index].overlay) continue;
  const nearby = [];
  for (let offset = -10; offset <= 10; offset++) {
    const sample = center[index + offset];
    if (sample && !sample.overlay) nearby.push(rawCorrections[index + offset]);
  }
  center[index].x = raw[index].point[0] + median(nearby.map((item) => item.x));
  center[index].z = raw[index].point[1] + median(nearby.map((item) => item.z));
}

// Partial lane corrections are distances along a physical OSM way. Their
// start and end do not depend on where a service enters or leaves the street.
const sectionRanges = new Map();
for (const { wayId, fromNodeId, toNodeId, fromOffsetM = 0, ...override } of PATCHES_ROADS.SECTION_RANGE_OVERRIDES ?? []) {
  const road = osmSource.roads.find(w => w.id === wayId);
  if (!road) continue;
  const start = road.nodeIds.indexOf(fromNodeId), end = road.nodeIds.indexOf(toNodeId);
  if (start < 0 || end <= start) throw new Error(`Invalid lane correction on OSM way ${wayId}`);
  const cum = graphCum(road.points);
  if (!sectionRanges.has(wayId)) sectionRanges.set(wayId, []);
  sectionRanges.get(wayId).push({ from: cum[start] + fromOffsetM, to: cum[end], override });
}
const osmWayIndex = (osmSource.roads ?? [])
  .filter(road => road.points?.length >= 2 && (effectiveLaneOverride(road.id) || sectionRanges.has(road.id)))
  .map(road => {
    const xs = road.points.map(p => p[0]), zs = road.points.map(p => p[1]);
    return { road, cum: graphCum(road.points), minX: Math.min(...xs) - 20, maxX: Math.max(...xs) + 20,
      minZ: Math.min(...zs) - 20, maxZ: Math.max(...zs) + 20 };
  });
function matchedOverrideAt(x, z, tx, tz, wayId) {
  let best = null, bestScore = Infinity;
  for (const item of osmWayIndex) {
    if (wayId != null && item.road.id !== wayId) continue;
    if (x < item.minX || x > item.maxX || z < item.minZ || z > item.maxZ) continue;
    const pts = item.road.points;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const hit = nearestOnSegment(x, z, a, b);
      if (hit.distance > 16) continue;
      const length = item.cum[i] - item.cum[i - 1];
      const dot = wayId == null ? Math.abs(((b[0] - a[0]) * tx + (b[1] - a[1]) * tz) / (length || 1)) : 1;
      const score = hit.distance + (1 - dot) * 10;
      if (dot < 0.78 || score >= bestScore) continue;
      const along = item.cum[i - 1] + length * hit.t;
      const range = sectionRanges.get(item.road.id)?.find(r => along >= r.from && along <= r.to);
      best = range?.override ?? effectiveLaneOverride(item.road.id);
      bestScore = score;
    }
  }
  return best;
}

const osmRoadsById = new Map((osmSource.roads ?? []).map((road) => [Number(road.id), road]));
const laneProfileEntries = LANE_PROFILES
  .map((profile) => {
    const road = osmRoadsById.get(Number(profile.wayId));
    if (!road?.points?.length || road.points.length < 2) return null;
    const points = road.points.map(([x, z]) => [Number(x), Number(z)]);
    const cum = graphCum(points);
    return { profile, road, points, cum, length: cum.at(-1) };
  })
  .filter(Boolean);
const laneProfileByWayId = new Map(laneProfileEntries.map((entry) => [Number(entry.profile.wayId), entry]));

function matchLaneProfileAt(x, z, tx, tz, allowTurnFillet = false) {
  let best = null;
  let bestScore = Infinity;
  for (const entry of laneProfileEntries) {
    const proj = projectPointToWay(entry.points, entry.cum, x, z);
    if (proj.dist > 12 || proj.offsetM < 5 || proj.offsetM > entry.length - 5) continue;
    const dot = tx * proj.tx + tz * proj.tz;
    const minDot = allowTurnFillet ? 0.45 : 0.90;
    if (dot < minDot) continue;
    const score = proj.dist + (1 - dot) * 10;
    if (score < bestScore) {
      bestScore = score;
      best = { entry, proj, dot };
    }
  }
  return best;
}

const sampleProfileMatches = center.map((point, index) => {
  const sample = raw[index];
  if (sample.overlay === "nijo-rotary" || sample.overlay === "terminus-bay") return null;
  const previous = center[Math.max(0, index - 1)], next = center[Math.min(center.length - 1, index + 1)];
  const dx = next.x - previous.x, dz = next.z - previous.z;
  const length = Math.hypot(dx, dz) || 1;
  return matchLaneProfileAt(point.x, point.z, dx / length, dz / length, false);
});

const sampleSections = center.map((point, index) => {
  const sample = raw[index];
  if (sample.overlay === "nijo-rotary") {
    return {
      lanes: 2,
      lanesF: 2,
      lanesB: 0,
      wL: 7.2,
      wR: 0,
      center: "none",
      oneWay: true,
      source: "OSM Nijo Station West Exit rotary",
    };
  }
  const base = sectionAt(point.rawS);
  const onGradeSeparatedDeck = (worldFeatures.elevations ?? []).some((structure) =>
    Number(structure.height) > 0
    && structure.profile === "single-crest"
    && point.rawS >= Number(structure.from)
    && point.rawS <= Number(structure.to),
  );
  if (sample.sectionOverride) {
    const ov = sample.sectionOverride;
    return {
      ...base,
      ...ov,
      lanes: (Number(ov.lanesF) || 1) + (Number(ov.lanesB) || 0),
    };
  }
  if (!onGradeSeparatedDeck) {
    const profileHit = sampleProfileMatches[index];
    if (profileHit) {
      const ev = evaluateLaneProfile(profileHit.entry.profile, profileHit.proj.offsetM);
      return {
        ...base,
        lanes: ev.activeCountF + ev.activeCountB,
        lanesF: ev.activeCountF,
        lanesB: ev.activeCountB,
        wL: +ev.halfWidthLeft.toFixed(2),
        wR: +ev.halfWidthRight.toFixed(2),
        oneWay: false,
        center: "line",
      };
    }
    const previous = center[Math.max(0, index - 1)], next = center[Math.min(center.length - 1, index + 1)];
    const dx = next.x - previous.x, dz = next.z - previous.z;
    const length = Math.hypot(dx, dz) || 1;
    const filletProfile = matchLaneProfileAt(point.x, point.z, dx / length, dz / length, true);
    if (filletProfile) {
      const ev = evaluateLaneProfile(filletProfile.entry.profile, filletProfile.proj.offsetM);
      return {
        ...base,
        lanes: ev.activeCountF + ev.activeCountB,
        lanesF: ev.activeCountF,
        lanesB: ev.activeCountB,
        wL: +ev.halfWidthLeft.toFixed(2),
        wR: +ev.halfWidthRight.toFixed(2),
        oneWay: false,
        center: "line",
      };
    }
    const ov = matchedOverrideAt(point.x, point.z, dx / length, dz / length);
    if (ov) {
      return {
        ...base,
        ...ov,
        lanes: (Number(ov.lanesF) || 1) + (Number(ov.lanesB) || 0),
      };
    }
  }
  return base;
});
const maxForwardLaneCount = Math.max(
  ...(worldFeatures.roadSections ?? []).map((section) => Number(section.lanesF) || 1),
  ...Object.values(PATCHES_ROADS.WAY_LANE_OVERRIDES ?? {}).map((ov) => Number(ov.lanesF) || 1),
  ...laneProfileEntries.map((entry) => profileMaxLanes(entry.profile).forward),
);
const maxBackwardLaneCount = Math.max(
  ...(worldFeatures.roadSections ?? []).map((section) => Number(section.lanesB) || 0),
  ...Object.values(PATCHES_ROADS.WAY_LANE_OVERRIDES ?? {}).map((ov) => Number(ov.lanesB) || 0),
  ...laneProfileEntries.map((entry) => profileMaxLanes(entry.profile).backward),
);
const CROSS_SECTION_STEP = 0.1;
const CROSS_SECTION_LIMIT = 24;
const CROSS_SECTION_STEPS = Math.round(CROSS_SECTION_LIMIT / CROSS_SECTION_STEP);
function corridorSurfaceExtent(point, nx, nz, side) {
  if (point.overlay) return 0;
  let extent = 0;
  for (let step = 1; step <= CROSS_SECTION_STEPS; step++) {
    const d = step * CROSS_SECTION_STEP;
    const x = point.x + nx * side * d, z = point.z + nz * side * d;
    const covered = candidates(x, z).some((feature) => feature.kind !== "sidewalk" && contains(feature.points, x, z));
    if (!covered) break;
    extent = d;
  }
  return extent;
}
function selectedSurfaceExtent(point, nx, nz, side) {
  if (point.overlay) return 0;
  let extent = 0;
  for (let step = 1; step <= CROSS_SECTION_STEPS; step++) {
    const d = step * CROSS_SECTION_STEP;
    if (!contains(point.feature.points, point.x + nx * side * d, point.z + nz * side * d)) break;
    extent = d;
  }
  return extent;
}
const physicalLaneRows = center.map((point, index) => {
  const previous = center[Math.max(0, index - 1)], next = center[Math.min(center.length - 1, index + 1)];
  const dx = next.x - previous.x, dz = next.z - previous.z;
  const length = Math.hypot(dx, dz) || 1;
  const nx = -dz / length, nz = dx / length;
  const section = sampleSections[index];
  const forwardCount = Math.max(1, Number(section?.lanesF) || 1);
  const backwardCount = Math.max(0, Number(section?.lanesB) || 0);
  const offsets = {
    forward: Array(maxForwardLaneCount).fill(0),
    reverse: Array(maxBackwardLaneCount).fill(0),
  };
  const active = {
    forward: Array(maxForwardLaneCount).fill(false),
    reverse: Array(maxBackwardLaneCount).fill(false),
  };
  if (point.overlay === "terminus-bay") {
    active.forward[0] = true;
    offsets.forward[0] = 0;
    const halfW = Number(section?.wL) || 2.3;
    return { rawS: point.rawS, nx, nz, negativeWidth: halfW, positiveWidth: halfW, min: -halfW, max: halfW, centerShift: 0, isFlare: false, offsets, active, overlay: true, forwardCount, backwardCount };
  }
  if (point.overlay) {
    const outerSide = Math.sign(nijoRotary.busLateral || -1);
    for (let lane = 0; lane < forwardCount; lane++) {
      active.forward[lane] = true;
      offsets.forward[lane] = nijoRotary.busLateral - outerSide * LANE_WIDTH * lane;
    }
    const outer = nijoRotary.busLateral + outerSide * 1.6;
    const inner = nijoRotary.busLateral - outerSide * 4.8;
    return { rawS: point.rawS, nx, nz, min: Math.min(outer, inner), max: Math.max(outer, inner), centerShift: 0, isFlare: false, offsets, active, overlay: true, forwardCount, backwardCount };
  }
  // A two-way road may be split into adjacent PLATEAU polygons, so its full
  // contiguous section is measured. A one-way OSM way is already a distinct
  // carriageway and must stay on its selected polygon rather than absorbing
  // the parallel opposite carriageway.
  // A grade-separated urban overpass must use only its selected deck polygon:
  // unioning nearby polygons mixes ground-level crossing roads into its width.
  // Flat river bridges have no at-grade crossing road and may legitimately be
  // split into adjacent PLATEAU deck polygons, so they retain the contiguous
  // two-way-road measurement used at ground level.
  const onGradeSeparatedDeck = (worldFeatures.elevations ?? []).some((structure) =>
    Number(structure.height) > 0
    && structure.profile === "single-crest"
    && point.rawS >= Number(structure.from)
    && point.rawS <= Number(structure.to),
  );
  const profileHit = !onGradeSeparatedDeck ? sampleProfileMatches[index] : null;
  if (profileHit) {
    const ev = evaluateLaneProfile(profileHit.entry.profile, profileHit.proj.offsetM);
    const wayShift = (profileHit.proj.x - point.x) * nx + (profileHit.proj.z - point.z) * nz;
    const centerShift = wayShift + ev.centerOffset;
    const min = wayShift - ev.halfWidthLeft;
    const max = wayShift + ev.halfWidthRight;
    const negativeWidth = centerShift - min;
    const positiveWidth = max - centerShift;
    for (let lane = 0; lane < ev.centersF.length; lane++) {
      offsets.forward[lane] = wayShift + ev.centersF[lane];
      active.forward[lane] = ev.activeF[lane];
    }
    for (let lane = 0; lane < ev.centersB.length; lane++) {
      offsets.reverse[lane] = wayShift + ev.centersB[lane];
      active.reverse[lane] = ev.activeB[lane];
    }
    return {
      rawS: point.rawS, nx, nz,
      measuredMin: min, measuredMax: max,
      negativeWidth, positiveWidth, centerShift, isFlare: false,
      min, max,
      offsets, active, overlay: false, laneProfileMatch: true,
      forwardCount: ev.activeCountF, backwardCount: ev.activeCountB,
    };
  }
  const extentAt = backwardCount > 0 && !onGradeSeparatedDeck
    ? corridorSurfaceExtent
    : selectedSurfaceExtent;
  const measuredNegative = extentAt(point, nx, nz, -1);
  const measuredPositive = extentAt(point, nx, nz, 1);
  const measuredMin = -Math.max(0.35, measuredNegative - 0.2);
  const measuredMax = Math.max(0.35, measuredPositive - 0.2);
  const nominalNegative = Number(section?.wL) || 4;
  const nominalPositive = Number(section?.wR) || 4;
  const scale = Math.min(1, (measuredMax - measuredMin) / Math.max(0.1, nominalNegative + nominalPositive));
  const negativeWidth = backwardCount > 0 ? nominalNegative * scale : Math.min(nominalNegative, -measuredMin);
  const positiveWidth = backwardCount > 0 ? nominalPositive * scale : Math.min(nominalPositive, measuredMax);
  const measuredCenter = (measuredMin + measuredMax) / 2;
  // Two-way OSM ways describe the road axis and are re-centred from the full
  // physical section. A one-way OSM way already describes one carriageway,
  // so its own axis stays fixed and cannot drift toward a crossing polygon.
  const centerShift = backwardCount > 0 ? measuredCenter + (negativeWidth - positiveWidth) / 2 : 0;
  const isFlare = backwardCount > 0 && (
    (measuredMax - measuredMin) > (nominalNegative + nominalPositive + 10)
    || measuredNegative > nominalNegative + 8
    || measuredPositive > nominalPositive + 8
  );
  for (let lane = 0; lane < forwardCount; lane++) active.forward[lane] = true;
  for (let lane = 0; lane < backwardCount; lane++) active.reverse[lane] = true;
  return {
    rawS: point.rawS, nx, nz, measuredMin, measuredMax,
    negativeWidth, positiveWidth, centerShift, isFlare,
    min: centerShift - negativeWidth, max: centerShift + positiveWidth,
    offsets, active, overlay: false, forwardCount, backwardCount,
  };
});

// Re-centre the route on a longitudinally stable physical cross-section.  All
// width terms are filtered together; clamping the result back to each raw
// 2 m slice would reintroduce the very polygon-seam spikes being rejected.
const rawCentreShifts = physicalLaneRows.map((row) => row.centerShift);
const rawNegativeWidths = physicalLaneRows.map((row) => row.negativeWidth);
const rawPositiveWidths = physicalLaneRows.map((row) => row.positiveWidth);
for (let index = 0; index < physicalLaneRows.length; index++) {
  const row = physicalLaneRows[index];
  if (row.overlay || row.laneProfileMatch) continue;
  const nearbyIndices = [];
  for (let offset = -12; offset <= 12; offset++) {
    const sample = physicalLaneRows[index + offset];
    if (sample && !sample.overlay
      && sample.forwardCount === row.forwardCount
      && sample.backwardCount === row.backwardCount) nearbyIndices.push(index + offset);
  }
  const nonFlareIndices = nearbyIndices.filter((sampleIndex) => !physicalLaneRows[sampleIndex].isFlare);
  const centerIndices = nonFlareIndices.length ? nonFlareIndices : nearbyIndices;
  row.centerShift = clamp(median(centerIndices.map((sampleIndex) => rawCentreShifts[sampleIndex])), -3.5, 3.5);
  row.negativeWidth = Math.max(BUS_HALF_WIDTH + 0.25, median(nearbyIndices.map((sampleIndex) => rawNegativeWidths[sampleIndex])));
  row.positiveWidth = row.backwardCount > 0
    ? Math.max(BUS_HALF_WIDTH + 0.25, median(nearbyIndices.map((sampleIndex) => rawPositiveWidths[sampleIndex])))
    : Math.max(0.35, median(nearbyIndices.map((sampleIndex) => rawPositiveWidths[sampleIndex])));
  row.min = row.centerShift - row.negativeWidth;
  row.max = row.centerShift + row.positiveWidth;
  if (row.backwardCount > 0) {
    const forwardWidth = row.negativeWidth / row.forwardCount;
    const reverseWidth = row.positiveWidth / row.backwardCount;
    for (let lane = 0; lane < row.forwardCount; lane++) {
      row.offsets.forward[lane] = row.min + forwardWidth * (lane + 0.5);
    }
    for (let lane = 0; lane < row.backwardCount; lane++) {
      row.offsets.reverse[lane] = row.centerShift + reverseWidth * (lane + 0.5);
    }
  } else {
    const laneWidth = (row.negativeWidth + row.positiveWidth) / row.forwardCount;
    const centers = Array.from({ length: row.forwardCount }, (_, lane) => row.min + laneWidth * (lane + 0.5));
    const busIndex = centers.reduce((best, value, lane) => Math.abs(value - row.centerShift) < Math.abs(centers[best] - row.centerShift) ? lane : best, 0);
    const ordered = [centers[busIndex], ...centers.filter((_, lane) => lane !== busIndex).sort((a, b) => Math.abs(a - row.centerShift) - Math.abs(b - row.centerShift))];
    for (let lane = 0; lane < row.forwardCount; lane++) row.offsets.forward[lane] = ordered[lane];
  }
}

// Smooth any station-overlay exit offset jump into the continuing road lane
// over a ~24 m taper so no sharp lateral kink occurs at the rotary exit.
const overlayEnd = physicalLaneRows.findIndex((row, index) => index > 0 && physicalLaneRows[index - 1].overlay && !row.overlay);
if (overlayEnd > 0) {
  const taperCount = Math.min(12, overlayEnd);
  const targetRow = physicalLaneRows[overlayEnd];
  const smoothstep01 = (t) => t * t * (3 - 2 * t);
  for (let k = 0; k < taperCount; k++) {
    const idx = overlayEnd - taperCount + k;
    const row = physicalLaneRows[idx];
    if (!row.overlay) continue;
    const w = smoothstep01((k + 1) / (taperCount + 1));
    for (let lane = 0; lane < row.forwardCount; lane++) {
      if (!row.active.forward[lane]) continue;
      const targetOff = targetRow.active.forward[lane]
        ? targetRow.offsets.forward[lane]
        : targetRow.offsets.forward[0];
      row.offsets.forward[lane] = row.offsets.forward[lane] * (1 - w) + targetOff * w;
    }
    const minOff = Math.min(...row.offsets.forward.filter((_, l) => row.active.forward[l]));
    const maxOff = Math.max(...row.offsets.forward.filter((_, l) => row.active.forward[l]));
    row.min = Math.min(row.min * (1 - w) + targetRow.min * w, minOff - (BUS_HALF_WIDTH + 0.35));
    row.max = Math.max(row.max * (1 - w) + targetRow.max * w, maxOff + (BUS_HALF_WIDTH + 0.35));
  }
}

// Lane-count and carriageway-width changes must be merges, not lateral steps.
// Filter each lane's scalar offset along the route before converting it to XZ.
// This also carries the bus lane smoothly through 90-degree intersections
// where the inbound road edge becomes the outbound road centre.
const rawLaneOffsets = physicalLaneRows.map((row) => ({
  forward: [...row.offsets.forward],
  reverse: [...row.offsets.reverse],
  centerShift: row.centerShift,
  min: row.min,
  max: row.max,
}));
for (let index = 0; index < physicalLaneRows.length; index++) {
  const row = physicalLaneRows[index];
  if (row.overlay || row.laneProfileMatch) continue;
  // Use the same longitudinal taper for the centreline and road width bounds as
  // the driving lanes so polygon seams or section shifts do not pinch or step.
  let total = 0, shift = 0, minSum = 0, maxSum = 0;
  for (let k = Math.max(0, index - 15); k <= Math.min(index + 15, physicalLaneRows.length - 1); k++) {
    const sample = physicalLaneRows[k];
    if (sample.overlay || sample.laneProfileMatch) continue;
    const weight = 16 - Math.abs(k - index), source = rawLaneOffsets[k];
    shift += weight * source.centerShift;
    minSum += weight * source.min;
    maxSum += weight * source.max;
    total += weight;
  }
  if (total) {
    row.centerShift = shift / total;
  }
  for (const key of ["forward", "reverse"]) {
    for (let laneIndex = 0; laneIndex < row.offsets[key].length; laneIndex++) {
      if (!row.active[key][laneIndex]) continue;
      let weighted = 0, weightSum = 0;
      for (let offset = -15; offset <= 15; offset++) {
        const sample = physicalLaneRows[index + offset];
        if (!sample || sample.overlay || sample.laneProfileMatch || !sample.active[key][laneIndex]) continue;
        const weight = 16 - Math.abs(offset);
        weighted += rawLaneOffsets[index + offset][key][laneIndex] * weight;
        weightSum += weight;
      }
      if (weightSum) row.offsets[key][laneIndex] = weighted / weightSum;
    }
  }
  if (total) {
    const activeOffsets = [
      ...row.offsets.forward.filter((_, laneIndex) => row.active.forward[laneIndex]),
      ...row.offsets.reverse.filter((_, laneIndex) => row.active.reverse[laneIndex]),
    ];
    if (activeOffsets.length) {
      const minActive = Math.min(...activeOffsets);
      const maxActive = Math.max(...activeOffsets);
      row.min = Math.min(minSum / total, minActive - (BUS_HALF_WIDTH + 0.15));
      row.max = Math.max(maxSum / total, maxActive + (BUS_HALF_WIDTH + 0.15));
    }
  }
}

function smoothPointPairs(points, active = null, passes = 4) {
  let current = points.map(([x, z]) => [x, z]);
  for (let pass = 0; pass < passes; pass++) {
    const next = current.map((point) => [...point]);
    for (let index = 1; index < current.length - 1; index++) {
      if (active && (!active[index - 1] || !active[index] || !active[index + 1])) continue;
      next[index][0] = current[index - 1][0] * 0.25 + current[index][0] * 0.5 + current[index + 1][0] * 0.25;
      next[index][1] = current[index - 1][1] * 0.25 + current[index][1] * 0.5 + current[index + 1][1] * 0.25;
    }
    current = next;
  }
  return current;
}

const roadCenter = center.map((point, index) => {
  const row = physicalLaneRows[index];
  return {
    x: point.x + row.nx * row.centerShift,
    z: point.z + row.nz * row.centerShift,
  };
});
const smoothedRoadCenter = smoothPointPairs(roadCenter.map((point) => [point.x, point.z]));
for (let index = 0; index < roadCenter.length; index++) {
  roadCenter[index].x = smoothedRoadCenter[index][0];
  roadCenter[index].z = smoothedRoadCenter[index][1];
}

const lane = center.map((point, index) => {
  const row = physicalLaneRows[index];
  const offset = row.offsets.forward[0];
  return {
    rawS: point.rawS,
    x: point.x + row.nx * offset,
    z: point.z + row.nz * offset,
    feature: point.feature,
    overlay: point.overlay,
  };
});
const smoothedBusLane = smoothPointPairs(lane.map((point) => [point.x, point.z]));
for (let index = 0; index < lane.length; index++) {
  lane[index].x = smoothedBusLane[index][0];
  lane[index].z = smoothedBusLane[index][1];
}

// Snap the compiled bus path through configured JUNCTION_LAYOUTS so the bus
// follows the same channelized connector geometry as NPC vehicles.
const buildProjOrigin = ctx.region?.projOrigin ?? route.projOrigin ?? [34.9746902, 135.7422893];
for (const layout of JUNCTION_LAYOUTS) {
  for (const guide of layout.connectorGuides ?? []) {
    const fromRoad = osmRoadsById.get(Number(guide.fromWayId));
    const toRoad = osmRoadsById.get(Number(guide.toWayId));
    const nodeNum = Number(String(layout.node).replace(/^osm:/, ""));
    if (!fromRoad?.nodeIds || !toRoad?.nodeIds) continue;
    const fIdx = fromRoad.nodeIds.indexOf(nodeNum);
    const tIdx = toRoad.nodeIds.indexOf(nodeNum);
    if (fIdx < 0 || tIdx < 0) continue;
    const jPt = fromRoad.points[fIdx];
    let hitIdx = -1;
    let hitDist = Infinity;
    for (let i = 0; i < lane.length; i++) {
      const d = Math.hypot(lane[i].x - jPt[0], lane[i].z - jPt[1]);
      if (d < hitDist) {
        hitDist = d;
        hitIdx = i;
      }
    }
    if (hitIdx < 5 || hitIdx >= lane.length - 5 || hitDist > 20) continue;
    let startIdx = hitIdx;
    while (startIdx > 2 && Math.hypot(lane[startIdx].x - jPt[0], lane[startIdx].z - jPt[1]) < 15.5) startIdx--;
    let endIdx = hitIdx;
    while (endIdx < lane.length - 3 && Math.hypot(lane[endIdx].x - jPt[0], lane[endIdx].z - jPt[1]) < 20.5) endIdx++;
    if (endIdx - startIdx < 4) continue;
    const inDx = lane[startIdx].x - lane[startIdx - 1].x;
    const inDz = lane[startIdx].z - lane[startIdx - 1].z;
    const inLen = Math.hypot(inDx, inDz) || 1;
    const inVec = [inDx / inLen, inDz / inLen];
    const outDx = lane[endIdx + 1].x - lane[endIdx].x;
    const outDz = lane[endIdx + 1].z - lane[endIdx].z;
    const outLen = Math.hypot(outDx, outDz) || 1;
    const outVec = [outDx / outLen, outDz / outLen];
    // Verify the bus actually enters from fromRoad and exits onto toRoad.
    const fOther = fromRoad.points[fIdx > 0 ? fIdx - 1 : fIdx + 1];
    const tOther = toRoad.points[tIdx < toRoad.points.length - 1 ? tIdx + 1 : tIdx - 1];
    const fDx = jPt[0] - fOther[0], fDz = jPt[1] - fOther[1];
    const fLen = Math.hypot(fDx, fDz) || 1;
    const tDx = tOther[0] - jPt[0], tDz = tOther[1] - jPt[1];
    const tLen = Math.hypot(tDx, tDz) || 1;
    if ((inVec[0] * fDx + inVec[1] * fDz) / fLen < 0.75) continue;
    if ((outVec[0] * tDx + outVec[1] * tDz) / tLen < 0.75) continue;
    // Choose the bus lane's guide (highest fromLane in byLane or default viaPoints).
    const busLaneRule = guide.byLane?.length
      ? [...guide.byLane].sort((a, b) => Number(b.fromLane ?? 0) - Number(a.fromLane ?? 0))[0]
      : null;
    const rawVia = busLaneRule?.viaPoints ?? guide.viaPoints ?? [];
    if (!rawVia.length) continue;
    const viaXZ = rawVia.map((ll) => latLonToXZ(ll, buildProjOrigin));
    const guided3D = buildGuidedConnectorPolyline({
      start: [lane[startIdx].x, 0, lane[startIdx].z],
      end: [lane[endIdx].x, 0, lane[endIdx].z],
      inVector: inVec,
      outVector: outVec,
      viaPointsXZ: viaXZ,
      surfaceYAt: (x, z) => gridHeight(x, z),
      samplesPerSpan: 10,
    });
    const guided2D = guided3D.map(([x, , z]) => [x, z]);
    const gCum = graphCum(guided2D);
    const gTotal = gCum.at(-1) || 1;
    const span = endIdx - startIdx;
    for (let k = startIdx + 1; k < endIdx; k++) {
      const pt = graphPointAt(guided2D, gCum, gTotal * ((k - startIdx) / span));
      const row = physicalLaneRows[k];
      const deltaLat = (pt[0] - lane[k].x) * row.nx + (pt[1] - lane[k].z) * row.nz;
      lane[k].x = pt[0];
      lane[k].z = pt[1];
      row.offsets.forward[0] += deltaLat;
      row.min = Math.min(row.min, row.offsets.forward[0] - (BUS_HALF_WIDTH + 0.35));
      row.max = Math.max(row.max, row.offsets.forward[0] + (BUS_HALF_WIDTH + 0.35));
    }
  }
}

let s = 0;
const nodes = lane.map((point, i) => {
  if (i) s += Math.hypot(point.x - lane[i - 1].x, point.z - lane[i - 1].z);
  const prev = lane[Math.max(0, i - 1)], next = lane[Math.min(lane.length - 1, i + 1)];
  const heading = Math.atan2(next.x - prev.x, next.z - prev.z);
  return { s: +s.toFixed(3), rawS: point.rawS, x: +point.x.toFixed(3), z: +point.z.toFixed(3), y: +gridHeight(point.x, point.z).toFixed(3), heading: +heading.toFixed(6), surfaceId: point.feature.id };
});

const smoothstep = (t) => {
  const q = clamp(t, 0, 1);
  return q * q * (3 - 2 * q);
};
const baseTerrainY = nodes.map((node) => node.y);
function baseTerrainAtRaw(rawS) {
  let index = 0;
  while (index < nodes.length - 2 && nodes[index + 1].rawS < rawS) index++;
  const a = nodes[index], b = nodes[index + 1];
  const t = clamp((rawS - a.rawS) / Math.max(1e-6, b.rawS - a.rawS), 0, 1);
  return baseTerrainY[index] + (baseTerrainY[index + 1] - baseTerrainY[index]) * t;
}

const BRIDGE_CONFIGS = PATCHES_STRUCTURES.BRIDGES ?? [];
const bridgeConfigByName = new Map();
for (const bridgeCfg of BRIDGE_CONFIGS) {
  if (bridgeCfg.name) bridgeConfigByName.set(bridgeCfg.name, bridgeCfg);
  if (bridgeCfg.flatDeckStructureName) bridgeConfigByName.set(bridgeCfg.flatDeckStructureName, bridgeCfg);
}
function bridgeExplicitRoad(bridgeCfg) {
  if (!bridgeCfg) return null;
  return (osmSource.roads ?? []).find((road) =>
    (bridgeCfg.wayId != null && Number(road.id) === Number(bridgeCfg.wayId))
    || (bridgeCfg.nameFallback && road.tags?.bridge === "yes" && road.tags?.name === bridgeCfg.nameFallback),
  ) ?? null;
}

function rawHitAtPoint(point) {
  let best = { distance2: Infinity, rawS: null, tangent: [0, 1] };
  for (let index = 1; index < nodes.length; index++) {
    const a = nodes[index - 1], b = nodes[index];
    const dx = b.x - a.x, dz = b.z - a.z;
    const length2 = dx * dx + dz * dz || 1;
    const length = Math.sqrt(length2);
    const t = clamp(((point[0] - a.x) * dx + (point[1] - a.z) * dz) / length2, 0, 1);
    const x = a.x + dx * t, z = a.z + dz * t;
    const distance2 = (point[0] - x) ** 2 + (point[1] - z) ** 2;
    if (distance2 < best.distance2) best = { distance2, rawS: a.rawS + (b.rawS - a.rawS) * t, tangent: [dx / length, dz / length] };
  }
  return best;
}

const rawSAtPoint = (point) => rawHitAtPoint(point).rawS;

const explicitBridgeRanges = new Map();
const activeExplicitBridgeSidewalkIds = new Set();
for (const bridgeCfg of BRIDGE_CONFIGS) {
  const road = bridgeExplicitRoad(bridgeCfg);
  if (road?.points?.length >= 2) {
    const range = [rawSAtPoint(road.points[0]), rawSAtPoint(road.points.at(-1))].sort((a, b) => a - b);
    if (bridgeCfg.name) explicitBridgeRanges.set(bridgeCfg.name, range);
    if (bridgeCfg.flatDeckStructureName) explicitBridgeRanges.set(bridgeCfg.flatDeckStructureName, range);
    for (const id of bridgeCfg.sidewalkWayIds ?? []) activeExplicitBridgeSidewalkIds.add(String(id));
  }
}

function osmBridgeRawRangeFor(rawFrom, rawTo) {
  const from = Number(rawFrom), to = Number(rawTo);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  const center = (from + to) / 2;
  const halfSpan = Math.max(15, (to - from) / 2) + 30;
  let best = null;
  for (const road of osmSource.roads ?? []) {
    if (road.tags?.bridge !== "yes") continue;
    if (["motorway", "motorway_link"].includes(road.tags?.highway)) continue;
    const pts = road.points ?? [];
    if (pts.length < 2) continue;
    const mid = pts[Math.floor(pts.length / 2)];
    const hit = rawHitAtPoint(mid);
    if (Math.sqrt(hit.distance2) > 10) continue;
    const dx = pts.at(-1)[0] - pts[0][0], dz = pts.at(-1)[1] - pts[0][1];
    const len = Math.hypot(dx, dz) || 1;
    const dot = Math.abs((dx / len) * hit.tangent[0] + (dz / len) * hit.tangent[1]);
    if (dot < 0.7) continue;
    if (Math.abs(hit.rawS - center) > halfSpan) continue;
    const [a, b] = [rawSAtPoint(pts[0]), rawSAtPoint(pts.at(-1))].sort((u, v) => u - v);
    if (b < from - 30 || a > to + 30) continue;
    const score = Math.sqrt(hit.distance2) + Math.abs((a + b) / 2 - center) * 0.25;
    if (!best || score < best.score) best = { score, range: [Math.min(from, a), Math.max(to, b)] };
  }
  return best?.range ?? null;
}

function resolvedStructure(structure) {
  const isFlatDeck = structure.profile === "flat-deck";
  const explicitRange = explicitBridgeRanges.get(structure.name) ?? null;
  const osmRange = isFlatDeck ? osmBridgeRawRangeFor(structure.from, structure.to) : null;
  const range = explicitRange ?? osmRange ?? [Number(structure.from), Number(structure.to)];
  const hasOsmSpan = isFlatDeck && Boolean(explicitRange || osmRange);
  return {
    ...structure,
    from: range[0],
    to: range[1],
    ...(hasOsmSpan ? { approachIn: 0, approachOut: 0 } : {}),
  };
}

const effectiveStructureApproaches = new Map();
for (const structure of worldFeatures.elevations ?? []) {
  const resolved = resolvedStructure(structure);
  const from = Number(resolved.from), to = Number(resolved.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) continue;
  if (structure.profile === "flat-deck") {
    const bridgeCfg = bridgeConfigByName.get(resolved.name) ?? bridgeConfigByName.get(structure.name);
    const archHeight = bridgeCfg?.archHeight;
    // Keep the roadway on PLATEAU at both bridge ends. The elevation change
    // is absorbed inside the bridge by a shallow parabolic arch; no approach
    // terrain is modified before or after the bridge.
    const startIndex = Math.max(0, nodes.findIndex((node) => node.rawS >= from));
    const firstAfter = nodes.findIndex((node) => node.rawS > to);
    const endIndex = firstAfter < 0 ? nodes.length - 1 : firstAfter - 1;
    if (endIndex < startIndex) continue;
    effectiveStructureApproaches.set(structure.name, {
      approachIn: 0,
      approachOut: 0,
    });
    for (let nodeIndex = startIndex; nodeIndex <= endIndex; nodeIndex++) {
      const node = nodes[nodeIndex];
      const deckY = archHeight != null
        ? archedDeckElevation(baseTerrainAtRaw, from, to, node.rawS, Number(archHeight))
        : archedDeckElevation(baseTerrainAtRaw, from, to, node.rawS);
      node.y = +deckY.toFixed(3);
      node.structure = structure.name;
    }
  } else if (structure.profile === "single-crest" && Number.isFinite(Number(structure.peak))) {
    const peak = Number(structure.peak), peakY = baseTerrainAtRaw(peak) + Number(structure.height ?? 4);
    for (const node of nodes) {
      if (node.rawS < from || node.rawS > to) continue;
      const t = node.rawS <= peak ? (node.rawS - from) / Math.max(1e-6, peak - from) : (node.rawS - peak) / Math.max(1e-6, to - peak);
      const edgeY = node.rawS <= peak ? baseTerrainAtRaw(from) : baseTerrainAtRaw(to);
      node.y = +(node.rawS <= peak
        ? baseTerrainAtRaw(from) + (peakY - baseTerrainAtRaw(from)) * smoothstep(t)
        : peakY + (edgeY - peakY) * smoothstep(t)).toFixed(3);
      node.structure = structure.name;
    }
  }
}

const footprintMissing = nodes.map((node) => {
  const tx = Math.sin(node.heading), tz = Math.cos(node.heading);
  const nx = -tz, nz = tx;
  return [-BUS_HALF_WIDTH, 0, BUS_HALF_WIDTH].some((lateral) => {
    const x = node.x + nx * lateral, z = node.z + nz * lateral;
    return !candidates(x, z).some((feature) => contains(feature.points, x, z));
  });
});

// Bounds are the same route-corridor cross-section that generated the lanes.
// Nearby cross streets therefore cannot expand the drivable envelope.
const driveBounds = nodes.map((node, index) => {
  const row = physicalLaneRows[index];
  const busOffset = row.offsets.forward[0];
  return {
    s: node.s,
    left: +Math.max(BUS_HALF_WIDTH, busOffset - row.min).toFixed(2),
    right: +Math.max(BUS_HALF_WIDTH, row.max - busOffset).toFixed(2),
  };
});
const surfacePatches = [];
for (let start = 0; start < footprintMissing.length;) {
  if (!footprintMissing[start]) { start++; continue; }
  let end = start;
  while (end + 1 < footprintMissing.length && footprintMissing[end + 1]) end++;
  const from = Math.max(0, start - 1), to = Math.min(nodes.length - 1, end + 1);
  surfacePatches.push({
    from: nodes[from].s,
    to: nodes[to].s,
    rows: nodes.slice(from, to + 1).map((node) => {
      const tx = Math.sin(node.heading), tz = Math.cos(node.heading);
      const nx = -tz, nz = tx;
      return [
        [+(node.x - nx * (BUS_HALF_WIDTH + 0.35)).toFixed(3), node.y, +(node.z - nz * (BUS_HALF_WIDTH + 0.35)).toFixed(3)],
        [+(node.x + nx * (BUS_HALF_WIDTH + 0.35)).toFixed(3), node.y, +(node.z + nz * (BUS_HALF_WIDTH + 0.35)).toFixed(3)],
      ];
    }),
  });
  start = end + 1;
}

// PLATEAU transportation polygons can meet with sub-metre gaps outside the
// bus footprint. Patch only a narrow strip at a selected-surface transition,
// using the measured road extents on both sides; this never fills a median or
// a separate carriageway because it does not extend beyond either edge.
for (let index = 1; index < nodes.length - 1; index++) {
  if (nodes[index - 1].surfaceId === nodes[index].surfaceId) continue;
  const patchYs = [nodes[index - 1].y, nodes[index].y, nodes[index + 1].y];
  if (Math.max(...patchYs) - Math.min(...patchYs) > 0.6) continue;
  const rows = [];
  for (const rowIndex of [index - 1, index, index + 1]) {
    const node = nodes[rowIndex];
    const previous = nodes[Math.max(0, rowIndex - 1)], next = nodes[Math.min(nodes.length - 1, rowIndex + 1)];
    const dx = next.x - previous.x, dz = next.z - previous.z;
    const length = Math.hypot(dx, dz) || 1;
    const nx = -dz / length, nz = dx / length;
    const bounds = driveBounds[rowIndex];
    if ((bounds.left + bounds.right) <= BUS_HALF_WIDTH) continue;
    rows.push([
      [+(node.x - nx * bounds.left).toFixed(3), node.y, +(node.z - nz * bounds.left).toFixed(3)],
      [+(node.x + nx * bounds.right).toFixed(3), node.y, +(node.z + nz * bounds.right).toFixed(3)],
    ]);
  }
  if (rows.length >= 2) surfacePatches.push({ from: nodes[index - 1].s, to: nodes[index + 1].s, rows, kind: "surface-seam" });
}

function compiledS(rawS) {
  const clamped = clamp(Number(rawS) || 0, nodes[0].rawS, nodes.at(-1).rawS);
  let index = 0;
  while (index < nodes.length - 2 && nodes[index + 1].rawS < clamped) index++;
  const a = nodes[index], b = nodes[index + 1];
  const t = clamp((clamped - a.rawS) / Math.max(1e-6, b.rawS - a.rawS), 0, 1);
  return +(a.s + (b.s - a.s) * t).toFixed(3);
}
function compiledRouteObject(item) {
  const result = { ...item };
  for (const field of ["s", "sIn", "sOut", "from", "to", "peak", "fromS", "toS", "bridgeFromS", "bridgeToS", "autoEntryFrom", "autoExitFrom", "autoExitTo"]) {
    if (Number.isFinite(Number(item[field]))) result[field] = compiledS(item[field]);
  }
  return result;
}
function compiledMainTrafficPaths() {
  const buildLane = (direction, lane) => {
    const active = physicalLaneRows.map((row) => row.active[direction > 0 ? "forward" : "reverse"][lane]);
    let points = nodes.map((node, index) => {
      const row = physicalLaneRows[index];
      const key = direction > 0 ? "forward" : "reverse";
      if (!row.active[key][lane]) return [node.x, node.z];
      if (direction > 0 && lane === 0) return [node.x, node.z];
      const point = center[index];
      const offset = row.offsets[key][lane];
      return [
        +(point.x + row.nx * offset).toFixed(3),
        +(point.z + row.nz * offset).toFixed(3),
      ];
    });
    // The bus and same-direction NPC lane zero are intentionally identical.
    // The bus path was already smoothed before node compilation.
    const smoothMask = active.map((on, idx) => on
      && (idx === 0 || Boolean(physicalLaneRows[idx].laneProfileMatch) === Boolean(physicalLaneRows[idx - 1].laneProfileMatch))
      && (idx === active.length - 1 || Boolean(physicalLaneRows[idx].laneProfileMatch) === Boolean(physicalLaneRows[idx + 1].laneProfileMatch)));
    if (!(direction > 0 && lane === 0)) points = smoothPointPairs(points, smoothMask);
    const laterals = points.map(([x, z], index) => {
      const node = nodes[index];
      const heading = node.heading;
      return +((x - node.x) * -Math.cos(heading) + (z - node.z) * Math.sin(heading)).toFixed(3);
    });
    return {
      id: `main-${direction > 0 ? "forward" : "reverse"}-lane-${lane}`,
      role: "main",
      direction,
      lane,
      points,
      distances: nodes.map((node) => node.s),
      laterals,
      active,
    };
  };
  const paths = [
    ...Array.from({ length: maxForwardLaneCount }, (_, lane) => buildLane(1, lane)),
    ...Array.from({ length: maxBackwardLaneCount }, (_, lane) => buildLane(-1, lane)),
  ];
  // At a lane-count transition a newly created lane starts as a merge.  Keep
  // it inactive until its centre has physically separated from the continuing
  // lane, preventing two NPC streams from spawning on the same trajectory.
  for (const direction of [1, -1]) {
    const directional = paths.filter((path) => path.direction === direction).sort((a, b) => a.lane - b.lane);
    for (let index = 0; index < nodes.length; index++) {
      for (let laneIndex = 1; laneIndex < directional.length; laneIndex++) {
        const path = directional[laneIndex];
        if (!path.active[index]) continue;
        const overlapsEarlierLane = directional.slice(0, laneIndex).some((other) => other.active[index]
          && Math.hypot(
            path.points[index][0] - other.points[index][0],
            path.points[index][1] - other.points[index][1],
          ) < 1.9);
        if (overlapsEarlierLane) path.active[index] = false;
      }
    }
  }
  const forward = paths.filter((path) => path.direction > 0);
  const reverse = paths.filter((path) => path.direction < 0);
  for (let index = 0; index < nodes.length; index++) {
    for (const forwardPath of forward) for (const reversePath of reverse) {
      if (!forwardPath.active[index] || !reversePath.active[index]) continue;
      const separation = Math.hypot(
        forwardPath.points[index][0] - reversePath.points[index][0],
        forwardPath.points[index][1] - reversePath.points[index][1],
      );
      if (separation >= 1.9) continue;
      // Preserve the canonical inner lane in each direction.  Optional outer
      // lanes become active only after their split is physically complete.
      if (forwardPath.lane > reversePath.lane && forwardPath.lane > 0) forwardPath.active[index] = false;
      else if (reversePath.lane > 0) reversePath.active[index] = false;
    }
  }
  return paths;
}
function compiledTrafficPaths() {
  return [
    ...compiledMainTrafficPaths(),
    ...(worldFeatures.extraRoads ?? [])
      .filter((road) => road.points?.length >= 2)
      .map((road) => ({
        id: `road-${road.id}`,
        role: road.direction === "northbound" ? "merge" : "local",
        direction: 1,
        name: road.name,
        points: road.points.map(([x, z]) => [+x.toFixed(3), +z.toFixed(3)]),
        mergeS: Number.isFinite(Number(road.mergeS)) ? compiledS(road.mergeS) : null,
        mergeDir: road.mergeDir ?? -1,
        lanes: road.lanes ?? 1,
        oneway: Boolean(road.oneway),
      })),
  ];
}
function sectionKey(sec) {
  return [
    Number(sec.lanesF) || 1,
    Number(sec.lanesB) || 0,
    sec.center ?? "line",
    sec.sidewalk ?? "",
    sec.bridge ?? 0,
    Boolean(sec.oneWay),
    sec.source ?? "",
    Number(sec.wL) || 4,
    Number(sec.wR) || 4,
  ].join("|");
}
function compiledSections() {
  if (!nodes.length) return [];
  const merged = [];
  let startIndex = 0;
  let current = sampleSections[0];
  let currentKey = sectionKey(current);
  for (let i = 1; i < nodes.length; i++) {
    const next = sampleSections[i];
    const nextKey = sectionKey(next);
    if (nextKey === currentKey) continue;
    merged.push({
      from: nodes[startIndex].s,
      to: nodes[i].s,
      lanes: (Number(current.lanesF) || 1) + (Number(current.lanesB) || 0),
      lanesF: Number(current.lanesF) || 1,
      lanesB: Number(current.lanesB) || 0,
      wL: Number(current.wL) || 4,
      wR: Number(current.wR) || 4,
      center: current.center ?? "line",
      ...(current.oneWay ? { oneWay: true } : {}),
      ...(current.sidewalk === "none" ? { sidewalk: "none" } : {}),
      ...(current.bridge ? { bridge: 1 } : {}),
      ...(current.source ? { source: current.source } : {}),
    });
    startIndex = i;
    current = next;
    currentKey = nextKey;
  }
  merged.push({
    from: nodes[startIndex].s,
    to: nodes.at(-1).s,
    lanes: (Number(current.lanesF) || 1) + (Number(current.lanesB) || 0),
    lanesF: Number(current.lanesF) || 1,
    lanesB: Number(current.lanesB) || 0,
    wL: Number(current.wL) || 4,
    wR: Number(current.wR) || 4,
    center: current.center ?? "line",
    ...(current.oneWay ? { oneWay: true } : {}),
    ...(current.sidewalk === "none" ? { sidewalk: "none" } : {}),
    ...(current.bridge ? { bridge: 1 } : {}),
    ...(current.source ? { source: current.source } : {}),
  });
  return merged;
}

function nijoVegetation() {
  if (!nijoRotary) return [];
  const xs = nijoRotary.centerline.map(([x]) => x);
  const zs = nijoRotary.centerline.map(([, z]) => z);
  const bounds = { minX: Math.min(...xs) - 20, maxX: Math.max(...xs) + 20, minZ: Math.min(...zs) - 20, maxZ: Math.max(...zs) + 20 };
  return (osmSource.vegetation?.greenAreas ?? []).filter((area) => (area.polygon ?? []).some(([x, z]) => x >= bounds.minX && x <= bounds.maxX && z >= bounds.minZ && z <= bounds.maxZ));
}

function nijoRoadOverlay(crosswalks) {
  if (!nijoRotary) return null;
  const laneWidth = LANE_WIDTH;
  const outerSide = Math.sign(nijoRotary.busLateral || -1);
  const outer = nijoRotary.busLateral + outerSide * laneWidth / 2;
  const divider = nijoRotary.busLateral - outerSide * laneWidth / 2;
  const inner = nijoRotary.busLateral - outerSide * laneWidth * 1.5;
  const rowsAt = (from, to) => nijoRotary.centerline.map((point, index, points) => {
    const previous = points[Math.max(0, index - 1)], next = points[Math.min(points.length - 1, index + 1)];
    const dx = next[0] - previous[0], dz = next[1] - previous[1];
    const length = Math.hypot(dx, dz) || 1;
    const nx = -dz / length, nz = dx / length;
    const a = [point[0] + nx * from, point[1] + nz * from];
    const b = [point[0] + nx * to, point[1] + nz * to];
    return [[+a[0].toFixed(3), +gridHeight(...a).toFixed(3), +a[1].toFixed(3)], [+b[0].toFixed(3), +gridHeight(...b).toFixed(3), +b[1].toFixed(3)]];
  });
  // The rotary starts inside the intersection. Begin paint only after
  // both sides of the entrance crossing have cleared the divider.
  const rows = rowsAt(divider - 0.06, divider + 0.06);
  const boxes = buildCrosswalkOBBs(crosswalks);
  const hitsWalk = row => row.some(p => crosswalkContains(boxes, p));
  const middle = Math.floor(rows.length / 2);
  const dividerStart = rows.slice(0, middle).findLastIndex(hitsWalk) + 1;
  const exitWalk = rows.findIndex((row, i) => i >= middle && hitsWalk(row));
  const dividerEnd = Math.min(rows.length - 7, exitWalk < 0 ? rows.length : exitWalk);
  return {
    lanes: 2,
    oneWay: true,
    rows: rowsAt(outer, inner),
    laneDividerRows: rows.slice(dividerStart, dividerEnd),
  };
}

// ---------------------------------------------------------------- traffic graph + OSM-derived road details

const GRAPH_ROAD_TYPES = new Set([
  "motorway", "motorway_link", "trunk", "trunk_link", "primary", "primary_link",
  "secondary", "secondary_link", "tertiary", "tertiary_link", "unclassified",
  "residential", "living_street", "service",
]);
// 跨線橋の左右に並行する側道と高架コリドー交差道路を除外するための設定。
// 対象路線に該当跨線橋の elevation が含まれる場合のみ適用される。
const OVERPASS_CONFIGS = PATCHES_STRUCTURES.OVERPASSES ?? [];
const ACTIVE_OVERPASSES = OVERPASS_CONFIGS.map((ov) => {
  const elevation = (worldFeatures.elevations ?? []).find((item) => item.name === ov.name) ?? null;
  return {
    ...ov,
    elevation,
    sideRoadWayIds: new Set((ov.sideRoadWayIds ?? []).map(Number)),
    maxDistance: Number(ov.corridor?.maxDistanceM ?? 18),
    minAlignment: Number(ov.corridor?.minAlignment ?? 0.82),
    networkRange: elevation ? { from: compiledS(elevation.from), to: compiledS(elevation.to) } : null,
  };
}).filter((ov) => ov.networkRange !== null);
const ACTIVE_OVERPASS_SIDE_ROAD_WAY_IDS = new Set(
  ACTIVE_OVERPASSES.flatMap((ov) => [...ov.sideRoadWayIds]),
);
const numberTag = (value, fallback = null) => {
  const hit = String(value ?? "").match(/\d+(?:\.\d+)?/);
  return hit ? Number(hit[0]) : fallback;
};
const graphPointKey = ([x, z]) => `${Math.round(x * 5)}:${Math.round(z * 5)}`;
const graphDistance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
function graphRouteProjection(point) {
  let best = { s: 0, distance: Infinity, tangent: [0, 1] };
  for (let index = 1; index < nodes.length; index++) {
    const a = nodes[index - 1], b = nodes[index];
    const segment = [b.x - a.x, b.z - a.z];
    const length = Math.hypot(...segment) || 1;
    const hit = nearestOnSegment(point[0], point[1], [a.x, a.z], [b.x, b.z]);
    if (hit.distance < best.distance) {
      best = {
        s: a.s + (b.s - a.s) * hit.t,
        distance: hit.distance,
        tangent: [segment[0] / length, segment[1] / length],
      };
    }
  }
  return best;
}
function graphRoadCrossesOverpass(road) {
  if (!ACTIVE_OVERPASSES.length) return false;
  const points = (road.points ?? []).map(([x, z]) => [Number(x), Number(z)]);
  for (let index = 1; index < points.length; index++) {
    const a = points[index - 1], b = points[index];
    const samples = [a, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], b];
    const roadVector = [b[0] - a[0], b[1] - a[1]];
    const roadLength = Math.hypot(...roadVector) || 1;
    const alignment = (projection) => Math.abs(
      (roadVector[0] * projection.tangent[0] + roadVector[1] * projection.tangent[1]) / roadLength,
    );
    for (const sample of samples) {
      const projection = graphRouteProjection(sample);
      for (const ov of ACTIVE_OVERPASSES) {
        if (
          projection.s >= ov.networkRange.from
          && projection.s <= ov.networkRange.to
          && projection.distance < ov.maxDistance
          && alignment(projection) < ov.minAlignment
        ) return true;
      }
    }
  }
  return false;
}
function graphNodeOnOverpass(point) {
  if (!ACTIVE_OVERPASSES.length) return false;
  const projection = graphRouteProjection(point);
  return ACTIVE_OVERPASSES.some((ov) =>
    projection.distance < ov.maxDistance
    && projection.s >= ov.networkRange.from
    && projection.s <= ov.networkRange.to,
  );
}
function graphCum(points) {
  const out = [0];
  for (let i = 1; i < points.length; i++) out.push(out.at(-1) + distance(points[i - 1], points[i]));
  return out;
}
function graphPointAt(points, cumulative, distance) {
  const target = clamp(distance, 0, cumulative.at(-1));
  let i = 0;
  while (i < cumulative.length - 2 && cumulative[i + 1] < target) i++;
  const span = cumulative[i + 1] - cumulative[i] || 1;
  const t = (target - cumulative[i]) / span;
  const a = points[i], b = points[i + 1];
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}
function graphHeading(points, atStart) {
  const a = atStart ? points[0] : points.at(-2);
  const b = atStart ? points[1] : points.at(-1);
  return Math.atan2(b[0] - a[0], b[1] - a[1]);
}
function graphMaxHeadingJump(points) {
  const headings = [];
  for (let index = 1; index < points.length; index++) {
    const dx = points[index][0] - points[index - 1][0];
    const dz = points[index][2] - points[index - 1][2];
    if (Math.hypot(dx, dz) > 1e-6) headings.push(Math.atan2(dx, dz));
  }
  let maximum = 0;
  for (let index = 1; index < headings.length; index++) {
    let delta = headings[index] - headings[index - 1];
    while (delta > Math.PI) delta -= Math.PI * 2;
    while (delta < -Math.PI) delta += Math.PI * 2;
    maximum = Math.max(maximum, Math.abs(delta));
  }
  return maximum;
}
function graphRoadAllowed(road) {
  if (ACTIVE_OVERPASS_SIDE_ROAD_WAY_IDS.has(Number(road.id))) return false;
  // Roads crossing the bridge corridor are ground-level roads below the
  // elevated overpass carriageway. They must not become graph edges or junction
  // openings for the bridge route.
  if (graphRoadCrossesOverpass(road)) return false;
  return isPublicStreet(road);
}
const EXCLUDED_GRAPH_WAY_IDS = new Set((PATCHES_ROADS.EXCLUDED_GRAPH_WAY_IDS ?? []).map(Number));
function isPublicStreet(road) {
  if (EXCLUDED_GRAPH_WAY_IDS.has(Number(road.id))) return false;
  const tags = road.tags ?? {};
  if (["motorway", "motorway_link"].includes(tags.highway)) return false;
  if (!GRAPH_ROAD_TYPES.has(tags.highway) || tags.area === "yes") return false;
  if (["no", "private"].includes(tags.access) || ["no", "private"].includes(tags.motor_vehicle)) return false;
  if (["no", "private"].includes(tags.vehicle)) return false;
  if (["driveway", "parking_aisle", "drive-through", "alley"].includes(tags.service)) return false;
  return (road.points?.length ?? 0) >= 2;
}
function graphLaneCounts(tags, direction, wayId = null, midPoint = null) {
  const profileEntry = wayId != null ? laneProfileByWayId.get(Number(wayId)) : null;
  if (profileEntry && midPoint) {
    const proj = projectPointToWay(profileEntry.points, profileEntry.cum, midPoint[0], midPoint[1]);
    const ev = evaluateLaneProfile(profileEntry.profile, proj.offsetM);
    return Math.max(1, direction > 0 ? ev.activeCountF : ev.activeCountB);
  }
  const override = midPoint && sectionRanges.has(wayId)
    ? matchedOverrideAt(...midPoint, 0, 0, wayId)
    : effectiveLaneOverride(wayId);
  if (override) {
    if (override.oneWay) return Math.max(1, Number(override.lanesF) || 1);
    return Math.max(1, Number(direction > 0 ? override.lanesF : override.lanesB) || 1);
  }
  const oneway = ["yes", "1", "true", "-1"].includes(String(tags.oneway));
  if (oneway) return Math.max(1, Math.round(numberTag(tags.lanes, 1)));
  const forward = numberTag(tags["lanes:forward"]);
  const backward = numberTag(tags["lanes:backward"]);
  if (forward || backward) return Math.max(1, Math.round(direction > 0 ? forward ?? 1 : backward ?? 1));
  const total = Math.max(2, Math.round(numberTag(tags.lanes, 2)));
  return Math.max(1, direction > 0 ? Math.ceil(total / 2) : Math.floor(total / 2));
}
function graphLaneOffset(tags, direction, laneIndex, laneCount) {
  const oneway = ["yes", "1", "true", "-1"].includes(String(tags.oneway));
  // graphLanePoints computes its normal from the oriented travel direction.
  // Two-way lane zero is the inner lane; one-way lanes are centred on the way.
  return oneway
    ? LANE_WIDTH * (laneIndex - (laneCount - 1) / 2)
    : LANE_WIDTH * (laneIndex + 0.5);
}

// Sample the carriageway on the approach, away from the junction flare.
// A sidewalk or median terminates the contiguous PLATEAU road surface.
const dualOneWayRoads = (osmSource.roads ?? []).filter((road) =>
  ["trunk", "primary", "secondary", "tertiary"].includes(road.tags?.highway)
  && ["yes", "1", "true", "-1"].includes(String(road.tags?.oneway))
  && (road.points?.length ?? 0) >= 2,
);

function opposingCarriagewayClearance(x, z, tx, tz, wayId, name) {
  let bestSep = Infinity;
  for (const other of dualOneWayRoads) {
    if (other.id === wayId) continue;
    if (name && other.tags?.name && name !== other.tags.name) continue;
    const pts = other.points;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const hit = nearestOnSegment(x, z, a, b);
      if (hit.distance < 4.5 || hit.distance > 26 || hit.distance >= bestSep) continue;
      const odx = b[0] - a[0], odz = b[1] - a[1];
      const olen = Math.hypot(odx, odz) || 1;
      if ((tx * odx + tz * odz) / olen > -0.7) continue;
      const dx = hit.point[0] - x, dz = hit.point[1] - z;
      if (Math.abs((dx * tx + dz * tz) / hit.distance) > 0.4) continue;
      bestSep = hit.distance;
    }
  }
  return Number.isFinite(bestSep) ? bestSep : null;
}

function approachWidth(points, tags, wayId = null, laneCount = null) {
  const tagged = /^\s*(\d+(?:\.\d+)?)\s*(?:m)?\s*$/.exec(tags.width ?? "");
  if (tagged && Number(tagged[1]) > 0) return Number(tagged[1]);
  const oneway = ["yes", "1", "true", "-1"].includes(String(tags.oneway));
  const cumulative = graphCum(points);
  const length = cumulative.at(-1);
  if (length < 7) return null;
  const widths = [], wideWidths = [];
  const allowWideFallback = length >= 28 && (
    oneway ||
    ["trunk", "primary", "secondary"].includes(tags.highway)
  );
  for (const fraction of [0.3, 0.5, 0.7]) {
    const s = length * fraction;
    const [x, z] = graphPointAt(points, cumulative, s);
    const a = graphPointAt(points, cumulative, s - 1), b = graphPointAt(points, cumulative, s + 1);
    const dx = b[0] - a[0], dz = b[1] - a[1], norm = Math.hypot(dx, dz);
    if (norm < 0.1) continue;
    const tx = dx / norm, tz = dz / norm;
    let left = corridorSurfaceExtent({ x, z }, -tz, tx, -1);
    let right = corridorSurfaceExtent({ x, z }, -tz, tx, 1);
    if (oneway) {
      const sep = opposingCarriagewayClearance(x, z, tx, tz, wayId, tags.name ?? "");
      if (sep != null) {
        // In LHT divided highways, the opposing carriageway lies to the right (+1 normal).
        const maxInner = Math.max(1.5, sep * 0.5 - 0.5);
        right = Math.min(right, maxInner);
      }
    }
    const width = left + right;
    if (!left || !right || width < 2) continue;
    if (Math.max(left, right) < CROSS_SECTION_LIMIT - CROSS_SECTION_STEP * 0.5) {
      widths.push(width);
    } else if (allowWideFallback && Math.min(s, length - s) >= 10) {
      wideWidths.push(Math.min(36, width));
    }
  }
  // An intersection or a map seam can make one cut lie on another road.
  // Only compare widths supported by at least two similar cuts.
  const agreeingPairWidth = (list) => {
    list.sort((a, b) => a - b);
    for (let i = 1; i < list.length; i++) {
      if (list[i] <= list[i - 1] * 1.25) return +((list[i] + list[i - 1]) / 2).toFixed(2);
    }
    return null;
  };
  let result = agreeingPairWidth(widths) ?? agreeingPairWidth(wideWidths);
  const ov = effectiveLaneOverride(wayId);
  if (result != null && (
    (oneway && ["trunk", "primary", "secondary", "tertiary"].includes(tags.highway))
    || (ov && ov.maxWidth != null)
  )) {
    const effLanes = Math.max(1, Number(laneCount) || Math.round(numberTag(tags.lanes, 1)) || 1);
    const explicitCap = ov && ov.maxWidth != null
      ? Number(ov.maxWidth)
      : (ov && (Number(ov.wL) || 0) + (Number(ov.wR) || 0) > 0
        ? (Number(ov.wL) || 0) + (Number(ov.wR) || 0)
        : effLanes * LANE_WIDTH + 3.0);
    result = +Math.min(result, explicitCap).toFixed(2);
  }
  return result;
}

/**
 * Resolve bogus flare-inflated or unmeasured roadWidth values on short stub
 * segments using collinear continuing street segments.
 */
function resolveShortStreetWidths(streets) {
  const endpointDir = (points, atEnd) => {
    if (atEnd) {
      const b = points.at(-1);
      for (let i = points.length - 2; i >= 0; i--) {
        const dx = points[i][0] - b[0], dz = points[i][1] - b[1];
        const len = Math.hypot(dx, dz);
        if (len > 1e-4) return [dx / len, dz / len];
      }
    } else {
      const a = points[0];
      for (let i = 1; i < points.length; i++) {
        const dx = points[i][0] - a[0], dz = points[i][1] - a[1];
        const len = Math.hypot(dx, dz);
        if (len > 1e-4) return [dx / len, dz / len];
      }
    }
    return null;
  };

  const nodeToStreets = new Map();
  const meta = new Map();
  for (const seg of streets) {
    const untrimmedLength = graphCum(seg.segmentPoints).at(-1);
    const hasTaggedWidth = /^\s*(\d+(?:\.\d+)?)\s*(?:m)?\s*$/.test(seg.tags?.width ?? "");
    const startOut = endpointDir(seg.segmentPoints, false);
    const endOut = endpointDir(seg.segmentPoints, true);
    meta.set(seg, { untrimmedLength, hasTaggedWidth, startOut, endOut });
    for (const [key, atEnd] of [[seg.fromKey, false], [seg.toKey, true]]) {
      if (!key) continue;
      if (!nodeToStreets.has(key)) nodeToStreets.set(key, []);
      nodeToStreets.get(key).push({ seg, atEnd });
    }
  }

  const collinearNeighbors = (seg, sameWayOnly) => {
    const info = meta.get(seg);
    const result = [];
    for (const [key, atEnd, outDir] of [
      [seg.fromKey, false, info.startOut],
      [seg.toKey, true, info.endOut],
    ]) {
      if (!key || !outDir) continue;
      for (const entry of nodeToStreets.get(key) ?? []) {
        const other = entry.seg;
        if (other === seg || !(other.roadWidth > 0)) continue;
        if (sameWayOnly ? other.road.id !== seg.road.id : other.tags?.highway !== seg.tags?.highway) continue;
        const otherInfo = meta.get(other);
        const otherDir = entry.atEnd ? otherInfo.endOut : otherInfo.startOut;
        if (!otherDir) continue;
        if (outDir[0] * otherDir[0] + outDir[1] * otherDir[1] < -0.85) {
          result.push(other);
        }
      }
    }
    return result;
  };

  // Pass A: discard flare-inflated measurements on short untagged segments
  // when long collinear continuing segments are markedly narrower.
  for (const seg of streets) {
    const info = meta.get(seg);
    if (info.hasTaggedWidth || !(seg.roadWidth > 0) || info.untrimmedLength >= 22) continue;
    let refs = collinearNeighbors(seg, true).filter(o => meta.get(o).untrimmedLength >= 22);
    if (!refs.length) {
      refs = collinearNeighbors(seg, false).filter(o => meta.get(o).untrimmedLength >= 22);
    }
    if (!refs.length) continue;
    const refW = refs.reduce((sum, o) => sum + o.roadWidth, 0) / refs.length;
    if (seg.roadWidth > refW * 1.5 && seg.roadWidth - refW >= 3) {
      seg.roadWidth = null;
    }
  }

  // Pass B: iteratively propagate widths from collinear continuing segments.
  for (let iter = 0; iter < 8; iter++) {
    const nextWidths = new Map();
    for (const seg of streets) {
      if (seg.roadWidth != null) continue;
      let neighbors = collinearNeighbors(seg, true);
      if (!neighbors.length) neighbors = collinearNeighbors(seg, false);
      if (!neighbors.length) continue;
      const avg = +(neighbors.reduce((sum, o) => sum + o.roadWidth, 0) / neighbors.length).toFixed(2);
      nextWidths.set(seg, avg);
    }
    if (!nextWidths.size) break;
    for (const [seg, w] of nextWidths) seg.roadWidth = w;
  }
}
function graphSurfaceYAt(x, z, dirX = 0, dirZ = 0, proj = null) {
  const gy = gridHeight(x, z);
  const p = proj ?? projectToRouteCenter(x, z);
  if (!p) return gy;
  const dirLen = Math.hypot(dirX, dirZ);
  const align = dirLen > 1e-6 ? Math.abs((dirX / dirLen) * p.tx + (dirZ / dirLen) * p.tz) : 0;
  if (p.dist < 18 && align > 0.72) return p.y;
  if (p.dist < 16 && Math.abs(p.y - gy) < 0.6) return p.y;
  return gy;
}
function projectToRouteCenter(x, z) {
  let bestD2 = Infinity;
  let bestIdx = 0;
  let bestT = 0;
  let bestCx = 0;
  let bestCz = 0;
  for (let i = 0; i < roadCenter.length - 1; i++) {
    const a = roadCenter[i], b = roadCenter[i + 1];
    const dx = b.x - a.x, dz = b.z - a.z;
    const len2 = dx * dx + dz * dz || 1;
    const t = clamp(((x - a.x) * dx + (z - a.z) * dz) / len2, 0, 1);
    const cx = a.x + dx * t, cz = a.z + dz * t;
    const d2 = (x - cx) ** 2 + (z - cz) ** 2;
    if (d2 < bestD2) {
      bestD2 = d2;
      bestIdx = i;
      bestT = t;
      bestCx = cx;
      bestCz = cz;
    }
  }
  const nA = nodes[bestIdx], nB = nodes[Math.min(nodes.length - 1, bestIdx + 1)];
  const pA = roadCenter[bestIdx], pB = roadCenter[Math.min(roadCenter.length - 1, bestIdx + 1)];
  const sdx = pB.x - pA.x, sdz = pB.z - pA.z;
  const slen = Math.hypot(sdx, sdz);
  const tx = slen > 1e-5 ? sdx / slen : Math.sin(nA.heading);
  const tz = slen > 1e-5 ? sdz / slen : Math.cos(nA.heading);
  const rx = -tz, rz = tx;
  const s = nA.s + (nB.s - nA.s) * bestT;
  const y = nA.y + (nB.y - nA.y) * bestT;
  const hA = nodes[Math.max(0, bestIdx - 4)].heading;
  const hB = nodes[Math.min(nodes.length - 1, bestIdx + 4)].heading;
  const isSharpTurn = Math.cos(hB - hA) < 0.92;
  const isTerminusBay = lane[bestIdx]?.overlay === "terminus-bay" || lane[Math.min(lane.length - 1, bestIdx + 1)]?.overlay === "terminus-bay";
  const section = sampleSections[bestIdx] ?? { lanesF: 1, lanesB: 1, wL: 4, wR: 4, oneWay: false };
  return {
    idx: bestIdx,
    t: bestT,
    dist: Math.sqrt(bestD2),
    s,
    cx: bestCx,
    cz: bestCz,
    y,
    tx,
    tz,
    rx,
    rz,
    isSharpTurn,
    isTerminusBay,
    section,
  };
}
function interpMainPath(tp, idx, t) {
  if (!tp?.points?.length || !tp.active?.length) return null;
  const i0 = clamp(idx, 0, tp.points.length - 1);
  const i1 = clamp(idx + 1, 0, tp.points.length - 1);
  if (tp.active[i0] && tp.active[i1]) {
    const a = tp.points[i0], b = tp.points[i1];
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  }
  if (tp.active[i0] && t <= 0.5) return [...tp.points[i0]];
  if (tp.active[i1] && t > 0.5) return [...tp.points[i1]];
  return null;
}
function subdivideNearRoute(points, maxStep = 6.0, corridorDist = 22.0) {
  if (!Array.isArray(points) || points.length < 2) return points;
  const out = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (segLen > maxStep) {
      const mid = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
      const nearRoute = projectToRouteCenter(a[0], a[1]).dist < corridorDist
        || projectToRouteCenter(mid[0], mid[1]).dist < corridorDist
        || projectToRouteCenter(b[0], b[1]).dist < corridorDist;
      if (nearRoute) {
        const steps = Math.ceil(segLen / maxStep);
        for (let k = 1; k <= steps; k++) {
          const t = k / steps;
          out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
        }
        continue;
      }
    }
    out.push(b);
  }
  return out;
}
function graphLanePoints(points, offset, alignContext = null) {
  let previousFeature = null;
  const rawTargets = [];
  const alignedShifts = [];
  const sharpTurnFlags = [];
  const tangents = [];
  // A right-turn pocket on the opposite carriageway can displace the
  // first part of a one-way departure from the mapped way centre.
  const shift = alignContext?.oneway && effectiveLaneOverride(alignContext.wayId)?.departureShift;
  const distances = shift && graphCum(points);
  const canAlignHighway = alignContext && !["service", "living_street"].includes(alignContext.highway);
  for (let i = 0; i < points.length; i++) {
    const a = points[Math.max(0, i - 1)], b = points[Math.min(points.length - 1, i + 1)];
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const length = Math.hypot(dx, dz) || 1;
    const tx = dx / length, tz = dz / length;
    tangents.push([tx, tz]);
    // x=east, z=south.  [dz, -dx] is the left-hand normal for the
    // oriented travel direction, matching Japan's left-side traffic.
    const lateral = shift
      ? offset + shift.left * clamp((shift.end - distances[i]) / (shift.end - shift.hold), 0, 1)
      : offset;
    const rawCand = [points[i][0] + tz * lateral, points[i][1] - tx * lateral];
    let alignedPt = null;
    let isSharpTurn = false;
    const profileEntry = alignContext?.wayId != null ? laneProfileByWayId.get(Number(alignContext.wayId)) : null;
    if (profileEntry) {
      const pProj = projectPointToWay(profileEntry.points, profileEntry.cum, points[i][0], points[i][1]);
      const ev = evaluateLaneProfile(profileEntry.profile, pProj.offsetM);
      const travelDir = alignContext.direction ?? 1;
      const centers = travelDir > 0
        ? ev.centersF.filter((_, idx) => ev.activeF[idx]).reverse()
        : ev.centersB.filter((_, idx) => ev.activeB[idx]).reverse();
      if (centers.length) {
        const lat = centers[clamp(alignContext.lane, 0, centers.length - 1)];
        alignedPt = [pProj.x + pProj.nx * lat, pProj.z + pProj.nz * lat];
      }
    } else if (canAlignHighway) {
      const proj = projectToRouteCenter(points[i][0], points[i][1]);
      isSharpTurn = proj.isSharpTurn;
      const dot = tx * proj.tx + tz * proj.tz;
      const travelDir = dot >= 0 ? 1 : -1;
      const maxRouteCorridor = Math.min(5.8, Math.max(Number(proj.section.wL) || 4, Number(proj.section.wR) || 4) + 1.2);
      const secAllows = alignContext.oneway
        ? (travelDir === 1 && (Number(proj.section.lanesF) || 0) > 0)
        : (!proj.section.oneWay && (Number(proj.section.lanesB) || 0) > 0);
      const allowReverseSCurve = !alignContext.oneway && travelDir === -1 && Math.abs(dot) > 0.72 && proj.dist < 5.0;
      const straightOrReverseSCurve = (!proj.isSharpTurn && Math.abs(dot) > 0.88 && proj.dist < maxRouteCorridor) || allowReverseSCurve;
      if (!proj.isTerminusBay && straightOrReverseSCurve && secAllows) {
        if (travelDir === 1) {
          const mLane = (alignContext.laneCount - 1) - alignContext.lane;
          let targetPath = alignContext.mainForwardPaths[mLane];
          if (alignContext.oneway) {
            const activeSorted = alignContext.mainForwardPaths
              .filter((tp) => tp.active?.[proj.idx])
              .sort((a, b) => (a.laterals?.[proj.idx] ?? 0) - (b.laterals?.[proj.idx] ?? 0));
            if (activeSorted.length >= alignContext.laneCount) {
              targetPath = activeSorted[mLane];
            }
          }
          const mainPt = interpMainPath(targetPath, proj.idx, proj.t);
          if (mainPt) {
            alignedPt = mainPt;
          } else {
            const centerOff = alignContext.oneway
              ? LANE_WIDTH * ((alignContext.laneCount - 1) / 2 - alignContext.lane)
              : -LANE_WIDTH * (alignContext.lane + 0.5);
            alignedPt = [proj.cx + proj.rx * centerOff, proj.cz + proj.rz * centerOff];
          }
        } else {
          const mLane = alignContext.lane;
          const activeReverse = alignContext.mainReversePaths
            .filter((tp) => tp.active?.[proj.idx])
            .sort((a, b) => (a.laterals?.[proj.idx] ?? 0) - (b.laterals?.[proj.idx] ?? 0));
          const targetReverse = activeReverse.length >= alignContext.laneCount
            ? activeReverse[mLane]
            : alignContext.mainReversePaths[mLane];
          const mainPt = interpMainPath(targetReverse, proj.idx, proj.t);
          if (mainPt) {
            alignedPt = mainPt;
          } else if (mLane > 0) {
            const rev0 = interpMainPath(activeReverse[0] ?? alignContext.mainReversePaths[0], proj.idx, proj.t);
            if (rev0) {
              alignedPt = [rev0[0] + proj.rx * (LANE_WIDTH * mLane), rev0[1] + proj.rz * (LANE_WIDTH * mLane)];
            } else {
              const centerOff = LANE_WIDTH * (alignContext.lane + 0.5);
              alignedPt = [proj.cx + proj.rx * centerOff, proj.cz + proj.rz * centerOff];
            }
          } else {
            const centerOff = LANE_WIDTH * (alignContext.lane + 0.5);
            alignedPt = [proj.cx + proj.rx * centerOff, proj.cz + proj.rz * centerOff];
          }
        }
      }
    }
    rawTargets.push({ rawCand, alignedPt });
    sharpTurnFlags.push(isSharpTurn);
    if (alignedPt) {
      const sx = alignedPt[0] - rawCand[0], sz = alignedPt[1] - rawCand[1];
      const smag = Math.hypot(sx, sz);
      if (smag <= 4.5) {
        alignedShifts.push([sx, sz]);
      } else {
        rawTargets[i].alignedPt = null;
        alignedShifts.push(null);
      }
    } else {
      alignedShifts.push(null);
    }
  }

  // Smooth corner-approach & S-curve carry-over: if an edge is predominantly aligned
  // with the compiled route, carry the nearest aligned lateral shift onto any remaining
  // unaligned end or S-curve gap vertices so approaches stay parallel into intersections
  // without hooking back into the bus path.
  const alignedCount = alignedShifts.filter(Boolean).length;
  if (alignedCount >= 1 && (alignedCount >= 2 || points.length <= 3) && alignedCount >= Math.floor(points.length * 0.35)) {
    for (let i = 0; i < points.length; i++) {
      if (rawTargets[i].alignedPt) continue;
      let nearestIdx = -1, nearestStep = Infinity;
      for (let j = 0; j < points.length; j++) {
        if (!alignedShifts[j]) continue;
        const step = Math.abs(j - i);
        if (step < nearestStep) { nearestStep = step; nearestIdx = j; }
      }
      if (nearestIdx >= 0 && nearestStep <= 6) {
        const [sx, sz] = alignedShifts[nearestIdx];
        const smag = Math.hypot(sx, sz);
        const scale = smag > 4.2 ? 4.2 / smag : 1;
        rawTargets[i].alignedPt = [
          rawTargets[i].rawCand[0] + sx * scale,
          rawTargets[i].rawCand[1] + sz * scale,
        ];
      }
    }
  }

  const result = [];
  let alignedUsed = 0;
  for (let i = 0; i < points.length; i++) {
    const { rawCand, alignedPt } = rawTargets[i];
    const [tx, tz] = tangents[i];
    let pt2d;
    if (alignedPt) {
      pt2d = alignedPt;
      alignedUsed++;
    } else {
      const hit = snapToSurface(rawCand[0], rawCand[1], previousFeature?.id);
      previousFeature = hit.feature;
      pt2d = hit.point;
    }
    const y = graphSurfaceYAt(pt2d[0], pt2d[1], tx, tz);
    result.push([+pt2d[0].toFixed(3), +y.toFixed(3), +pt2d[1].toFixed(3)]);
  }
  // A snapped sample beside a short OSM segment can point a lane backwards
  // and immediately forwards again, even though the street continues ahead.
  // Interpolate the offset from the mapped street between its neighbours.
  // Keep real corners, junction endpoints and the original road footprint.
  const along = (p, q, a, b) => (q[0] - p[0]) * (b[0] - a[0]) + (q[2] - p[2]) * (b[1] - a[1]);
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1], b = points[i], c = points[i + 1];
    const prev = result[i - 1], point = result[i], next = result[i + 1];
    if (along(prev, point, a, b) >= 0 && along(point, next, b, c) >= 0) continue;
    const ab = graphDistance(a, b), bc = graphDistance(b, c);
    if (ab < 0.01 || bc < 0.01 || (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]) < 0.5 * ab * bc) continue;
    const t = ab / (ab + bc);
    const x = b[0] + (1 - t) * (prev[0] - a[0]) + t * (next[0] - c[0]);
    const z = b[1] + (1 - t) * (prev[2] - a[1]) + t * (next[2] - c[1]);
    if (Math.hypot(x - point[0], z - point[2]) > LANE_WIDTH || !onPlateauRoad(x, z)) continue;
    const corrected = [+x.toFixed(3), +graphSurfaceYAt(x, z, ...tangents[i]).toFixed(3), +z.toFixed(3)];
    if (along(prev, corrected, a, b) > 0 && along(corrected, next, b, c) > 0) result[i] = corrected;
  }
  // On a continuous two-way bend, do not carry an approach's Cartesian
  // shift around a corner. Resample both directions from the same fitted
  // cross-sections. Leave crossings, branches and the end trims intact.
  if (canAlignHighway && !alignContext.oneway && alignContext.laneCount === 1 &&
      alignedUsed && sharpTurnFlags.some(Boolean) && result.length >= 6) {
    const first = projectToRouteCenter(...points[0]);
    const last = projectToRouteCenter(...points.at(-1));
    const step = Math.sign(last.idx - first.idx);
    const main = (step > 0 ? alignContext.mainForwardPaths : alignContext.mainReversePaths)[0];
    const fitted = [result[0]];
    const matches = (x, z) => points.some(([a, b], i) => {
      if (i === 0) return false;
      const dx = points[i - 1][0] - a, dz = points[i - 1][1] - b;
      const t = clamp(((x - a) * dx + (z - b) * dz) / (dx * dx + dz * dz || 1), 0, 1);
      return Math.hypot(x - a - t * dx, z - b - t * dz) < 2.5;
    });
    if (main && Math.abs(last.idx - first.idx) >= 8 && first.dist < 2 && last.dist < 2) {
      for (let i = first.idx + step; i !== last.idx; i += step) {
        const row = physicalLaneRows[i];
        if (!main.active[i] || row.forwardCount !== 1 || row.backwardCount !== 1 ||
            !matches(roadCenter[i].x, roadCenter[i].z)) {
          fitted.length = 0;
          break;
        }
        const [x, z] = main.points[i];
        if (Math.hypot(x - result[0][0], z - result[0][2]) < 1 ||
            Math.hypot(x - result.at(-1)[0], z - result.at(-1)[2]) < 1) continue;
        fitted.push([+x.toFixed(3), nodes[i].y, +z.toFixed(3)]);
      }
      if (fitted.length > 2) {
        fitted.push(result.at(-1));
        if (graphMaxHeadingJump(fitted) < graphMaxHeadingJump(result)) return { samples: result, aligned: true, fitted };
      }
    }
  }
  return { samples: result, aligned: alignedUsed > 0 };
}
function surfaceYAt(x, z) {
  let best = null;
  for (const node of nodes) {
    const d2 = (node.x - x) ** 2 + (node.z - z) ** 2;
    if (d2 < (best?.d2 ?? Infinity)) best = { d2, y: node.y };
  }
  return best && best.d2 < 16 * 16 ? best.y : gridHeight(x, z);
}
const BRIDGE_SIDEWALK_WAY_IDS = new Set(PATCHES_ROADS.BRIDGE_SIDEWALK_WAY_IDS ?? []);
// This short footway on the east side of Koeda Bridge duplicates the OSM
// zebra crossing with the same source way and should not be rendered as an
// elevated pedestrian bridge.
const REMOVED_OVERLAPPING_FOOTBRIDGE_WAY_IDS = new Set(PATCHES_ROADS.REMOVED_OVERLAPPING_FOOTBRIDGE_WAY_IDS ?? []);
function sidewalkRows(points, width, yAt) {
  return points.map((point, index) => {
    const previous = points[Math.max(0, index - 1)];
    const next = points[Math.min(points.length - 1, index + 1)];
    const dx = next[0] - previous[0], dz = next[1] - previous[1];
    const length = Math.hypot(dx, dz) || 1;
    const nx = -dz / length, nz = dx / length;
    const y = yAt(point[0], point[1]);
    return [
      [+(point[0] - nx * width / 2).toFixed(3), +y.toFixed(3), +(point[1] - nz * width / 2).toFixed(3)],
      [+(point[0] + nx * width / 2).toFixed(3), +y.toFixed(3), +(point[1] + nz * width / 2).toFixed(3)],
    ];
  });
}
function pointInPolygon2d(point, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, zi] = polygon[i], [xj, zj] = polygon[j];
    if ((zi > point[1]) !== (zj > point[1]) && point[0] < ((xj - xi) * (point[1] - zi)) / (zj - zi || 1e-9) + xi) inside = !inside;
  }
  return inside;
}
function nearestLineDistance(point, points) {
  let best = Infinity;
  for (let i = 1; i < points.length; i++) best = Math.min(best, nearestOnSegment(point[0], point[1], points[i - 1], points[i]).distance);
  return best;
}
function wrapGraphAngle(angle) {
  let result = angle;
  while (result > Math.PI) result -= Math.PI * 2;
  while (result < -Math.PI) result += Math.PI * 2;
  return result;
}
function trimPolyline2d(points, startTrim, endTrim) {
  if (!Array.isArray(points) || points.length < 2) return points;
  if (!(startTrim > 0) && !(endTrim > 0)) return points;
  const cum = graphCum(points);
  const total = cum.at(-1);
  if (!(total > 2.2)) return points;
  let s0 = Math.max(0, startTrim);
  let s1 = Math.max(0, endTrim);
  const maxTrimTotal = Math.max(0, total - Math.max(2.2, total * 0.45));
  if (s0 + s1 > maxTrimTotal) {
    if (maxTrimTotal <= 1e-6) return points;
    const scale = maxTrimTotal / (s0 + s1);
    s0 *= scale;
    s1 *= scale;
  }
  const endDist = total - s1;
  const out = [graphPointAt(points, cum, s0)];
  for (let i = 1; i < points.length - 1; i++) {
    if (cum[i] > s0 + 0.05 && cum[i] < endDist - 0.05) {
      out.push(points[i]);
    }
  }
  out.push(graphPointAt(points, cum, endDist));
  const deduped = [out[0]];
  for (let i = 1; i < out.length; i++) {
    if (graphDistance(deduped.at(-1), out[i]) > 1e-4) deduped.push(out[i]);
  }
  return deduped.length >= 2 ? deduped : points;
}
function tessellateGraphConnector(points, divisions = 24) {
  if (!Array.isArray(points) || points.length !== 4) return points ?? [];
  const [a, ctrlA, ctrlB, b] = points;
  const result = [];
  for (let index = 0; index <= divisions; index++) {
    const t = index / divisions;
    const inv = 1 - t;
    const w0 = inv ** 3;
    const w1 = 3 * inv ** 2 * t;
    const w2 = 3 * inv * t ** 2;
    const w3 = t ** 3;
    result.push([
      w0 * a[0] + w1 * ctrlA[0] + w2 * ctrlB[0] + w3 * b[0],
      w0 * a[1] + w1 * ctrlA[1] + w2 * ctrlB[1] + w3 * b[1],
      w0 * a[2] + w1 * ctrlA[2] + w2 * ctrlB[2] + w3 * b[2],
    ]);
  }
  return result;
}
function graphConnectorGeometryValid(points, inVector, outVector, isTurn = false, allowSCurve = false) {
  const segments = [];
  const segLengths = [];
  const samples = tessellateGraphConnector(points);
  for (let index = 1; index < samples.length; index++) {
    const dx = samples[index][0] - samples[index - 1][0];
    const dz = samples[index][2] - samples[index - 1][2];
    const length = Math.hypot(dx, dz);
    if (length > 1e-6) {
      segments.push([dx / length, dz / length]);
      segLengths.push(length);
    }
  }
  if (!segments.length) return false;
  if (segments[0][0] * inVector[0] + segments[0][1] * inVector[1] <= 0) return false;
  if (segments.at(-1)[0] * outVector[0] + segments.at(-1)[1] * outVector[1] <= 0) return false;
  let totalAbsTurn = 0;
  let maxSegBend = 0;
  let minRadius = Infinity;
  let prevH = Math.atan2(segments[0][0], segments[0][1]);
  for (let index = 1; index < segments.length; index++) {
    if (segments[index - 1][0] * segments[index][0] + segments[index - 1][1] * segments[index][1] <= 0) return false;
    const h = Math.atan2(segments[index][0], segments[index][1]);
    const dh = Math.abs(wrapGraphAngle(h - prevH));
    totalAbsTurn += dh;
    if (dh > maxSegBend) maxSegBend = dh;
    if (dh > 0.02) {
      const avgSeg = (segLengths[index - 1] + segLengths[index]) * 0.5;
      const r = avgSeg / dh;
      if (r < minRadius) minRadius = r;
    }
    prevH = h;
  }
  const inHeading = Math.atan2(inVector[0], inVector[1]);
  const outHeading = Math.atan2(outVector[0], outVector[1]);
  const netTurn = Math.abs(wrapGraphAngle(outHeading - inHeading));
  const maxExcess = allowSCurve ? (60 * Math.PI) / 180 : (30 * Math.PI) / 180;
  if (totalAbsTurn - netTurn > maxExcess) return false;
  if (totalAbsTurn > (155 * Math.PI) / 180) return false;
  if (maxSegBend > (30 * Math.PI) / 180) return false;
  if (minRadius < (isTurn ? (netTurn > (100 * Math.PI) / 180 ? 0.55 : 0.95) : 1.1)) return false;
  return true;
}
// Build the physical approach of each street before route-specific lane
// alignment and connector trimming. Distances here end at the OSM junction.
function laneEdgeId(wayId, segment, direction, lane) {
  return `way-${wayId}-${segment}-${direction > 0 ? "f" : "r"}-lane-${lane}`;
}

function buildJunctionRoads(segments) {
  const nodes = new Map(), edges = [];
  const signals = osmSource.trafficSignals ?? [];
  function junction(id, point) {
    if (!nodes.has(id)) nodes.set(id, {
      id, point, signal: signals.some(signal => graphDistance(point, signal.point) < 14),
      incoming: [], outgoing: [],
    });
    return nodes.get(id);
  }
  for (const { road, tags, segmentIndex, segmentPoints, directions, fromKey, toKey, startNodeId, endNodeId, roadWidth, laneCounts } of segments) {
    const a = junction(fromKey, segmentPoints[0]), b = junction(toKey, segmentPoints.at(-1));
    const oneway = directions.length === 1;
    const totalLanes = laneCounts.reduce((n, count) => n + count, 0);
    const laneWidth = roadWidth > 0 ? Math.min(LANE_WIDTH, roadWidth / totalLanes) : LANE_WIDTH;
    for (const [i, direction] of directions.entries()) {
      const laneCount = laneCounts[i];
      const axis = direction > 0 ? segmentPoints : segmentPoints.slice().reverse();
      const from = direction > 0 ? a : b, to = direction > 0 ? b : a;
      for (let lane = 0; lane < laneCount; lane++) {
        const offset = laneWidth * (oneway ? lane - (laneCount - 1) / 2 : lane + 0.5);
        const points = axis.map(([x, z], index) => {
          const prev = axis[Math.max(0, index - 1)], next = axis[Math.min(axis.length - 1, index + 1)];
          const length = graphDistance(prev, next) || 1;
          const px = x + offset * (next[1] - prev[1]) / length;
          const pz = z - offset * (next[0] - prev[0]) / length;
          return [+px.toFixed(3), +gridHeight(px, pz).toFixed(3), +pz.toFixed(3)];
        });
        const id = laneEdgeId(road.id, segmentIndex, direction, lane);
        edges.push({ id, wayId: road.id, segmentIndex, direction, from: from.id, to: to.id, roadWidth,
          lane, laneCount, oneway, name: tags.name ?? "", highway: tags.highway, points,
          sourceFromNode: direction > 0 ? startNodeId : endNodeId,
          sourceToNode: direction > 0 ? endNodeId : startNodeId,
          length: graphCum(points.map(([x, , z]) => [x, z])).at(-1),
        });
        from.outgoing.push(id);
        to.incoming.push(id);
      }
    }
  }
  const graph = { nodes: [...nodes.values()], edges };
  setApproachControls(graph, osmSource);
  return graph;
}
function buildTrafficGraph() {
  const bendFits = new Map();
  const mainForwardPaths = trafficPaths
    .filter((item) => item.role === "main" && item.direction === 1)
    .sort((a, b) => a.lane - b.lane);
  const mainReversePaths = trafficPaths
    .filter((item) => item.role === "main" && item.direction === -1)
    .sort((a, b) => a.lane - b.lane);
  const nearestBusSeg = (x, z) => {
    let bestD2 = Infinity;
    let bestHeading = 0;
    for (let i = 0; i < nodes.length - 1; i++) {
      const a = nodes[i], b = nodes[i + 1];
      const dx = b.x - a.x, dz = b.z - a.z;
      const len2 = dx * dx + dz * dz || 1;
      const t = clamp(((x - a.x) * dx + (z - a.z) * dz) / len2, 0, 1);
      const cx = a.x + dx * t, cz = a.z + dz * t;
      const d2 = (x - cx) ** 2 + (z - cz) ** 2;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestHeading = Math.atan2(dx, dz);
      }
    }
    return { heading: bestHeading, dist: Math.sqrt(bestD2) };
  };
  const clearNonAlignedEndFromBus = (points, isStart) => {
    if (points.length < 2) return points;
    const ordered = isStart ? points : [...points].reverse();
    const cum = graphCum(ordered.map(([x, , z]) => [x, z]));
    const total = cum.at(-1);
    if (!(total > 2.3)) return points;
    const p0 = ordered[0];
    const p1 = ordered[Math.min(1, ordered.length - 1)];
    const edx = p1[0] - p0[0], edz = p1[2] - p0[2];
    const elen = Math.hypot(edx, edz) || 1;
    const hit0 = nearestBusSeg(p0[0], p0[2]);
    const btx = Math.sin(hit0.heading), btz = Math.cos(hit0.heading);
    const travelDirSign = isStart ? 1 : -1;
    const signedDot = travelDirSign * ((edx / elen) * btx + (edz / elen) * btz);
    const isIncomingCross = !isStart && Math.abs(signedDot) < 0.78;
    const minClear = isIncomingCross ? 4.6 : 2.65;
    const targetClear = isIncomingCross ? 4.9 : 2.8;
    if (hit0.dist >= minClear || signedDot >= 0.78) return points;
    const maxTrim = Math.min(isIncomingCross ? 7.5 : 5.0, total - 2.05);
    if (!(maxTrim > 0.2)) return points;
    let chosenDist = maxTrim;
    const sampleAtCum = (dist) => {
      let segIdx = 0;
      while (segIdx < cum.length - 2 && cum[segIdx + 1] < dist) segIdx++;
      const span = cum[segIdx + 1] - cum[segIdx] || 1;
      const t = clamp((dist - cum[segIdx]) / span, 0, 1);
      const a = ordered[segIdx], b = ordered[segIdx + 1];
      return [
        +(a[0] + (b[0] - a[0]) * t).toFixed(3),
        +(a[1] + (b[1] - a[1]) * t).toFixed(3),
        +(a[2] + (b[2] - a[2]) * t).toFixed(3),
      ];
    };
    for (let d = 0.25; d <= maxTrim + 1e-6; d += 0.25) {
      const dd = Math.min(d, maxTrim);
      const pt = sampleAtCum(dd);
      if (nearestBusSeg(pt[0], pt[2]).dist >= targetClear) {
        chosenDist = dd;
        break;
      }
    }
    const newStart = sampleAtCum(chosenDist);
    // Replace vertices strictly before chosenDist while preserving vertex count.
    let keepIdx = 1;
    while (keepIdx < cum.length - 1 && cum[keepIdx] <= chosenDist + 0.05) keepIdx++;
    const anchor = ordered[keepIdx];
    const out = ordered.map((pt, idx) => {
      if (idx === 0) return newStart;
      if (idx < keepIdx) {
        const frac = idx / keepIdx;
        return [
          +(newStart[0] + (anchor[0] - newStart[0]) * frac).toFixed(3),
          +(newStart[1] + (anchor[1] - newStart[1]) * frac).toFixed(3),
          +(newStart[2] + (anchor[2] - newStart[2]) * frac).toFixed(3),
        ];
      }
      return pt;
    });
    return isStart ? out : out.reverse();
  };
  const busOnlyWays = new Set(PATCHES_ROADS.BUS_ONLY_WAY_IDS ?? []);
  const bayNodes = nodes.filter((node) => node.surfaceId === "osm-terminus-bay");
  const bayPoints = bayNodes.map(({ x, z }) => [x, z]);
  const mergedNodes = new Map((PATCHES_ROADS.GRAPH_NODE_MERGES ?? []).map(({ from, into }) => [from, into]));
  const sourceRoads = (osmSource.roads ?? [])
    .filter((road) => isPublicStreet(road) || busOnlyWays.has(road.id))
    .map((road) => road.nodeIds?.some((id) => mergedNodes.has(id))
      ? { ...road, nodeIds: road.nodeIds.map((id) => mergedNodes.get(id) ?? id) }
      : road);
  const trafficWays = new Set(sourceRoads.filter(road => busOnlyWays.has(road.id) || graphRoadAllowed(road)).map(road => road.id));
  const nodesByKey = new Map();
  let edges = [];
  const nodeUse = new Map();
  const pointUse = new Map();
  for (const road of sourceRoads) {
    const nodeIds = road.nodeIds ?? [];
    for (let index = 0; index < road.points.length; index++) {
      const nodeId = nodeIds[index];
      if (nodeId != null) nodeUse.set(String(nodeId), (nodeUse.get(String(nodeId)) ?? 0) + 1);
      const pointKey = graphPointKey(road.points[index]);
      pointUse.set(pointKey, (pointUse.get(pointKey) ?? 0) + 1);
    }
  }
  const addNode = (point, id, sourceNodeId = null) => {
    if (!nodesByKey.has(id)) nodesByKey.set(id, {
      id,
      sourceNodeId,
      point: [+point[0].toFixed(3), +point[1].toFixed(3)],
      incoming: [],
      outgoing: [],
    });
    return id;
  };
  const nodeTopology = new Map();
  const recordNodeTouch = (nodeKey, wayId, dirVec, totalLanes) => {
    let entry = nodeTopology.get(nodeKey);
    if (!entry) {
      entry = { wayIds: new Set(), dirs: [], maxLanes: 1 };
      nodeTopology.set(nodeKey, entry);
    }
    entry.wayIds.add(wayId);
    entry.dirs.push(dirVec);
    if (totalLanes > entry.maxLanes) entry.maxLanes = totalLanes;
  };
  const splitSegments = [];
  const laneChangeNodes = new Set();
  for (const road of sourceRoads) {
    const tags = road.tags ?? {};
    const sourcePoints = road.points.map(([x, z]) => [Number(x), Number(z)]);
    const nodeIds = road.nodeIds ? [...road.nodeIds] : Array(sourcePoints.length).fill(null);
    // Distances are measured along the OSM way from its first vertex.
    const profileEntry = laneProfileByWayId.get(Number(road.id));
    const distancesInit = graphCum(sourcePoints);
    const existingSharedOffsets = [];
    for (let idx = 1; idx < sourcePoints.length - 1; idx++) {
      const nid = nodeIds[idx];
      const isShared = (nid != null && (nodeUse.get(String(nid)) ?? 0) > 1)
        || (pointUse.get(graphPointKey(sourcePoints[idx])) ?? 0) > 1;
      if (isShared) existingSharedOffsets.push(distancesInit[idx]);
    }
    const profileSplits = profileEntry
      ? laneProfileSplitOffsets(profileEntry.profile, distancesInit.at(-1), existingSharedOffsets, 22)
      : { newOffsets: [], snapExistingOffsets: [] };
    for (const snapOff of profileSplits.snapExistingOffsets) {
      let bestIdx = -1, bestDiff = Infinity;
      for (let idx = 1; idx < sourcePoints.length - 1; idx++) {
        const diff = Math.abs(distancesInit[idx] - snapOff);
        if (diff < bestDiff) { bestDiff = diff; bestIdx = idx; }
      }
      if (bestIdx > 0) {
        const nid = nodeIds[bestIdx];
        laneChangeNodes.add(nid == null ? `point:${graphPointKey(sourcePoints[bestIdx])}` : `osm:${nid}`);
      }
    }
    const customSplits = [
      ...(PATCHES_ROADS.LANE_CHANGE_OFFSETS_M?.[road.id] ?? []),
      ...profileSplits.newOffsets,
    ];
    for (const offset of customSplits) {
      const distances = graphCum(sourcePoints);
      if (offset <= 0 || offset >= distances.at(-1)) continue;
      let index = distances.findIndex((s) => Math.abs(s - offset) < 0.1);
      if (index < 0) {
        index = distances.findIndex((s) => s > offset);
        sourcePoints.splice(index, 0, graphPointAt(sourcePoints, distances, offset));
        nodeIds.splice(index, 0, null);
      }
      laneChangeNodes.add(nodeIds[index] == null
        ? `point:${graphPointKey(sourcePoints[index])}` : `osm:${nodeIds[index]}`);
    }
    const splitIndices = [0];
    for (let index = 1; index < sourcePoints.length - 1; index++) {
      const nodeId = nodeIds[index];
      const sharedNode = nodeId != null && (nodeUse.get(String(nodeId)) ?? 0) > 1;
      const sharedPoint = (pointUse.get(graphPointKey(sourcePoints[index])) ?? 0) > 1;
      const nodeKey = nodeId == null ? `point:${graphPointKey(sourcePoints[index])}` : `osm:${nodeId}`;
      if (sharedNode || sharedPoint || laneChangeNodes.has(nodeKey)) splitIndices.push(index);
    }
    splitIndices.push(sourcePoints.length - 1);
    const directions = tags.oneway === "-1" ? [-1] : ["yes", "1", "true"].includes(String(tags.oneway)) ? [1] : [1, -1];
    for (let segmentIndex = 0; segmentIndex < splitIndices.length - 1; segmentIndex++) {
      const start = splitIndices[segmentIndex];
      const end = splitIndices[segmentIndex + 1];
      if (end <= start) continue;
      const segmentPoints = sourcePoints.slice(start, end + 1);
      const midPt = segmentPoints[Math.floor(segmentPoints.length / 2)];
      const totalLanes = directions.length === 1
        ? graphLaneCounts(tags, directions[0], road.id, midPt)
        : graphLaneCounts(tags, 1, road.id, midPt) + graphLaneCounts(tags, -1, road.id, midPt);
      const startNodeId = nodeIds[start] ?? null;
      const endNodeId = nodeIds[end] ?? null;
      if (startNodeId != null && startNodeId === endNodeId && end === start + 1) continue;
      const fromKey = startNodeId != null
        ? `osm:${startNodeId}`
        : `point:${graphPointKey(segmentPoints[0])}`;
      const toKey = endNodeId != null
        ? `osm:${endNodeId}`
        : `point:${graphPointKey(segmentPoints.at(-1))}`;
      const startLen = Math.hypot(segmentPoints[1][0] - segmentPoints[0][0], segmentPoints[1][1] - segmentPoints[0][1]) || 1;
      const endLen = Math.hypot(segmentPoints.at(-2)[0] - segmentPoints.at(-1)[0], segmentPoints.at(-2)[1] - segmentPoints.at(-1)[1]) || 1;
      recordNodeTouch(fromKey, road.id, [(segmentPoints[1][0] - segmentPoints[0][0]) / startLen, (segmentPoints[1][1] - segmentPoints[0][1]) / startLen], totalLanes);
      recordNodeTouch(toKey, road.id, [(segmentPoints.at(-2)[0] - segmentPoints.at(-1)[0]) / endLen, (segmentPoints.at(-2)[1] - segmentPoints.at(-1)[1]) / endLen], totalLanes);
      splitSegments.push({ road, tags, segmentIndex, segmentPoints, startNodeId, endNodeId, fromKey, toKey, directions });
    }
  }
  const osmNodePoints = new Map();
  for (const seg of splitSegments) {
    if (seg.startNodeId != null && !osmNodePoints.has(Number(seg.startNodeId))) {
      osmNodePoints.set(Number(seg.startNodeId), seg.segmentPoints[0]);
    }
    if (seg.endNodeId != null && !osmNodePoints.has(Number(seg.endNodeId))) {
      osmNodePoints.set(Number(seg.endNodeId), seg.segmentPoints.at(-1));
    }
  }
  for (const link of PATCHES_ROADS.EXTRA_GRAPH_LINKS ?? []) {
    const pFrom = osmNodePoints.get(Number(link.fromOsmNode));
    const pTo = osmNodePoints.get(Number(link.toOsmNode));
    if (!pFrom || !pTo) continue;
    const len = Math.hypot(pTo[0] - pFrom[0], pTo[1] - pFrom[1]);
    if (!(len > 1)) continue;
    const tags = {
      name: link.name ?? "",
      highway: link.highway ?? "unclassified",
      oneway: link.oneway ?? "yes",
      lanes: String(link.lanes ?? 1),
    };
    const directions = tags.oneway === "yes" ? [1] : [1, -1];
    const fromKey = `osm:${link.fromOsmNode}`;
    const toKey = `osm:${link.toOsmNode}`;
    splitSegments.push({
      road: { id: link.id, tags },
      tags,
      segmentIndex: 0,
      segmentPoints: [pFrom, pTo],
      startNodeId: Number(link.fromOsmNode),
      endNodeId: Number(link.toOsmNode),
      fromKey,
      toKey,
      directions,
      isExtraLink: true,
    });
  }
  const nodeTrimAmount = (nodeKey, point) => {
    // 上鳥羽塔ノ森では伏見向日線東行きから旧道へ左折する旋回スペースを確保する。
    const override = PATCHES_INTERSECTIONS.GRAPH_NODE_TRIM_METERS?.[nodeKey];
    if (Number.isFinite(override)) return override;
    // Reserve 20 m of road for the straight and parallel-lane Béziers.
    if (laneChangeNodes.has(nodeKey)) return 10;
    const info = nodeTopology.get(nodeKey);
    if (!info) return 0;
    if (info.dirs.length >= 3) {
      if (graphNodeOnOverpass(point) && info.wayIds.size === 1) return 0;
      let minArmAngle = Math.PI;
      for (let i = 0; i < info.dirs.length; i++) {
        for (let j = i + 1; j < info.dirs.length; j++) {
          const dot = clamp(info.dirs[i][0] * info.dirs[j][0] + info.dirs[i][1] * info.dirs[j][1], -1, 1);
          const ang = Math.acos(dot);
          if (ang > 0.15 && ang < (150 * Math.PI) / 180 && ang < minArmAngle) {
            minArmAngle = ang;
          }
        }
      }
      let baseTrim = clamp(info.maxLanes * 2.2, 4.0, 7.5);
      if (minArmAngle < (82 * Math.PI) / 180) {
        const skewScale = clamp(1 / Math.tan(Math.max(minArmAngle, 0.72) / 2), 1, 1.85);
        baseTrim = clamp(baseTrim * skewScale, baseTrim, 12.5);
      }
      return projectToRouteCenter(point[0], point[1]).isSharpTurn ? clamp(baseTrim + 2.5, 6.5, 13.5) : baseTrim;
    }
    if (info.dirs.length === 2) {
      const dot = clamp(-(info.dirs[0][0] * info.dirs[1][0] + info.dirs[0][1] * info.dirs[1][1]), -1, 1);
      const bendAngle = Math.acos(dot);
      if (bendAngle > Math.PI / 15) return clamp(info.maxLanes * 1.5, 2.5, 4.5);
    }
    return 0;
  };
  const pointSnapsToPlateau = (x, z) => {
    const nearby = candidates(x, z).filter((f) => f.kind !== "sidewalk");
    if (nearby.some((f) => contains(f.points, x, z))) return true;
    return nearby.some((f) => nearestBoundary(f, x, z).distance <= SNAP_LIMIT);
  };
  const clipSegmentToPlateau = (points2d) => {
    if (points2d.length < 2) return null;
    if (points2d.every(([x, z]) => pointSnapsToPlateau(x, z))) {
      return { points: points2d, clippedStart: false, clippedEnd: false };
    }
    // Find contiguous runs of vertices inside PLATEAU coverage (interpolating edge crossings
    // at boundaries when adjacent vertices span inside <-> outside), keeping the run closest
    // to the route with length >= 8m.
    const runs = [];
    let cur = [];
    for (let i = 0; i < points2d.length; i++) {
      const pt = points2d[i];
      if (pointSnapsToPlateau(pt[0], pt[1])) {
        if (cur.length === 0 && i > 0) {
          // Binary search entry point along previous segment
          const prev = points2d[i - 1];
          let lo = 0, hi = 1;
          for (let iter = 0; iter < 6; iter++) {
            const m = (lo + hi) * 0.5;
            if (pointSnapsToPlateau(prev[0] + (pt[0] - prev[0]) * m, prev[1] + (pt[1] - prev[1]) * m)) hi = m;
            else lo = m;
          }
          cur.push([+(prev[0] + (pt[0] - prev[0]) * hi).toFixed(3), +(prev[1] + (pt[1] - prev[1]) * hi).toFixed(3)]);
        }
        cur.push(pt);
      } else if (cur.length > 0) {
        const prev = points2d[i - 1];
        let lo = 0, hi = 1;
        for (let iter = 0; iter < 6; iter++) {
          const m = (lo + hi) * 0.5;
          if (pointSnapsToPlateau(prev[0] + (pt[0] - prev[0]) * m, prev[1] + (pt[1] - prev[1]) * m)) lo = m;
          else hi = m;
        }
        const exitPt = [+(prev[0] + (pt[0] - prev[0]) * lo).toFixed(3), +(prev[1] + (pt[1] - prev[1]) * lo).toFixed(3)];
        if (graphDistance(cur.at(-1), exitPt) > 0.2) cur.push(exitPt);
        runs.push(cur);
        cur = [];
      }
    }
    if (cur.length > 0) runs.push(cur);
    const validRuns = runs
      .map((pts) => ({
        pts,
        len: graphCum(pts).at(-1),
        minRouteDist: Math.min(...pts.map(([x, z]) => projectToRouteCenter(x, z).dist)),
      }))
      .filter((r) => r.pts.length >= 2 && r.len >= 8)
      .sort((a, b) => a.minRouteDist - b.minRouteDist || b.len - a.len);
    if (!validRuns.length) return null;
    const chosen = validRuns[0].pts;
    return {
      points: chosen,
      clippedStart: !pointSnapsToPlateau(points2d[0][0], points2d[0][1]),
      clippedEnd: !pointSnapsToPlateau(points2d.at(-1)[0], points2d.at(-1)[1]),
    };
  };
  // Junction controls use the same surveyed approaches for every service.
  // Traffic edges below can be trimmed, shifted or omitted for vehicle clearance.
  const streets = splitSegments.map(segment => {
    const { segmentPoints, tags, directions, road } = segment;
    const arc = graphCum(segmentPoints);
    const midpoint = graphPointAt(segmentPoints, arc, arc.at(-1) / 2);
    const laneCounts = directions.map(direction => graphLaneCounts(tags, direction, road.id, midpoint));
    const totalLanes = laneCounts.reduce((sum, count) => sum + count, 0);
    return { ...segment, roadWidth: approachWidth(segmentPoints, tags, road.id, totalLanes), laneCounts };
  });
  resolveShortStreetWidths(streets);
  const junctionRoads = buildJunctionRoads(streets);
  for (const seg of streets) {
    const { road, tags, segmentIndex, segmentPoints, startNodeId, endNodeId, fromKey, toKey, directions, roadWidth, laneCounts } = seg;
    if (!seg.isExtraLink && !trafficWays.has(road.id)) continue;
    // The terminal bus bay has its own generated driving surface. Snapping its
    // two OSM service ways to the nearest public carriageway collapses the loop.
    let bayLane = null;
    if (busOnlyWays.has(road.id)) {
      const start = nearestPointIndex(bayPoints, segmentPoints[0]);
      const end = nearestPointIndex(bayPoints, segmentPoints.at(-1));
      if (start.distance > SNAP_LIMIT || end.distance > SNAP_LIMIT || start.index >= end.index) continue;
      bayLane = bayNodes.slice(start.index, end.index + 1).map(({ x, y, z }) => [x, y, z]);
    }
    const clipped = bayLane ? { points: segmentPoints } : clipSegmentToPlateau(segmentPoints);
    if (!clipped) continue;
    const effPoints = clipped.points;
    const effFromKey = clipped.clippedStart ? `point:${graphPointKey(effPoints[0])}` : fromKey;
    const effToKey = clipped.clippedEnd ? `point:${graphPointKey(effPoints.at(-1))}` : toKey;
    const effStartNodeId = clipped.clippedStart ? null : startNodeId;
    const effEndNodeId = clipped.clippedEnd ? null : endNodeId;
    const from = addNode(effPoints[0], effFromKey, effStartNodeId);
    const to = addNode(effPoints.at(-1), effToKey, effEndNodeId);
    const trimmedSegmentPoints = subdivideNearRoute(
      trimPolyline2d(
        effPoints,
        seg.isExtraLink ? 3.5 : (clipped.clippedStart ? 0 : nodeTrimAmount(effFromKey, effPoints[0])),
        seg.isExtraLink ? 2.5 : (clipped.clippedEnd ? 0 : nodeTrimAmount(effToKey, effPoints.at(-1))),
      ),
    );
    for (const [i, direction] of directions.entries()) {
      const laneCount = laneCounts[i];
      const oriented = direction > 0 ? trimmedSegmentPoints : [...trimmedSegmentPoints].reverse();
      for (let lane = 0; lane < laneCount; lane++) {
        let laneResult;
        try {
          laneResult = bayLane ? { samples: bayLane, aligned: true } : graphLanePoints(oriented, graphLaneOffset(tags, direction, lane, laneCount), {
            wayId: road.id,
            direction,
            highway: tags.highway,
            oneway: directions.length === 1,
            lane,
            laneCount,
            mainForwardPaths,
            mainReversePaths,
          });
        } catch {
          continue;
        }
        let samples = laneResult.samples;
        if (!laneResult.aligned) {
          samples = clearNonAlignedEndFromBus(samples, true);
          samples = clearNonAlignedEndFromBus(samples, false);
        }
        const length = graphCum(samples.map(([x, , z]) => [x, z])).at(-1);
        if (!(length > 2)) continue;
        const maxJump = graphMaxHeadingJump(samples);
        const id = laneEdgeId(road.id, segmentIndex, direction, lane);
        const rawTurnLanes = directions.length === 1
          ? tags["turn:lanes"]
          : (direction > 0 ? tags["turn:lanes:forward"] : tags["turn:lanes:backward"]);
        let turnTokens = null;
        if (rawTurnLanes) {
          const parsed = String(rawTurnLanes).split("|").map((part) => part.split(";").map((t) => t.trim()).filter(Boolean));
          if (parsed.length === laneCount) {
            const osmIdx = (laneCount - 1) - lane;
            turnTokens = parsed[osmIdx] ?? null;
          }
        }
        const edge = {
          id,
          wayId: road.id,
          ...(busOnlyWays.has(road.id) ? { busOnly: true } : {}),
          name: tags.name ?? "",
          highway: tags.highway,
          direction,
          roadWidth,
          lane,
          laneCount,
          oneway: directions.length === 1,
          from: direction > 0 ? from : to,
          to: direction > 0 ? to : from,
          sourceFromNode: direction > 0 ? effStartNodeId : effEndNodeId,
          sourceToNode: direction > 0 ? effEndNodeId : effStartNodeId,
          segmentIndex,
          routeAligned: laneResult.aligned,
          turnTokens,
          points: samples,
          length: +length.toFixed(3),
          physicsSafe: maxJump < Math.PI / 4,
          extremeFold: maxJump >= (135 * Math.PI) / 180,
          speed: Math.max(
            15,
            effectiveMaxspeedOverride(road.id)
              ?? numberTag(tags.maxspeed, tags.highway === "service" ? 20 : 40),
          ) / 3.6,
        };
        if (laneResult.fitted) bendFits.set(edge, laneResult.fitted);
        edges.push(edge);
        nodesByKey.get(edge.from).outgoing.push(id);
        nodesByKey.get(edge.to).incoming.push(id);
      }
    }
  }
  // PLATEAU surface snapping can collapse both directions of a narrow OSM
  // road onto the same polygon boundary.  Such a segment cannot represent
  // safe two-way traffic, so exclude the complete segment instead of keeping
  // overlapping opposing lanes.
  const edgeByLaneKey = new Map(edges.map((edge) => [
    `${edge.wayId}:${edge.segmentIndex}:${edge.direction}:${edge.lane}`,
    edge,
  ]));
  // The separator and the opposing-lane clearance check pair samples
  // by index. Replace both sides atomically or keep the original pair.
  for (const [forward, points] of bendFits) {
    if (forward.direction !== 1) continue;
    const reverse = edgeByLaneKey.get(`${forward.wayId}:${forward.segmentIndex}:-1:0`);
    if (bendFits.get(reverse)?.length !== points.length) continue;
    for (const edge of [forward, reverse]) {
      edge.points = bendFits.get(edge);
      edge.length = +graphCum(edge.points.map(([x, , z]) => [x, z])).at(-1).toFixed(3);
      const turn = graphMaxHeadingJump(edge.points);
      edge.physicsSafe = turn < Math.PI / 4;
      edge.extremeFold = turn >= 3 * Math.PI / 4;
    }
  }
  const unsafeTwoWaySegments = new Set();
  for (const edge of edges) {
    if (edge.extremeFold) unsafeTwoWaySegments.add(`${edge.wayId}:${edge.segmentIndex}`);
    delete edge.extremeFold;
  }
  for (const forward of edges) {
    if (forward.oneway || forward.direction !== 1 || forward.lane !== 0) continue;
    const reverse = edgeByLaneKey.get(`${forward.wayId}:${forward.segmentIndex}:-1:0`);
    if (!reverse || forward.points.length !== reverse.points.length) continue;
    for (let index = 0; index < forward.points.length; index++) {
      const a = forward.points[Math.max(0, index - 1)];
      const b = forward.points[Math.min(forward.points.length - 1, index + 1)];
      const dx = b[0] - a[0], dz = b[2] - a[2];
      const length = Math.hypot(dx, dz) || 1;
      const opposing = reverse.points[reverse.points.length - 1 - index];
      const signedSeparation = (forward.points[index][0] - opposing[0]) * (dz / length)
        + (forward.points[index][2] - opposing[2]) * (-dx / length);
      if (signedSeparation < 0.5) {
        unsafeTwoWaySegments.add(`${forward.wayId}:${forward.segmentIndex}`);
        break;
      }
    }
  }
  if (unsafeTwoWaySegments.size) {
    edges = edges.filter((edge) => !unsafeTwoWaySegments.has(`${edge.wayId}:${edge.segmentIndex}`));
    for (const node of nodesByKey.values()) {
      node.incoming = [];
      node.outgoing = [];
    }
    for (const edge of edges) {
      nodesByKey.get(edge.from).outgoing.push(edge.id);
      nodesByKey.get(edge.to).incoming.push(edge.id);
    }
  }
  // Smoothly ramp elevation Y of off-route side-street/ramp edges where they meet
  // a node shared with higher route-level edges (e.g. embankment/levee side ramps).
  const nodeRefY = new Map();
  for (const edge of edges) {
    const checkEnd = (nid, pt) => {
      if (projectToRouteCenter(pt[0], pt[2]).dist > 15) return;
      const prev = nodeRefY.get(nid);
      if (prev == null || pt[1] > prev) nodeRefY.set(nid, pt[1]);
    };
    checkEnd(edge.from, edge.points[0]);
    checkEnd(edge.to, edge.points.at(-1));
  }
  for (const edge of edges) {
    const cum = graphCum(edge.points.map(([x, , z]) => [x, z]));
    const total = cum.at(-1);
    const fromTarget = nodeRefY.get(edge.from);
    if (fromTarget != null) {
      const dy = fromTarget - edge.points[0][1];
      if (dy > 0.25 && dy <= 3.5) {
        const rampDist = Math.min(28, total);
        for (let k = 0; k < edge.points.length; k++) {
          const d = cum[k];
          if (d <= rampDist) {
            const w = smoothstep(1 - d / Math.max(1e-6, rampDist));
            edge.points[k] = [edge.points[k][0], +(edge.points[k][1] + dy * w).toFixed(3), edge.points[k][2]];
          }
        }
      }
    }
    const toTarget = nodeRefY.get(edge.to);
    if (toTarget != null) {
      const dy = toTarget - edge.points.at(-1)[1];
      if (dy > 0.25 && dy <= 3.5) {
        const rampDist = Math.min(28, total);
        for (let k = 0; k < edge.points.length; k++) {
          const dFromEnd = total - cum[k];
          if (dFromEnd <= rampDist) {
            const w = smoothstep(1 - dFromEnd / Math.max(1e-6, rampDist));
            edge.points[k] = [edge.points[k][0], +(edge.points[k][1] + dy * w).toFixed(3), edge.points[k][2]];
          }
        }
      }
    }
    delete edge.routeAligned;
  }

  const edgeById = new Map(edges.map((edge) => [edge.id, edge]));
  const sourceSignals = osmSource.trafficSignals ?? [];
  const signalAt = (point) => sourceSignals.some((signal) => graphDistance(point, signal.point) < 14);
  // Pre-pass: stitch micro-gaps/lateral offsets at straight way/segment transitions
  // (up to 1.5m lateral/chord offset for collinear segments, <0.35m up to 30deg) so they
  // form clean zero-length connectors without creating backward loops.
  const stitchedEnds = new Set();
  const touchedEdges = new Set();
  for (const node of nodesByKey.values()) {
    node.signal = signalAt(node.point);
    for (const incomingId of node.incoming) for (const outgoingId of node.outgoing) {
      const incoming = edgeById.get(incomingId), outgoing = edgeById.get(outgoingId);
      if (!incoming || !outgoing || incoming.id === outgoing.id) continue;
      if (incoming.wayId === outgoing.wayId && incoming.direction !== outgoing.direction) continue;
      const inH = graphHeading(incoming.points.map(([x, , z]) => [x, z]), false);
      const outH = graphHeading(outgoing.points.map(([x, , z]) => [x, z]), true);
      let delta = outH - inH;
      while (delta > Math.PI) delta -= Math.PI * 2;
      while (delta < -Math.PI) delta += Math.PI * 2;
      if (Math.abs(delta) > Math.PI / 6) continue;
      if (outgoing.lane !== Math.min(incoming.lane, outgoing.laneCount - 1)) continue;
      const a = incoming.points.at(-1), b = outgoing.points[0];
      const chord = Math.hypot(b[0] - a[0], b[2] - a[2]);
      const maxChord = Math.abs(delta) <= Math.PI / 10 ? 2.4 : 0.35;
      if (!(chord >= 1e-3 && chord < maxChord)) continue;
      const dx = b[0] - a[0], dz = b[2] - a[2];
      const alongGap = dx * Math.sin(inH) + dz * Math.cos(inH);
      if (chord >= 0.35 && Math.abs(alongGap) > 1.2) continue;
      if (stitchedEnds.has(`${incoming.id}:end`) || stitchedEnds.has(`${outgoing.id}:start`)) continue;
      const mid = [
        +((a[0] + b[0]) / 2).toFixed(3),
        +((a[1] + b[1]) / 2).toFixed(3),
        +((a[2] + b[2]) / 2).toFixed(3),
      ];
      incoming.points[incoming.points.length - 1] = [...mid];
      outgoing.points[0] = [...mid];
      stitchedEnds.add(`${incoming.id}:end`);
      stitchedEnds.add(`${outgoing.id}:start`);
      touchedEdges.add(incoming);
      touchedEdges.add(outgoing);
    }
  }
  for (const edge of touchedEdges) {
    edge.length = +graphCum(edge.points.map(([x, , z]) => [x, z])).at(-1).toFixed(3);
    edge.physicsSafe = graphMaxHeadingJump(edge.points) < Math.PI / 4;
  }

  const connectors = [];
  for (const node of nodesByKey.values()) {
    node.signal = signalAt(node.point);
    for (const incomingId of node.incoming) for (const outgoingId of node.outgoing) {
      const incoming = edgeById.get(incomingId), outgoing = edgeById.get(outgoingId);
      if (!incoming || !outgoing || incoming.id === outgoing.id) continue;
      if (incoming.wayId === outgoing.wayId && incoming.direction !== outgoing.direction) continue;
      const inHeading = graphHeading(incoming.points.map(([x, , z]) => [x, z]), false);
      const outHeading = graphHeading(outgoing.points.map(([x, , z]) => [x, z]), true);
      let delta = outHeading - inHeading;
      while (delta > Math.PI) delta -= Math.PI * 2;
      while (delta < -Math.PI) delta += Math.PI * 2;
      // The elevated overpass carriageway may continue collinearly through its split
      // way nodes, but turns onto/from other ways on the overpass span are forbidden.
      if (graphNodeOnOverpass(node.point) && incoming.wayId !== outgoing.wayId && Math.abs(delta) > Math.PI / 6) continue;
      // A U-turn is not a legal lane connector for this traffic model. It
      // was previously falling through as a "straight" connector and could
      // send an NPC back along its incoming lane.
      if (Math.abs(delta) >= Math.PI * 0.8) continue;
      // With heading=atan2(dx,dz), positive rotation is left and negative is
      // right in the x=east, z=south world coordinate system.
      const isLeft = delta > Math.PI / 5 && delta < Math.PI * 0.8;
      const isRight = delta < -Math.PI / 5 && delta > -Math.PI * 0.8;
      const isTurn = isRight || isLeft;
      const turnDirection = isRight ? "right" : isLeft ? "left" : "straight";
      const viaNodeId = String(node.id).startsWith("osm:") ? Number(String(node.id).slice(4)) : null;

      let blockedByRestriction = false;
      for (const r of TURN_RESTRICTIONS) {
        if (Number(r.fromWayId) !== Number(incoming.wayId)) continue;
        if (r.viaNodeId != null && Number(r.viaNodeId) !== viaNodeId) continue;
        const toMatches = r.toWayId == null || Number(r.toWayId) === Number(outgoing.wayId);
        const rule = r.restriction;
        if (rule === "no_right_turn" && isRight && toMatches) { blockedByRestriction = true; break; }
        if (rule === "no_left_turn" && isLeft && toMatches) { blockedByRestriction = true; break; }
        if (rule === "no_straight_on" && !isTurn && toMatches) { blockedByRestriction = true; break; }
        if (rule === "no_u_turn" && toMatches && incoming.wayId === outgoing.wayId) { blockedByRestriction = true; break; }
        if (rule === "only_left_turn" && (!isLeft || Number(outgoing.wayId) !== Number(r.toWayId))) { blockedByRestriction = true; break; }
        if (rule === "only_right_turn" && (!isRight || Number(outgoing.wayId) !== Number(r.toWayId))) { blockedByRestriction = true; break; }
        if (rule === "only_straight_on" && (isTurn || Number(outgoing.wayId) !== Number(r.toWayId))) { blockedByRestriction = true; break; }
      }
      if (blockedByRestriction) continue;

      // Enforce Japanese Road Traffic Act turn-lane rules (leftmost lane -> left turn,
      // rightmost lane -> right turn), unless overridden by OSM turn:lanes or
      // an explicit intersection multi-lane turn exception.
      const fromLeft = (incoming.laneCount - 1) - incoming.lane;
      const matchedEx = TURN_LANE_EXCEPTIONS.find((ex) =>
        Number(ex.fromWayId) === Number(incoming.wayId)
        && (ex.viaNodeId == null || Number(ex.viaNodeId) === viaNodeId)
        && (ex.toWayId == null || Number(ex.toWayId) === Number(outgoing.wayId))
        && ex.turnDirection === turnDirection,
      ) ?? null;

      let laneAllowed = true;
      const targetCandidates = [];
      if (matchedEx) {
        if (turnDirection === "right") {
          laneAllowed = (matchedEx.allowedLanesFromRight ?? [0]).includes(incoming.lane);
          targetCandidates.push({ lane: Math.min(incoming.lane, outgoing.laneCount - 1), laneChange: false });
        } else if (turnDirection === "left") {
          laneAllowed = (matchedEx.allowedLanesFromLeft ?? [0]).includes(fromLeft);
          targetCandidates.push({ lane: Math.max(0, (outgoing.laneCount - 1) - fromLeft), laneChange: false });
        } else {
          if (matchedEx.allowedLanesFromRight) {
            laneAllowed = matchedEx.allowedLanesFromRight.includes(incoming.lane);
          } else if (matchedEx.allowedLanesFromLeft) {
            laneAllowed = matchedEx.allowedLanesFromLeft.includes(fromLeft);
          }
          targetCandidates.push({ lane: Math.min(incoming.lane, outgoing.laneCount - 1), laneChange: false });
        }
      } else if (incoming.turnTokens?.length) {
        const tokens = incoming.turnTokens;
        if (isLeft) {
          laneAllowed = tokens.some((tk) => tk === "left" || tk === "slight_left" || tk === "sharp_left");
          targetCandidates.push({ lane: Math.max(0, (outgoing.laneCount - 1) - fromLeft), laneChange: false });
        } else if (isRight) {
          laneAllowed = tokens.some((tk) => tk === "right" || tk === "slight_right" || tk === "sharp_right");
          targetCandidates.push({ lane: Math.min(incoming.lane, outgoing.laneCount - 1), laneChange: false });
        } else {
          laneAllowed = tokens.some((tk) => tk === "through" || tk === "none" || tk === "");
          targetCandidates.push({ lane: Math.min(incoming.lane, outgoing.laneCount - 1), laneChange: false });
        }
      } else if (isLeft) {
        laneAllowed = incoming.lane === incoming.laneCount - 1;
        targetCandidates.push({ lane: outgoing.laneCount - 1, laneChange: false });
      } else if (isRight) {
        laneAllowed = incoming.lane === 0;
        targetCandidates.push({ lane: 0, laneChange: false });
        if (laneAllowed && incoming.laneCount === 1 && outgoing.laneCount >= 2) {
          targetCandidates.push({ lane: outgoing.laneCount - 1, laneChange: true });
        }
      } else if (laneChangeNodes.has(node.id) && !isTurn && incoming.wayId === outgoing.wayId && laneProfileByWayId.has(Number(incoming.wayId))) {
        const continuingOut = Math.max(0, (outgoing.laneCount - 1) - fromLeft);
        if (outgoing.laneCount > incoming.laneCount) {
          targetCandidates.push({ lane: continuingOut, laneChange: false, curbAligned: true });
          if (incoming.lane === 0) {
            for (let l = 0; l < continuingOut; l++) {
              targetCandidates.push({ lane: l, laneChange: true, curbAligned: true });
            }
          }
        } else if (outgoing.laneCount < incoming.laneCount) {
          if (fromLeft < outgoing.laneCount) {
            targetCandidates.push({ lane: continuingOut, laneChange: false, curbAligned: true });
          } else {
            targetCandidates.push({ lane: 0, laneChange: true, curbAligned: true });
          }
        } else {
          targetCandidates.push({ lane: incoming.lane, laneChange: false, curbAligned: true });
          if (incoming.laneCount >= 2 && outgoing.laneCount >= 2) {
            if (incoming.lane + 1 < outgoing.laneCount) {
              targetCandidates.push({ lane: incoming.lane + 1, laneChange: true });
            }
            if (incoming.lane - 1 >= 0 && incoming.lane - 1 < outgoing.laneCount) {
              targetCandidates.push({ lane: incoming.lane - 1, laneChange: true });
            }
          }
        }
      } else {
        targetCandidates.push({ lane: Math.min(incoming.lane, outgoing.laneCount - 1), laneChange: false });
        if (outgoing.laneCount > incoming.laneCount && incoming.lane === incoming.laneCount - 1) {
          for (let l = incoming.lane + 1; l < outgoing.laneCount; l++) {
            targetCandidates.push({ lane: l, laneChange: true });
          }
        } else if (incoming.laneCount >= 2 && outgoing.laneCount >= 2) {
          if (incoming.lane + 1 < outgoing.laneCount) {
            targetCandidates.push({ lane: incoming.lane + 1, laneChange: true });
          }
          if (incoming.lane - 1 >= 0 && incoming.lane - 1 < outgoing.laneCount) {
            targetCandidates.push({ lane: incoming.lane - 1, laneChange: true });
          }
        }
      }
      const matchedTarget = laneAllowed ? targetCandidates.find((c) => c.lane === outgoing.lane) : null;
      if (!matchedTarget) continue;
      const isLaneChange = matchedTarget.laneChange;
      const a = incoming.points.at(-1), b = outgoing.points[0];
      const inVector = [Math.sin(inHeading), Math.cos(inHeading)];
      const outVector = [Math.sin(outHeading), Math.cos(outHeading)];
      const chord = Math.hypot(b[0] - a[0], b[2] - a[2]);
      if (isTurn && chord < 0.5) continue;
      const zeroLength = !isTurn && chord < 1e-3;
      if (isLaneChange && !isTurn && incoming.laneCount >= 2 && outgoing.laneCount >= 2) {
        if (zeroLength) continue;
        const dxLc = b[0] - a[0], dzLc = b[2] - a[2];
        if (dxLc * inVector[0] + dzLc * inVector[1] < 5.5 || dxLc * outVector[0] + dzLc * outVector[1] < 5.5) {
          continue;
        }
      }
      const dx = b[0] - a[0], dz = b[2] - a[2];
      if (!zeroLength && !isTurn) {
        if (dx * inVector[0] + dz * inVector[1] <= 0 || dx * outVector[0] + dz * outVector[1] <= 0) {
          continue;
        }
      }
      const makeBezier = (hA, hB) => {
        const cA = zeroLength
          ? [...a]
          : [a[0] + inVector[0] * hA, +(a[1] + (b[1] - a[1]) * 0.33).toFixed(3), a[2] + inVector[1] * hA];
        const cB = zeroLength
          ? [...b]
          : [b[0] - outVector[0] * hB, +(a[1] + (b[1] - a[1]) * 0.67).toFixed(3), b[2] - outVector[1] * hB];
        return [a, cA, cB, b];
      };
      let points = null;
      const guidedSpec = !zeroLength ? findConnectorGuide(JUNCTION_LAYOUTS, {
        nodeId: node.id,
        fromWayId: incoming.wayId,
        toWayId: outgoing.wayId,
        fromLane: incoming.lane,
        toLane: outgoing.lane,
      }, buildProjOrigin) : null;
      if (guidedSpec) {
        const cand = buildGuidedConnectorPolyline({
          start: a,
          end: b,
          inVector,
          outVector,
          viaPointsXZ: guidedSpec.viaPointsXZ,
          surfaceYAt: (x, z) => gridHeight(x, z),
          samplesPerSpan: 8,
        });
        if (graphConnectorGeometryValid(cand, inVector, outVector, isTurn, true)) {
          points = cand;
        }
      }
      if (zeroLength) {
        points = makeBezier(0, 0);
      } else if (!points && isTurn) {
        const candidatesHandles = [];
        const det = inVector[0] * outVector[1] - inVector[1] * outVector[0];
        if (Math.abs(det) > 1e-4) {
          const tA = (dx * outVector[1] - dz * outVector[0]) / det;
          const tB = (inVector[0] * dz - inVector[1] * dx) / det;
          if (tA > 0.3 && tB > 0.3 && tA < chord * 1.6 && tB < chord * 1.6) {
            candidatesHandles.push(
              [
                clamp(tA * 0.5523, 0.4, chord * 0.75),
                clamp(tB * 0.5523, 0.4, chord * 0.75),
              ],
              [
                clamp(tA * 0.62, 0.35, chord * 0.8),
                clamp(tB * 0.62, 0.35, chord * 0.8),
              ],
            );
          }
        }
        const dotIn = dx * inVector[0] + dz * inVector[1];
        const dotOut = dx * outVector[0] + dz * outVector[1];
        candidatesHandles.push(
          [clamp(chord * 0.35, 0.4, 3.5), clamp(chord * 0.35, 0.4, 3.5)],
          [clamp(chord * 0.25, 0.35, 3.0), clamp(chord * 0.25, 0.35, 3.0)],
          [clamp(dotIn * 0.45, 0.35, 4.5), clamp(dotOut * 0.45, 0.35, 4.5)],
          [clamp(chord * 0.45, 0.4, 4.5), clamp(chord * 0.2, 0.3, 2.5)],
          [clamp(chord * 0.2, 0.3, 2.5), clamp(chord * 0.45, 0.4, 4.5)],
          [clamp(chord * 0.18, 0.3, 2.0), clamp(chord * 0.18, 0.3, 2.0)],
          [clamp(chord * 0.14, 0.25, 1.8), clamp(chord * 0.14, 0.25, 1.8)],
        );
        for (const [hA, hB] of candidatesHandles) {
          const cand = makeBezier(hA, hB);
          if (graphConnectorGeometryValid(cand, inVector, outVector, true)) {
            points = cand;
            break;
          }
        }
      } else if (!points) {
        const allowSCurve = isLaneChange || incoming.laneCount !== outgoing.laneCount;
        const straightHandle = Math.min(chord * 0.35, 4.0);
        const cand = makeBezier(straightHandle, straightHandle);
        if (graphConnectorGeometryValid(cand, inVector, outVector, false, allowSCurve)) {
          points = cand;
        } else if (allowSCurve || Math.abs(delta) > Math.PI / 12) {
          const det = inVector[0] * outVector[1] - inVector[1] * outVector[0];
          const fallbacks = [];
          if (Math.abs(det) > 1e-4) {
            const tA = (dx * outVector[1] - dz * outVector[0]) / det;
            const tB = (inVector[0] * dz - inVector[1] * dx) / det;
            if (tA > 0.2 && tB > 0.2 && tA < chord * 1.6 && tB < chord * 1.6) {
              fallbacks.push([clamp(tA * 0.5523, 0.35, chord * 0.8), clamp(tB * 0.5523, 0.35, chord * 0.8)]);
            }
          }
          fallbacks.push(
            [clamp(chord * 0.28, 0.3, 3.0), clamp(chord * 0.28, 0.3, 3.0)],
            [clamp(chord * 0.45, 0.35, 3.5), clamp(chord * 0.45, 0.35, 3.5)],
          );
          for (const [hA, hB] of fallbacks) {
            const alt = makeBezier(hA, hB);
            if (graphConnectorGeometryValid(alt, inVector, outVector, false, allowSCurve)) {
              points = alt;
              break;
            }
          }
        }
      }
      if (!points) continue;
      connectors.push({
        id: `turn-${incoming.id}-${outgoing.id}`,
        node: node.id,
        from: incoming.id,
        to: outgoing.id,
        right: isRight,
        turn: isTurn,
        turnDirection: isRight ? "right" : isLeft ? "left" : "straight",
        ...(isLaneChange ? { laneChange: true } : {}),
        ...(matchedTarget.curbAligned ? { curbAligned: true } : {}),
        zeroLength,
        points,
      });
    }
  }
  for (const edge of edges) delete edge.turnTokens;
  const graph = { version: TRAFFIC_GRAPH_VERSION, branchMeters: TRAFFIC_BRANCH_METERS, nodes: [...nodesByKey.values()], edges, connectors };
  return { trafficGraph: graph, junctionRoads, streets };
}

function buildRoadOverlays(graph) {
  const crosswalkRoads = (osmSource.roads ?? []).filter(isPublicStreet);
  const roads = (osmSource.roads ?? []).filter(graphRoadAllowed);
  const vegetation = osmSource.vegetation?.greenAreas ?? [];
  const hedges = osmSource.hedges ?? [];
  const graphEdgesById = new Map((graph?.edges ?? []).map((edge) => [edge.id, edge]));
  const graphNodes = graph?.nodes ?? [];
  const extraPairLookup = new Map();
  for (const pair of EXTRA_MEDIAN_WAY_PAIRS) {
    if (!Array.isArray(pair?.wayIds) || pair.wayIds.length < 2) continue;
    const a = Number(pair.wayIds[0]), b = Number(pair.wayIds[1]);
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    extraPairLookup.set(key, pair);
  }
  const medians = [];
  const paired = new Set();
  const usable = (road) => ["trunk", "primary", "secondary", "tertiary"].includes(road.tags?.highway)
    && road.tags?.oneway
    && !NO_PHYSICAL_MEDIAN_WAY_IDS.has(Number(road.id));
  const nearestPointAndTangent = (pt, points) => {
    let best = { point: points[0], tangent: [1, 0], distance: Infinity };
    for (let sIdx = 1; sIdx < points.length; sIdx++) {
      const p0 = points[sIdx - 1], p1 = points[sIdx];
      const hit = nearestOnSegment(pt[0], pt[1], p0, p1);
      if (hit.distance < best.distance) {
        const sdx = p1[0] - p0[0], sdz = p1[1] - p0[1];
        const slen = Math.hypot(sdx, sdz) || 1;
        best = { point: hit.point, tangent: [sdx / slen, sdz / slen], distance: hit.distance };
      }
    }
    return best;
  };
  // Identify junction nodes that genuinely open/cross a median between opposing ways (a, b):
  // either an edge belonging to another way physically crosses between `a` and `b`, or
  // there is a signalized node with cross-street edges on the opposite side as well.
  const crossEdges = (graph?.edges ?? []).filter((e) => e.points?.length >= 2);
  const segsCross2D = (p1, p2, p3, p4) => {
    const ccw = (u, v, w) => (w[1] - u[1]) * (v[0] - u[0]) > (v[1] - u[1]) * (w[0] - u[0]);
    return ccw(p1, p3, p4) !== ccw(p2, p3, p4) && ccw(p1, p2, p3) !== ccw(p1, p2, p4);
  };
  const nodeCrossArms = new Map();
  for (const node of graphNodes) {
    const count = (node.incoming?.length ?? 0) + (node.outgoing?.length ?? 0);
    if (count < 4) continue;
    const dirs = [];
    for (const eid of [...(node.incoming ?? []), ...(node.outgoing ?? [])]) {
      const e = graphEdgesById.get(eid);
      if (!e || e.points.length < 2) continue;
      const p0 = e.from === node.id ? e.points[0] : e.points.at(-1);
      const p1 = e.from === node.id ? e.points[1] : e.points.at(-2);
      const dx = p1[0] - p0[0], dz = p1[2] - p0[2];
      const len = Math.hypot(dx, dz) || 1;
      dirs.push({ wayId: e.wayId, name: e.name ?? "", ux: dx / len, uz: dz / len });
    }
    nodeCrossArms.set(node.id, dirs);
  }
  for (let i = 0; i < roads.length; i++) for (let j = i + 1; j < roads.length; j++) {
    const a = roads[i], b = roads[j];
    if (!usable(a) || !usable(b)) continue;
    const idLo = Math.min(Number(a.id), Number(b.id));
    const idHi = Math.max(Number(a.id), Number(b.id));
    const extraPair = extraPairLookup.get(`${idLo}:${idHi}`) ?? null;
    const sameName = Boolean(a.tags?.name && a.tags.name === b.tags?.name);
    if (!sameName && !extraPair) continue;
    const medianName = extraPair?.name ?? a.tags?.name ?? "";
    const key = `${a.id}:${b.id}`;
    if (paired.has(key)) continue;
    const ca = graphCum(a.points);
    const steps = Math.min(80, Math.max(4, Math.ceil(ca.at(-1) / 8)));
    const rows = [];
    for (let k = 0; k <= steps; k++) {
      const targetS = (ca.at(-1) * k) / steps;
      const pa = graphPointAt(a.points, ca, targetS);
      const paNext = graphPointAt(a.points, ca, Math.min(ca.at(-1), targetS + 0.5));
      const paPrev = graphPointAt(a.points, ca, Math.max(0, targetS - 0.5));
      const adx = paNext[0] - paPrev[0], adz = paNext[1] - paPrev[1];
      const alen = Math.hypot(adx, adz) || 1;
      const ta = [adx / alen, adz / alen];
      const near = nearestPointAndTangent(pa, b.points);
      const pb = near.point;
      const dx = pb[0] - pa[0], dz = pb[1] - pa[1];
      const distance = Math.hypot(dx, dz);
      if (distance < 5 || distance > 24) continue;
      // Pair points perpendicularly across the opposing carriageways rather than
      // linearly along the way, so unmatched intersection extensions do not skew
      // medians diagonally into a travel lane.
      if (ta[0] * near.tangent[0] + ta[1] * near.tangent[1] > -0.7) continue;
      if (Math.abs((dx * ta[0] + dz * ta[1]) / distance) > 0.35) continue;
      const wa = numberTag(a.tags.width, Math.max(1, numberTag(a.tags.lanes, 2)) * LANE_WIDTH) / 2;
      const wb = numberTag(b.tags.width, Math.max(1, numberTag(b.tags.lanes, 2)) * LANE_WIDTH) / 2;
      if (distance <= wa + wb + 0.7) continue;
      rows.push([
        [pa[0] + (dx / distance) * (wa + 0.2), surfaceYAt(pa[0], pa[1]), pa[1] + (dz / distance) * (wa + 0.2)],
        [pb[0] - (dx / distance) * (wb + 0.2), surfaceYAt(pb[0], pb[1]), pb[1] - (dz / distance) * (wb + 0.2)],
      ]);
    }
    if (rows.length < 3) continue;
    const midpoint = rows[Math.floor(rows.length / 2)];
    const center = [(midpoint[0][0] + midpoint[1][0]) / 2, (midpoint[0][2] + midpoint[1][2]) / 2];
    const planted = vegetation.some((area) => pointInPolygon2d(center, area.polygon ?? []))
      || hedges.some((hedge) => nearestLineDistance(center, hedge.points ?? []) < 2.5);
    let run = [];
    let segment = 0;
    const commit = () => {
      if (run.length >= 3) medians.push({ id: `median-${a.id}-${b.id}-${segment++}`, name: medianName, rows: run, planted });
      run = [];
    };
    for (let ri = 0; ri < rows.length; ri++) {
      const row = rows[ri];
      const center = [(row[0][0] + row[1][0]) / 2, (row[0][2] + row[1][2]) / 2];
      const r0 = [row[0][0], row[0][2]];
      const r1 = [row[1][0], row[1][2]];
      const prevRow = rows[Math.max(0, ri - 1)];
      const nextRow = rows[Math.min(rows.length - 1, ri + 1)];
      const mDx = (nextRow[0][0] + nextRow[1][0] - prevRow[0][0] - prevRow[1][0]) * 0.5;
      const mDz = (nextRow[0][2] + nextRow[1][2] - prevRow[0][2] - prevRow[1][2]) * 0.5;
      const mLen = Math.hypot(mDx, mDz) || 1;
      const medTan = [mDx / mLen, mDz / mLen];
      const nDx = r1[0] - r0[0], nDz = r1[1] - r0[1];
      const nLen = Math.hypot(nDx, nDz) || 1;
      const medNorm = [nDx / nLen, nDz / nLen];
      const r0Ext = [r0[0] - medNorm[0] * 4.5, r0[1] - medNorm[1] * 4.5];
      const r1Ext = [r1[0] + medNorm[0] * 4.5, r1[1] + medNorm[1] * 4.5];
      const edgeCrossesMedian = crossEdges.some((ce) => {
        if (ce.wayId === a.id || ce.wayId === b.id) return false;
        const pts = ce.points;
        if (Math.abs(pts[0][0] - center[0]) > 40 && Math.abs(pts.at(-1)[0] - center[0]) > 40) return false;
        if (Math.abs(pts[0][2] - center[1]) > 40 && Math.abs(pts.at(-1)[2] - center[1]) > 40) return false;
        for (let k = 1; k < pts.length; k++) {
          if (segsCross2D(r0Ext, r1Ext, [pts[k - 1][0], pts[k - 1][2]], [pts[k][0], pts[k][2]])) return true;
        }
        return false;
      });
      // Only open the median at a node if another street actually crosses or enters from
      // the median side (not a one-sided minor T-junction on the outer curb side).
      const juncOpen = edgeCrossesMedian || graphNodes.some((node) => {
        if (!nodeCrossArms.has(node.id)) return false;
        const dMin = Math.min(graphDistance(node.point, center), graphDistance(node.point, r0), graphDistance(node.point, r1));
        if (dMin >= 14) return false;
        const toCenterX = center[0] - node.point[0], toCenterZ = center[1] - node.point[1];
        const tcLen = Math.hypot(toCenterX, toCenterZ) || 1;
        const inwardX = toCenterX / tcLen, inwardZ = toCenterZ / tcLen;
        const arms = nodeCrossArms.get(node.id);
        return arms.some((arm) =>
          arm.wayId !== a.id && arm.wayId !== b.id && (!medianName || arm.name !== medianName)
          && (arm.ux * inwardX + arm.uz * inwardZ > 0.45),
        );
      });
      const routeOpen = [center, r0, r1].some((pt) => {
        const proj = projectToRouteCenter(pt[0], pt[1]);
        const crossDot = Math.abs(medTan[0] * proj.tx + medTan[1] * proj.tz);
        const roadHalf = Math.max(Number(proj.section?.wL) || 4, Number(proj.section?.wR) || 4);
        return crossDot < 0.7 && proj.dist < roadHalf + 3.5;
      });
      if (juncOpen || routeOpen) commit();
      else run.push(row);
    }
    commit();
  }
  const crosswalks = [];
  const crosswalkCenters = [];
  const crosswalkSegments = [];
  const segmentToSegmentDistance2d = (a, b, c, d) => {
    const ccw = (p1, p2, p3) => (p3[1] - p1[1]) * (p2[0] - p1[0]) > (p2[1] - p1[1]) * (p3[0] - p1[0]);
    if (ccw(a, c, d) !== ccw(b, c, d) && ccw(a, b, c) !== ccw(a, b, d)) return 0;
    return Math.min(
      nearestOnSegment(a[0], a[1], c, d).distance,
      nearestOnSegment(b[0], b[1], c, d).distance,
      nearestOnSegment(c[0], c[1], a, b).distance,
      nearestOnSegment(d[0], d[1], a, b).distance,
    );
  };
  const nearestRoutePoint = (x, z) => {
    let best = { s: 0, distance: Infinity };
    for (let segment = 1; segment < nodes.length; segment++) {
      const a = nodes[segment - 1], b = nodes[segment];
      const hit = nearestOnSegment(x, z, [a.x, a.z], [b.x, b.z]);
      if (hit.distance < best.distance) {
        const length = Math.hypot(b.x - a.x, b.z - a.z) || 1;
        const along = Math.hypot(hit.point[0] - a.x, hit.point[1] - a.z);
        best = { s: a.s + (b.s - a.s) * Math.min(1, along / length), distance: hit.distance };
      }
    }
    return best;
  };
  const exclusionRuns = (PATCHES_STRUCTURES.OVERPASSES ?? []).map(bridge => bridge.crosswalkExclusion).filter(Boolean);
  const isBridgeCrosswalk = ([x, z]) => exclusionRuns.some(({ axis, halfWidthM }) => axis.slice(1).some((b, i) => {
    const a = axis[i], dx = b[0] - a[0], dz = b[1] - a[1];
    const t = ((x - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz);
    return t >= 0 && t <= 1 && Math.hypot(x - a[0] - dx * t, z - a[1] - dz * t) < halfWidthM;
  }));
  const addCrosswalk = (id, a, b, crosswalkWidth, metadata = {}, checkRoadDirection = true) => {
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const length = Math.hypot(dx, dz);
    if (length < 2) return false;
    const ux = dx / length, uz = dz / length, vx = -uz, vz = ux;
    const midpoint = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const routeHit = nearestRoutePoint(midpoint[0], midpoint[1]);
    if (isBridgeCrosswalk(midpoint)) return false;
    if (checkRoadDirection) {
      let nearestRoad = null;
      let nearestNonServiceDist = Infinity;
      for (const road of crosswalkRoads) {
        const isService = road.tags?.highway === "service";
        for (let segment = 1; segment < road.points.length; segment++) {
          const ra = road.points[segment - 1], rb = road.points[segment];
          const hit = nearestOnSegment(midpoint[0], midpoint[1], ra, rb);
          if (!isService && hit.distance < nearestNonServiceDist) nearestNonServiceDist = hit.distance;
          if (!nearestRoad || hit.distance < nearestRoad.distance) {
            const rdx = rb[0] - ra[0], rdz = rb[1] - ra[1], rlength = Math.hypot(rdx, rdz) || 1;
            nearestRoad = { distance: hit.distance, tangent: [rdx / rlength, rdz / rlength] };
          }
        }
      }
      // Some OSM footways are tagged as crossings for their entire
      // longitudinal sidewalk run.  A zebra must cross the carriageway, so
      // discard segments that are effectively parallel to their nearest road,
      // or short sidewalk stubs far from any non-service road centerline.
      if (nearestRoad && Math.abs(ux * nearestRoad.tangent[0] + uz * nearestRoad.tangent[1]) > 0.85) return false;
      if (length < 5.0 && nearestNonServiceDist > 2.5) return false;
    }
    // The crossing line is the repeat axis. Each white bar is perpendicular
    // to it, with a 45 cm stripe and a 50 cm gap.
    const stripeWidth = 0.45;
    const stripeHalfWidth = stripeWidth / 2;
    const stripeGap = 0.50;
    const stripePitch = stripeWidth + stripeGap;
    const stripeCount = Math.floor((length + stripeGap) / stripePitch);
    if (stripeCount <= 0) return false;
    const totalStripeSpan = stripeCount * stripeWidth + (stripeCount - 1) * stripeGap;
    const halfLong = Math.max(4.0, Number(crosswalkWidth) || 4.0) / 2;
    const strips = [];
    for (let stripe = 0; stripe < stripeCount; stripe++) {
      const offset = -totalStripeSpan / 2 + stripeHalfWidth + stripe * stripePitch;
      const center = [midpoint[0] + ux * offset, midpoint[1] + uz * offset];
      const polygon = [
        [center[0] - vx * halfLong - ux * stripeHalfWidth, center[1] - vz * halfLong - uz * stripeHalfWidth],
        [center[0] + vx * halfLong - ux * stripeHalfWidth, center[1] + vz * halfLong - uz * stripeHalfWidth],
        [center[0] + vx * halfLong + ux * stripeHalfWidth, center[1] + vz * halfLong + uz * stripeHalfWidth],
        [center[0] - vx * halfLong + ux * stripeHalfWidth, center[1] - vz * halfLong + uz * stripeHalfWidth],
      ];
      strips.push(polygon.map(([x, z]) => [x, gridHeight(x, z), z]));
    }
    crosswalks.push({
      id,
      ...metadata,
      routeS: +routeHit.s.toFixed(3),
      routeDistance: +routeHit.distance.toFixed(3),
      stripes: strips,
    });
    crosswalkCenters.push(midpoint);
    crosswalkSegments.push({ a, b, midpoint, ux, uz, halfWidth: halfLong, source: metadata.source });
    return true;
  };
  for (const crossing of osmSource.crossings ?? []) {
    const points = crossing.points ?? [];
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i];
      addCrosswalk(
        `crosswalk-${crossing.id}-${i}`,
        a,
        b,
        numberTag(crossing.tags?.width, 4.0),
        { source: "osm", sourceId: crossing.id },
      );
    }
  }
  const segmentsIntersect2d = (a, b, c, d) => {
    const ccw = (p1, p2, p3) => (p3[1] - p1[1]) * (p2[0] - p1[0]) > (p2[1] - p1[1]) * (p3[0] - p1[0]);
    return ccw(a, c, d) !== ccw(b, c, d) && ccw(a, b, c) !== ccw(a, b, d);
  };
  const nonServiceRoads = crosswalkRoads.filter((road) => road.tags?.highway !== "service");
  // Fixed regional crosswalks are selected by roads in the World extract.
  // They never rotate or shift with the active service's approach.
  const extraCrosswalks = (PATCHES_ROADS.EXTRA_CROSSWALKS ?? []).filter(crossing => {
    const x = (crossing.a[0] + crossing.b[0]) / 2, z = (crossing.a[1] + crossing.b[1]) / 2;
    return nonServiceRoads.some(road => road.points.some((p, i) =>
      i > 0 && nearestOnSegment(x, z, road.points[i - 1], p).distance < 20));
  });
  const addCatalogCrosswalk = patch => addCrosswalk(patch.id, patch.a, patch.b, Number(patch.width) || 4,
    { source: patch.replacesSidewalkInference ? "intersection" : "patch", intersection: patch.label }, false);
  for (const patch of extraCrosswalks.filter(p => p.replacesSidewalkInference)) addCatalogCrosswalk(patch);
  for (const sidewalk of osmSource.sidewalks ?? []) {
    const points = sidewalk.points ?? [];
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i];
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const length = Math.hypot(dx, dz);
      if (length < 2.5 || length > 25) continue;
      const ux = dx / length, uz = dz / length;
      const midpoint = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      let crossesRoad = false;
      for (const road of nonServiceRoads) {
        const rpts = road.points ?? [];
        for (let j = 1; j < rpts.length; j++) {
          const c = rpts[j - 1], d = rpts[j];
          const rdx = d[0] - c[0], rdz = d[1] - c[1];
          const rlen = Math.hypot(rdx, rdz);
          if (rlen < 0.5) continue;
          const dot = Math.abs(ux * (rdx / rlen) + uz * (rdz / rlen));
          if (dot >= 0.55) continue;
          if (segmentsIntersect2d(a, b, c, d) || nearestOnSegment(midpoint[0], midpoint[1], c, d).distance <= 1.5) {
            crossesRoad = true;
            break;
          }
        }
        if (crossesRoad) break;
      }
      if (!crossesRoad) continue;
      if (crosswalkCenters.some((centerPt) => Math.hypot(centerPt[0] - midpoint[0], centerPt[1] - midpoint[1]) < 5.0)) continue;
      if (crosswalkSegments.some((seg) => segmentToSegmentDistance2d(a, b, seg.a, seg.b) <= seg.halfWidth + 0.8)) continue;
      if (crosswalkSegments.some((seg) => {
        if (seg.source !== "intersection") return false;
        const dist = Math.hypot(seg.midpoint[0] - midpoint[0], seg.midpoint[1] - midpoint[1]);
        const dot = Math.abs(ux * seg.ux + uz * seg.uz);
        return dist <= 14.0 && dot >= 0.8;
      })) continue;
      addCrosswalk(
        `crosswalk-sidewalk-${sidewalk.id}-${i}`,
        a,
        b,
        Math.max(3.0, numberTag(sidewalk.tags?.width, 4.0)),
        { source: "osm-sidewalk-crossing", sourceId: sidewalk.id },
        true,
      );
    }
  }
  for (const patch of extraCrosswalks.filter(p => !p.replacesSidewalkInference)) addCatalogCrosswalk(patch);
  const pedestrianWays = osmSource.pedestrianWays ?? [];
  const nearCrosswalkMargin = (x, z, margin = 0.4) => {
    for (const cw of crosswalks) {
      for (const stripe of cw.stripes ?? []) {
        const poly = stripe.map((pt) => [pt[0], pt[2]]);
        if (poly.length >= 3 && contains(poly, x, z)) return true;
        for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
          if (nearestOnSegment(x, z, poly[j], poly[i]).distance <= margin) return true;
        }
      }
    }
    return false;
  };
  const trimRowsAtCrosswalks = (rows) => {
    let start = 0, end = rows.length - 1;
    const rowTouches = (row) => {
      const mx = (row[0][0] + row[1][0]) / 2, mz = (row[0][2] + row[1][2]) / 2;
      return nearCrosswalkMargin(mx, mz, 0.35)
        || nearCrosswalkMargin(row[0][0], row[0][2], 0.2)
        || nearCrosswalkMargin(row[1][0], row[1][2], 0.2);
    };
    while (start < end - 1 && rowTouches(rows[start])) start++;
    while (end > start + 1 && rowTouches(rows[end])) end--;
    return rows.slice(start, end + 1);
  };
  const resamplePoints2d = (points, maxStep = 3.0) => {
    if (!Array.isArray(points) || points.length < 2) return points ?? [];
    const out = [points[0]];
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i];
      const dist = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const steps = Math.max(1, Math.ceil(dist / maxStep));
      for (let k = 1; k <= steps; k++) {
        const t = k / steps;
        out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      }
    }
    return out;
  };
  const bridgeSidewalks = pedestrianWays
    .filter((way) => BRIDGE_SIDEWALK_WAY_IDS.has(Number(way.id)))
    .map((way) => {
      const points = resamplePoints2d(way.points ?? [], 3.0);
      const rawRows = sidewalkRows(points, numberTag(way.tags?.width, 2.0), surfaceYAt);
      const rows = trimRowsAtCrosswalks(rawRows);
      return {
        id: `sidewalk-${way.id}`,
        wayId: Number(way.id),
        width: numberTag(way.tags?.width, 2.0),
        rows,
      };
    })
    .filter((item) => item.rows.length >= 2);
  const deckEnds = new Set(pedestrianWays.filter((way) => way.tags?.highway !== "steps").flatMap((way) => [graphPointKey(way.points[0]), graphPointKey(way.points.at(-1))]));
  const footbridges = pedestrianWays
    .filter((way) =>
      !BRIDGE_SIDEWALK_WAY_IDS.has(Number(way.id))
      && !REMOVED_OVERLAPPING_FOOTBRIDGE_WAY_IDS.has(Number(way.id)),
    )
    .map((way) => {
      const points = way.points ?? [];
      // Sidewalks beside a river bridge are part of the same deck.  Use the
      // compiled PLATEAU road surface directly instead of floating them above
      // it with an independent pedestrian-bridge clearance.
      const isBridgeDeckSidewalk = activeExplicitBridgeSidewalkIds.has(String(way.id));
      const deckY = isBridgeDeckSidewalk ? null : Math.max(...points.map(([x, z]) => surfaceYAt(x, z))) + Number(PATCHES_ROADS.PEDESTRIAN_BRIDGE_CLEARANCE_M ?? 5.2);
      const steps = way.tags?.highway === "steps";
      const aHigh = deckEnds.has(graphPointKey(points[0]));
      const bHigh = deckEnds.has(graphPointKey(points.at(-1)));
      return {
        id: `pedestrian-${way.id}`,
        kind: steps ? "stairs" : "deck",
        width: numberTag(way.tags?.width, steps ? 1.8 : 2.0),
        points: points.map(([x, z], index) => {
          const ground = surfaceYAt(x, z);
          const t = points.length <= 1 ? 0 : index / (points.length - 1);
          const pointDeckY = isBridgeDeckSidewalk ? ground : deckY;
          const y = steps ? ((aHigh ? pointDeckY : ground) * (1 - t) + (bHigh ? pointDeckY : ground) * t) : pointDeckY;
          return [x, y, z];
        }),
      };
    }).filter((item) => item.points.length >= 2);
  return { medians, crosswalks, footbridges, bridgeSidewalks };
}

function nearestNode(x, z, start = 0, filterFn = null) {
  let best = start, bestD2 = Infinity;
  for (let i = start; i < nodes.length; i++) {
    if (filterFn && !filterFn(i)) continue;
    const d2 = (nodes[i].x - x) ** 2 + (nodes[i].z - z) ** 2;
    if (d2 < bestD2) { bestD2 = d2; best = i; }
  }
  return { index: best, distance: Math.sqrt(bestD2) };
}
let stopCursor = 0;
const hasTerminusBayNodes = lane.some((item) => item.overlay === "terminus-bay");
const routeSignalZones = (worldFeatures.signals ?? [])
  .map(compiledRouteObject)
  .map((sig) => {
    const intMatch = (worldFeatures.intersections ?? [])
      .map(compiledRouteObject)
      .filter((item) => Math.abs(item.s - sig.s) <= 18)
      .sort((a, b) => Math.abs(a.s - sig.s) - Math.abs(b.s - sig.s))[0];
    const halfCross = Math.max(4.0, Math.min(18.0, Number(intMatch?.width ?? 8) / 2));
    return { s: sig.s, halfCross };
  });
const stops = (route.stops ?? []).map((stop, stopIdx, stopArr) => {
  const [px, pz] = stop.platform ?? [0, 0];
  const isTerminal = stopIdx === stopArr.length - 1;
  let hit = isTerminal && hasTerminusBayNodes
    ? nearestNode(px, pz, stopCursor, (i) => lane[i]?.overlay === "terminus-bay")
    : nearestNode(px, pz, stopCursor);
  if (stopIdx > 0 && !isTerminal) {
    const node0 = nodes[hit.index];
    const overlapSig = routeSignalZones.find((sig) =>
      node0.s - 9.5 < sig.s + sig.halfCross + 1.5
      && node0.s + 1.5 > sig.s - sig.halfCross - 1.5
      && node0.s >= sig.s - sig.halfCross,
    );
    if (overlapSig) {
      const minClearS = overlapSig.s + overlapSig.halfCross + 11.5;
      const maxPlatS = node0.s + 18;
      let clearIdx = hit.index;
      while (clearIdx < nodes.length - 1 && nodes[clearIdx].s < minClearS) clearIdx++;
      if (nodes[clearIdx].s <= maxPlatS) {
        hit = {
          index: clearIdx,
          distance: Math.hypot(nodes[clearIdx].x - px, nodes[clearIdx].z - pz),
        };
      }
    }
  }
  stopCursor = hit.index;
  if (hit.distance > 28) throw new Error(`OSM stop ${stop.name} is ${hit.distance.toFixed(1)}m from generated driving path`);
  const node = nodes[hit.index];
  const tx = Math.sin(node.heading), tz = Math.cos(node.heading);
  const nx = -tz, nz = tx;
  const platformLateral = (px - node.x) * nx + (pz - node.z) * nz;
  const platformSide = Math.sign(platformLateral || -1);
  const bounds = driveBounds[hit.index] ?? { left: BUS_HALF_WIDTH + 0.5, right: BUS_HALF_WIDTH + 0.5 };
  // A platform mapped too close to the lane cannot require moving away
  // from the curb. Keep the full frame inside the narrowest approach.
  const approach = driveBounds.slice(Math.max(0, hit.index - 12), hit.index + 1)
    .filter(row => row.s >= node.s - 12);
  const available = Math.min(...approach.map(row => row.left));
  // Allow room for the painted edge and for the tail while pulling out.
  const dockMin = -Math.max(0, Math.min(available, LANE_WIDTH / 2 + 1.1) - BUS_HALF_WIDTH - 0.3);
  const dockMax = Math.max(0, bounds.right - BUS_HALF_WIDTH - 0.25);
  const dockLateral = clamp(
    platformSide * Math.max(0, Math.abs(platformLateral) - BUS_HALF_WIDTH - 0.35),
    dockMin,
    dockMax,
  );
  const dockX = node.x + nx * dockLateral;
  const dockZ = node.z + nz * dockLateral;
  const halfWidth = 1.3;
  // stop.s locates the front door, not the centre of the body.
  const frameOffset = CFG.bus.length / 2 - CFG.bus.rearOverhang - (CFG.bus.wheelbase + 1.3);
  const length = 6;
  const corners = [[-halfWidth, -length], [halfWidth, -length], [halfWidth, length], [-halfWidth, length]]
    .map(([l, a]) => [+(dockX + nx * l + tx * (a + frameOffset)).toFixed(3), +(dockZ + nz * l + tz * (a + frameOffset)).toFixed(3)]);
  return {
    ...stop,
    s: node.s,
    pose: { x: +dockX.toFixed(3), z: +dockZ.toFixed(3), y: node.y, heading: node.heading },
    dockLateral: +dockLateral.toFixed(3),
    // The OSM platform remains source metadata, but the visible pole and
    // waiting area must be attached to the compiled stopping pose.  This
    // avoids rendering a second, detached stop when a platform node is set
    // back from the carriageway.
    anchor: {
      x: +(dockX + nx * platformSide * (halfWidth + 1.1)).toFixed(3),
      z: +(dockZ + nz * platformSide * (halfWidth + 1.1)).toFixed(3),
      side: platformSide,
    },
    frame: corners,
    platform: stop.platform,
    platformDistance: +hit.distance.toFixed(3),
  };
});

const sectionsList = compiledSections();
const trafficPaths = compiledTrafficPaths();
// A section's nominal driving envelope can be narrower than the paved
// shoulder beside a continuous lane. Measure that shoulder on its road
// polygon so a single narrow slice does not interrupt the painted edge.
const mainLanesForPaint = trafficPaths.filter(lane => lane.role === "main");
for (const [i, node] of nodes.entries()) {
  if (physicalLaneRows[i].overlay) continue;
  const active = mainLanesForPaint.filter(lane => lane.active[i]);
  const bounds = driveBounds[i];
  for (const [side, width, field] of [[-1, bounds.left, "markingLeft"], [1, bounds.right, "markingRight"]]) {
    const outer = Math.max(0, ...active.map(lane => side * lane.laterals[i]));
    if (width >= outer + 1.25) continue;
    const nx = -side * Math.cos(node.heading), nz = side * Math.sin(node.heading);
    // Follow the same polygon all the way from the lane to the stripe. This
    // cannot borrow an adjacent shoulder across a median or a road below.
    const surfaces = candidates(node.x + nx * outer, node.z + nz * outer).filter(surface =>
      surface.kind !== "sidewalk" && (!node.structure || surface.id === center[i].feature.id));
    const supported = surfaces.some(surface => [0, 0.25, 0.5, 0.75, 1, 1.25].every(extra =>
      contains(surface.points, node.x + nx * (outer + extra), node.z + nz * (outer + extra))));
    if (supported) bounds[field] = +(outer + 1.25).toFixed(3);
  }
}
const { trafficGraph, junctionRoads, streets } = buildTrafficGraph();
const roadOverlays = buildRoadOverlays(trafficGraph);

function compiledBridge(bridge) {
  const result = { ...compiledRouteObject(bridge) };
  const rawFrom = Number(bridge.s) - Number(bridge.length ?? 0) / 2;
  const rawTo = Number(bridge.s) + Number(bridge.length ?? 0) / 2;
  const explicitRange = explicitBridgeRanges.get(bridge.name) ?? null;
  const osmRange = explicitRange ?? osmBridgeRawRangeFor(rawFrom, rawTo);
  if (osmRange) {
    const from = compiledS(osmRange[0]);
    const to = compiledS(osmRange[1]);
    result.s = +((from + to) / 2).toFixed(3);
    result.length = +(to - from).toFixed(3);
  }
  return result;
}

function railEdgesForBridge(bridge) {
  const center = compiledBridge(bridge);
  const span = Number(center.length ?? 0);
  const from = Math.max(0, center.s - span / 2);
  const to = Math.min(nodes.at(-1).s, center.s + span / 2);
  const headingDiff = (a, b) => {
    let d = a - b;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    return d;
  };
  const samplePose = (s) => {
    let i = 0;
    while (i < nodes.length - 2 && nodes[i + 1].s < s) i++;
    const a = nodes[i], b = nodes[i + 1];
    const t = clamp((s - a.s) / Math.max(1e-6, b.s - a.s), 0, 1);
    const boundsA = driveBounds[i], boundsB = driveBounds[i + 1];
    const x = a.x + (b.x - a.x) * t, z = a.z + (b.z - a.z) * t;
    const y = a.y + (b.y - a.y) * t;
    let dh = b.heading - a.heading;
    while (dh > Math.PI) dh -= Math.PI * 2;
    while (dh < -Math.PI) dh += Math.PI * 2;
    const heading = a.heading + dh * t;
    const nx = -Math.cos(heading), nz = Math.sin(heading);
    const left = boundsA.left + (boundsB.left - boundsA.left) * t;
    const right = boundsA.right + (boundsB.right - boundsA.right) * t;
    return { x, y, z, heading, nx, nz, left, right };
  };

  // Pin bridge rails to the bridge deck's straight alignment so an entry/exit
  // bus turn at a bridge-end T-junction (such as 小枝橋東詰) never bends a
  // bridge railing sideways across the cross street.
  const midS = clamp(center.s, from, to);
  const midHeading = samplePose(midS).heading;
  let straightFrom = midS;
  for (let s = midS; s >= from; s -= 1.0) {
    const ss = Math.max(from, s);
    if (Math.abs(headingDiff(samplePose(ss).heading, midHeading)) > 0.04) break;
    straightFrom = ss;
    if (ss === from) break;
  }
  let straightTo = midS;
  for (let s = midS; s <= to; s += 1.0) {
    const ss = Math.min(to, s);
    if (Math.abs(headingDiff(samplePose(ss).heading, midHeading)) > 0.04) break;
    straightTo = ss;
    if (ss === to) break;
  }
  const anchorEntry = samplePose(straightFrom);
  const anchorExit = samplePose(straightTo);
  const entryTurnDelta = headingDiff(anchorEntry.heading, samplePose(from).heading);
  const exitTurnDelta = headingDiff(samplePose(to).heading, anchorExit.heading);
  // Negative headingDelta (angle = atan2(dx, dz)) is a right turn (+1 right side is inside);
  // positive is a left turn (-1 left side is inside).
  const insideEntrySide = entryTurnDelta > 0.15 ? -1 : entryTurnDelta < -0.15 ? 1 : 0;
  const insideExitSide = exitTurnDelta > 0.15 ? -1 : exitTurnDelta < -0.15 ? 1 : 0;

  const section = sectionsList.find(item => center.s >= item.from && center.s <= item.to);
  let deckLeft = null, deckRight = null;
  // Measure the shoulder on divided decks and on bridges with a turn
  // lane. A lane boundary at an entering taper is not the deck edge.
  if (section?.oneWay || section?.lanesB === 0 || section?.lanes > 2) {
    const lExt = [], rExt = [];
    const innerFrom = Math.max(straightFrom, from + span * 0.15);
    const innerTo = Math.min(straightTo, to - span * 0.15);
    if (innerTo > innerFrom + 1) {
      const step = Math.max(4, (innerTo - innerFrom) / 14);
      for (let s = innerFrom; s <= innerTo + 1e-6; s += step) {
        const sp = samplePose(Math.min(s, innerTo));
        lExt.push(corridorSurfaceExtent({ x: sp.x, z: sp.z, overlay: false }, sp.nx, sp.nz, -1));
        rExt.push(corridorSurfaceExtent({ x: sp.x, z: sp.z, overlay: false }, sp.nx, sp.nz, 1));
      }
      if (lExt.length && rExt.length) {
        deckLeft = Math.max(2.0, median(lExt) - 0.2);
        // At the opposing taper leave the barrier outside the traffic
        // surface. A divided deck instead borders the median.
        const inset = section.lanesB > 0 ? -0.25 : 0.2;
        deckRight = Math.max(2.0, median(rExt) - inset);
      }
    }
  }
  const pointForSide = (s, side) => {
    const yPose = samplePose(s);
    let sp = yPose;
    let ds = 0;
    if (s < straightFrom) {
      sp = anchorEntry;
      ds = s - straightFrom;
      if (insideEntrySide === side) ds = Math.max(-4.0, ds);
    } else if (s > straightTo) {
      sp = anchorExit;
      ds = s - straightTo;
      if (insideExitSide === side) ds = Math.min(4.0, ds);
    }
    const tx = Math.sin(sp.heading), tz = Math.cos(sp.heading);
    const w = side < 0
      ? (deckLeft != null ? Math.max(sp.left, deckLeft) : sp.left)
      : (deckRight != null ? Math.max(sp.right, deckRight) : sp.right);
    const cx = sp.x + tx * ds + sp.nx * side * w;
    const cz = sp.z + tz * ds + sp.nz * side * w;
    return [+cx.toFixed(3), +yPose.y.toFixed(3), +cz.toFixed(3)];
  };
  const left = [], right = [];
  for (let s = from; ; s += 2.5) {
    const ss = Math.min(s, to);
    const lPt = pointForSide(ss, -1);
    const rPt = pointForSide(ss, 1);
    const prevL = left.at(-1);
    const prevR = right.at(-1);
    if (!prevL || Math.hypot(lPt[0] - prevL[0], lPt[2] - prevL[2]) > 0.2) left.push(lPt);
    if (!prevR || Math.hypot(rPt[0] - prevR[0], rPt[2] - prevR[2]) > 0.2) right.push(rPt);
    if (s >= to) break;
  }
  // On an undivided bridge the mapped sidewalk gives a more precise
  // railing alignment than a projection of the merging traffic lane.
  if (section?.lanesB > 0 && section.lanes > 2) {
    const mid = samplePose(midS);
    for (const walk of roadOverlays.bridgeSidewalks) {
      const rows = walk.rows;
      const distance = p => Math.hypot(p[0] - mid.x, p[2] - mid.z);
      if (!rows.some(row => distance(row[0]) < 10)) continue;
      const sign = (rows[0][0][0] - mid.x) * mid.nx + (rows[0][0][2] - mid.z) * mid.nz;
      const edge = rows.map(pair => pair.reduce((a, b) => distance(a) > distance(b) ? a : b));
      if (Math.abs(Math.hypot(edge[0][0] - edge.at(-1)[0], edge[0][2] - edge.at(-1)[2]) - span) > 5) continue;
      if (distanceToEntry(edge[0]) > distanceToEntry(edge.at(-1))) edge.reverse();
      const side = sign < 0 ? left : right;
      side.splice(0, side.length, ...edge);
    }
  }
  function distanceToEntry(p) {
    return Math.hypot(p[0] - anchorEntry.x, p[2] - anchorEntry.z);
  }
  return { ...center, railEdges: { left, right } };
}

const compiledIntersections = (worldFeatures.intersections ?? []).map(compiledRouteObject);
const compiledTurnIntersections = (worldFeatures.turnIntersections ?? []).map(compiledRouteObject);

function routeStateAt(s) {
  const maxS = nodes.at(-1)?.s ?? 0;
  const clamped = clamp(s, 0, maxS);
  let i = 0;
  while (i < nodes.length - 2 && nodes[i + 1].s < clamped) i++;
  const a = nodes[i], b = nodes[i + 1] ?? a;
  const seg = Math.max(1e-6, b.s - a.s);
  const t = clamp((clamped - a.s) / seg, 0, 1);
  let dh = b.heading - a.heading;
  while (dh > Math.PI) dh -= 2 * Math.PI;
  while (dh < -Math.PI) dh += 2 * Math.PI;
  const heading = a.heading + dh * t;
  const tx = Math.sin(heading), tz = Math.cos(heading);
  const rx = -tz, rz = tx;
  const ba = driveBounds[i] ?? { left: 2, right: 4 };
  const bb = driveBounds[i + 1] ?? ba;
  const sec = sectionsList.find((item) => clamped >= item.from && clamped <= item.to) ?? sectionsList.at(-1);
  return {
    index: i,
    s: clamped,
    x: a.x + (b.x - a.x) * t,
    z: a.z + (b.z - a.z) * t,
    heading,
    tx,
    tz,
    rx,
    rz,
    left: ba.left + (bb.left - ba.left) * t,
    right: ba.right + (bb.right - ba.right) * t,
    section: sec,
  };
}

function isInsideCarriageway(x, z, centerS) {
  const minS = centerS - 45, maxS = centerS + 45;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.s < minS || n.s > maxS) continue;
    const tx = Math.sin(n.heading), tz = Math.cos(n.heading);
    const rx = -tz, rz = tx;
    const dx = x - n.x, dz = z - n.z;
    const along = dx * tx + dz * tz;
    if (Math.abs(along) > 2.6) continue;
    const lat = dx * rx + dz * rz;
    const bounds = driveBounds[i] ?? { left: 2, right: 4 };
    if (lat >= -(bounds.left + 0.75) && lat <= bounds.right + 0.75) return true;
  }
  for (const tp of trafficPaths) {
    if (tp.role !== "main" || !tp.points?.length) continue;
    for (let i = 0; i < tp.points.length; i++) {
      if (tp.active && !tp.active[i]) continue;
      if (Math.abs((nodes[i]?.s ?? 0) - centerS) > 45) continue;
      const pt = tp.points[i];
      if (Math.hypot(x - pt[0], z - pt[1]) < 2.4) return true;
    }
  }
  for (const edge of trafficGraph?.edges ?? []) {
    const pts = edge.points ?? [];
    for (let i = 1; i < pts.length; i++) {
      const a = [pts[i - 1][0], pts[i - 1][2]], b = [pts[i][0], pts[i][2]];
      if (Math.max(a[0], b[0]) < x - 4 || Math.min(a[0], b[0]) > x + 4) continue;
      if (Math.max(a[1], b[1]) < z - 4 || Math.min(a[1], b[1]) > z + 4) continue;
      if (nearestOnSegment(x, z, a, b).distance < 2.8) return true;
    }
  }
  for (const cw of roadOverlays?.crosswalks ?? []) {
    if (Math.abs((cw.routeS ?? 0) - centerS) > 55) continue;
    for (const stripe of cw.stripes ?? []) {
      const poly = stripe.map((pt) => [pt[0], pt[2]]);
      if (poly.length >= 3 && contains(poly, x, z)) return true;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        if (nearestOnSegment(x, z, poly[j], poly[i]).distance < 0.9) return true;
      }
    }
  }
  return false;
}

const longitudinalSidewalkIndex = (() => {
  const nonServiceRoads = (osmSource.roads ?? []).filter((r) => r.points?.length >= 2 && r.tags?.highway !== "service");
  const segmentsIntersect2d = (a, b, c, d) => {
    const ccw = (p1, p2, p3) => (p3[1] - p1[1]) * (p2[0] - p1[0]) > (p2[1] - p1[1]) * (p3[0] - p1[0]);
    return ccw(a, c, d) !== ccw(b, c, d) && ccw(a, b, c) !== ccw(a, b, d);
  };
  const items = [];
  for (const sw of osmSource.sidewalks ?? []) {
    const pts = sw.points ?? [];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 0.5) continue;
      if (len >= 2.5 && len <= 25) {
        const ux = (b[0] - a[0]) / len, uz = (b[1] - a[1]) / len;
        const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        const crosses = nonServiceRoads.some((rd) => {
          for (let j = 1; j < rd.points.length; j++) {
            const c = rd.points[j - 1], d = rd.points[j];
            const rlen = Math.hypot(d[0] - c[0], d[1] - c[1]);
            if (rlen < 0.5) continue;
            if (Math.abs(ux * ((d[0] - c[0]) / rlen) + uz * ((d[1] - c[1]) / rlen)) >= 0.55) continue;
            if (segmentsIntersect2d(a, b, c, d) || nearestOnSegment(mid[0], mid[1], c, d).distance <= 1.5) return true;
          }
          return false;
        });
        if (crosses) continue;
      }
      const halfW = Math.max(1.0, numberTag(sw.tags?.width, 2.5) / 2);
      items.push({
        a, b, halfW,
        minX: Math.min(a[0], b[0]) - halfW - 1,
        maxX: Math.max(a[0], b[0]) + halfW + 1,
        minZ: Math.min(a[1], b[1]) - halfW - 1,
        maxZ: Math.max(a[1], b[1]) + halfW + 1,
      });
    }
  }
  return items;
})();

function onPlateauRoad(x, z) {
  return candidates(x, z).some(feature => feature.kind !== "sidewalk" && contains(feature.points, x, z));
}

const polyBoundsOf = (pts) => {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const [x, z] of pts) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { minX, maxX, minZ, maxZ };
};
const rowsToPolygon2d = (rows) => [
  ...rows.map((row) => [row[0][0], row[0][2]]),
  ...rows.slice().reverse().map((row) => [row[1][0], row[1][2]]),
];

const signalEnvPolys = (() => {
  const sidewalks = [];
  for (const f of transport.features ?? []) {
    if (f.kind === "sidewalk" && (f.polygon?.length ?? 0) >= 3) {
      const pts = f.polygon.map(([x, , z]) => [x, z]);
      sidewalks.push({ pts, bounds: polyBoundsOf(pts) });
    }
  }
  if (fs.existsSync(osmOverlaysFile)) {
    const ov = read(osmOverlaysFile);
    for (const f of ov.features ?? []) {
      if (f.kind === "sidewalk" && (f.polygon?.length ?? 0) >= 3) {
        const pts = f.polygon.map(([x, , z]) => [x, z]);
        sidewalks.push({ pts, bounds: polyBoundsOf(pts) });
      }
    }
  }
  for (const bs of roadOverlays?.bridgeSidewalks ?? []) {
    if ((bs.rows?.length ?? 0) >= 2) {
      const pts = rowsToPolygon2d(bs.rows);
      sidewalks.push({ pts, bounds: polyBoundsOf(pts) });
    }
  }
  const medians = [];
  for (const m of roadOverlays?.medians ?? []) {
    if ((m.rows?.length ?? 0) >= 2) {
      const pts = rowsToPolygon2d(m.rows);
      const cx = pts.reduce((a, p) => a + p[0], 0) / pts.length;
      const cz = pts.reduce((a, p) => a + p[1], 0) / pts.length;
      medians.push({ pts, bounds: polyBoundsOf(pts), rows: m.rows, cx, cz });
    }
  }
  const buildings = [];
  if (fs.existsSync(buildingsFile)) {
    const bldg = read(buildingsFile);
    for (const f of bldg.features ?? []) {
      if ((f.footprint?.length ?? 0) >= 3) {
        const pts = f.footprint.map(([x, z]) => [x, z]);
        buildings.push({ pts, bounds: polyBoundsOf(pts) });
      }
    }
  }
  return { sidewalks, medians, buildings };
})();

const insideAnyPoly = (list, x, z) => list.some(
  (p) => x >= p.bounds.minX && x <= p.bounds.maxX && z >= p.bounds.minZ && z <= p.bounds.maxZ && contains(p.pts, x, z),
);
const isOnRenderedSidewalk = (x, z) => insideAnyPoly(signalEnvPolys.sidewalks, x, z);
const isOnMedianPoly = (x, z) => insideAnyPoly(signalEnvPolys.medians, x, z);
const isInsideBuilding = (x, z) => insideAnyPoly(signalEnvPolys.buildings, x, z);

function isRoadsideVergeOrSidewalk(x, z) {
  if (!onPlateauRoad(x, z)) return !isInsideBuilding(x, z);
  return isOnRenderedSidewalk(x, z) && !isInsideBuilding(x, z);
}

function isValidPoleSpot(x, z, centerS, placement = "corner") {
  if (isInsideBuilding(x, z)) return false;
  if (placement === "median") {
    return isOnMedianPoly(x, z) || (!onPlateauRoad(x, z) && !isInsideCarriageway(x, z, centerS));
  }
  if (isInsideCarriageway(x, z, centerS)) return false;
  return !onPlateauRoad(x, z) || isOnRenderedSidewalk(x, z);
}

function snapPoleToValidSpot(seedX, seedZ, centerS, options = {}) {
  const { placement = "corner", maxRadius = 18, ix = null, iz = null, quadrantDir = null, avoidPoles = [] } = options;
  const tooClose = (x, z) => avoidPoles.some(([ax, az]) => Math.hypot(x - ax, z - az) < 2.0);
  const sameSide = (x, z) => {
    if (!quadrantDir || ix == null || iz == null) return true;
    return (x - ix) * quadrantDir[0] + (z - iz) * quadrantDir[1] > 0.5;
  };
  if (placement === "median") {
    let bestMed = null;
    for (const m of signalEnvPolys.medians) {
      if (m.bounds.maxX < seedX - 35 || m.bounds.minX > seedX + 35) continue;
      if (m.bounds.maxZ < seedZ - 35 || m.bounds.minZ > seedZ + 35) continue;
      const rows = m.rows ?? [];
      for (let ri = 0; ri < rows.length; ri++) {
        const row = rows[ri];
        let mx = (row[0][0] + row[1][0]) / 2;
        let mz = (row[0][2] + row[1][2]) / 2;
        if (ri === 0 || ri === rows.length - 1) {
          const adj = rows[ri === 0 ? Math.min(1, rows.length - 1) : Math.max(0, rows.length - 2)];
          const amx = (adj[0][0] + adj[1][0]) / 2;
          const amz = (adj[0][2] + adj[1][2]) / 2;
          const dl = Math.hypot(amx - mx, amz - mz) || 1;
          mx += ((amx - mx) / dl) * 0.6;
          mz += ((amz - mz) / dl) * 0.6;
        }
        const rx = +mx.toFixed(2), rz = +mz.toFixed(2);
        if (!contains(m.pts, rx, rz) || isInsideBuilding(rx, rz)) continue;
        const d = Math.hypot(rx - seedX, rz - seedZ);
        if (d <= 32 && (!bestMed || d < bestMed.d)) {
          bestMed = { d, pt: [rx, rz] };
        }
      }
    }
    if (bestMed) return bestMed.pt;
  }

  if (isValidPoleSpot(seedX, seedZ, centerS, placement) && sameSide(seedX, seedZ) && !tooClose(seedX, seedZ)) {
    return [+seedX.toFixed(2), +seedZ.toFixed(2)];
  }

  let best = null;
  const ringStep = 0.5;
  for (let r = ringStep; r <= maxRadius; r += ringStep) {
    for (let k = 0; k < 24; k++) {
      const ang = (k / 24) * Math.PI * 2;
      const cx = +(seedX + Math.cos(ang) * r).toFixed(2);
      const cz = +(seedZ + Math.sin(ang) * r).toFixed(2);
      if (!isValidPoleSpot(cx, cz, centerS, placement) || tooClose(cx, cz)) continue;
      const sidePenalty = sameSide(cx, cz) ? 0 : 12.0;
      const swBonus = isOnRenderedSidewalk(cx, cz) ? -0.4 : 0;
      const score = r + swBonus + sidePenalty;
      if (!best || score < best.score) {
        best = { score, pt: [cx, cz] };
      }
    }
    if (best && best.score < 8 && r >= 2.0) return best.pt;
  }
  if (best) return best.pt;

  // Fallback without sidewalk requirement if building or road geometry is unusually tight
  for (let r = ringStep; r <= 24; r += 0.75) {
    for (let k = 0; k < 24; k++) {
      const ang = (k / 24) * Math.PI * 2;
      const cx = +(seedX + Math.cos(ang) * r).toFixed(2);
      const cz = +(seedZ + Math.sin(ang) * r).toFixed(2);
      if (!onPlateauRoad(cx, cz) || isOnRenderedSidewalk(cx, cz) || isOnMedianPoly(cx, cz)) {
        if (!isInsideCarriageway(cx, cz, centerS)) {
          return [cx, cz];
        }
      }
    }
  }
  return null;
}

const COMPASS_BEARINGS = {
  N: 0, NNE: 22.5, NE: 45, ENE: 67.5,
  E: 90, ESE: 112.5, SE: 135, SSE: 157.5,
  S: 180, SSW: 202.5, SW: 225, WSW: 247.5,
  W: 270, WNW: 292.5, NW: 315, NNW: 337.5,
};
function parseCompassBearingDeg(dir) {
  if (Number.isFinite(Number(dir))) return Number(dir);
  const key = String(dir ?? "N").trim().toUpperCase();
  return COMPASS_BEARINGS[key] ?? 0;
}
function compassVector(dir) {
  const rad = parseCompassBearingDeg(dir) * Math.PI / 180;
  return [Math.sin(rad), -Math.cos(rad)];
}
const projectLatLonToWorld = (() => {
  const [oLat, oLon] = route.projOrigin ?? [34.9746902, 135.7422893];
  const mLat = 111320;
  const mLon = 111320 * Math.cos(oLat * Math.PI / 180);
  return (lat, lon) => [(lon - oLon) * mLon, -(lat - oLat) * mLat];
})();

function clearPolePosition(px, pz, outDx, outDz, centerS, options = {}) {
  const { maxRadius = 22 } = options;
  const len = Math.hypot(outDx, outDz) || 1;
  const ux = outDx / len, uz = outDz / len;
  for (let step = 0; step <= 14; step += 0.5) {
    const cx = px + ux * step;
    const cz = pz + uz * step;
    if (isValidPoleSpot(cx, cz, centerS, "corner")) {
      return [+cx.toFixed(2), +cz.toFixed(2)];
    }
  }
  return snapPoleToValidSpot(px, pz, centerS, { placement: "corner", maxRadius });
}

function opposingLaneOffsetAt(s, fallbackRight) {
  const rev = trafficPaths.find((item) => item.id === "main-reverse-lane-0");
  if (!rev?.points?.length) return Math.max(2.2, fallbackRight * 0.5);
  let i = 0;
  while (i < nodes.length - 2 && nodes[i + 1].s < s) i++;
  if (rev.active && !rev.active[i]) return Math.max(2.2, fallbackRight * 0.5);
  const n = nodes[i];
  const rx = -Math.cos(n.heading), rz = Math.sin(n.heading);
  const pt = rev.points[i];
  const lat = (pt[0] - n.x) * rx + (pt[1] - n.z) * rz;
  return lat > 1.0 ? lat : Math.max(2.2, fallbackRight * 0.5);
}

const MATCHED_SIGNAL_CATALOG = SIGNAL_LAYOUTS.map((layout) => {
  const [wx, wz] = projectLatLonToWorld(layout.anchor[0], layout.anchor[1]);
  return { ...layout, worldAnchor: [wx, wz] };
});

function compileSignalFromCatalog(sig, layout, s, centerFrame) {
  const [ax, az] = layout.worldAnchor;
  const ix = layout.useAnchorCenter || !centerFrame ? ax : (ax * 0.5 + centerFrame.x * 0.5);
  const iz = layout.useAnchorCenter || !centerFrame ? az : (az * 0.5 + centerFrame.z * 0.5);
  const isCrosswalk = layout.type === "crosswalk";
  const heads = [];
  const placedCoords = [];

  for (const poleDef of layout.poles ?? []) {
    const placement = poleDef.placement ?? "corner";
    const [ux, uz] = compassVector(poleDef.corner ?? "NW");
    const offE = Number(poleDef.offsetE ?? 0);
    const offS = Number(poleDef.offsetS ?? 0);
    let seedX, seedZ;

    if (Array.isArray(poleDef.latLon) && poleDef.latLon.length === 2) {
      [seedX, seedZ] = projectLatLonToWorld(poleDef.latLon[0], poleDef.latLon[1]);
    } else if (placement === "median") {
      seedX = ix + ux * 15.0 + offE;
      seedZ = iz + uz * 15.0 + offS;
    } else if (isCrosswalk) {
      // Mid-block crosswalk: march along corner ray to main curb outside carriageway
      const startR = 6.5;
      let curbX = ix + ux * startR, curbZ = iz + uz * startR;
      for (let d = 3.5; d <= 28; d += 0.5) {
        const tx = ix + ux * d + offE, tz = iz + uz * d + offS;
        if (isValidPoleSpot(tx, tz, s, placement)) { curbX = tx; curbZ = tz; break; }
      }
      seedX = curbX;
      seedZ = curbZ;
    } else {
      // Intersection corner/island: march radially from intersection center to first valid curb/island
      let curbX = ix + ux * 8.0, curbZ = iz + uz * 8.0;
      const minD = placement === "island" ? 4.0 : 5.5;
      for (let d = minD; d <= 34; d += 0.5) {
        const tx = ix + ux * d, tz = iz + uz * d;
        if (isValidPoleSpot(tx, tz, s, placement)) { curbX = tx; curbZ = tz; break; }
      }
      seedX = curbX + offE;
      seedZ = curbZ + offS;
    }

    const hasExplicitLatLon = Array.isArray(poleDef.latLon) && poleDef.latLon.length === 2;
    const snapped = snapPoleToValidSpot(seedX, seedZ, s, {
      placement,
      maxRadius: hasExplicitLatLon ? 10 : 16,
      ix,
      iz,
      quadrantDir: placement === "median" || hasExplicitLatLon ? null : [ux, uz],
      avoidPoles: placedCoords,
    });
    if (!snapped) continue;
    placedCoords.push(snapped);
    const [px, pz] = snapped;
    const poleY = +surfaceYAt(px, pz).toFixed(3);
    const poleId = `${layout.id}:${poleDef.id}`;

    let lastPrimaryIdx = -1;
    let lastPrimaryForDir = null;
    for (const hDef of poleDef.heads ?? []) {
      const [fx, fz] = compassVector(hDef.forDir);
      const face = +Math.atan2(fx, fz).toFixed(4);
      const armY = Number.isFinite(Number(hDef.armY)) ? Number(hDef.armY) : 5.1;

      if (hDef.backToBack && lastPrimaryIdx >= 0 && lastPrimaryForDir != null) {
        const prev = heads[lastPrimaryIdx];
        const prevVec = compassVector(lastPrimaryForDir);
        const midX = prev.head[0];
        const midZ = prev.head[1];
        // Offset both housings +/-0.22m along their face axis so back-to-back housings sit cleanly back-to-back without z-fighting
        prev.head = [+(midX - prevVec[0] * 0.22).toFixed(2), +(midZ - prevVec[1] * 0.22).toFixed(2)];
        const revHead = [+(midX + prevVec[0] * 0.22).toFixed(2), +(midZ + prevVec[1] * 0.22).toFixed(2)];
        heads.push({
          kind: hDef.kind ?? "main",
          face,
          pole: [px, pz],
          poleId,
          poleY,
          head: revHead,
          arm: 0,
          ...(prev.armY ? { armY: prev.armY } : {}),
          ...(hDef.hoods ? { hoods: 1 } : {}),
        });
        continue;
      }

      const [adx, adz] = compassVector(hDef.armDir ?? "E");
      const rawLen = Number.isFinite(Number(hDef.armLen)) ? Number(hDef.armLen) : 3.5;
      const armLen = clamp(rawLen, 0.6, 6.0);
      const hx = +(px + adx * armLen).toFixed(2);
      const hz = +(pz + adz * armLen).toFixed(2);
      const entryObj = {
        kind: hDef.kind ?? "main",
        face,
        pole: [px, pz],
        poleId,
        poleY,
        head: [hx, hz],
        arm: 1,
        ...(Math.abs(armY - 5.1) > 0.05 ? { armY: +armY.toFixed(2) } : {}),
        ...(hDef.hoods ? { hoods: 1 } : {}),
      };
      lastPrimaryIdx = heads.length;
      lastPrimaryForDir = hDef.forDir;
      heads.push(entryObj);
    }
  }

  return {
    s,
    name: sig.name && sig.name !== "traffic_signal" ? sig.name : layout.name,
    heads,
  };
}

function compileSignalHeads(sig) {
  let s = sig.s;
  const approxCenter = routeStateAt(s);
  // If an OSM traffic_signals node lies within 28 m along the compiled route,
  // refine s so the signal and stop line track the real intersection center.
  let bestOsmSig = null;
  for (const os of osmSource.trafficSignals ?? []) {
    const pt = os.point ?? [os.x, os.z];
    if (!Number.isFinite(pt?.[0]) || !Number.isFinite(pt?.[1])) continue;
    const d = Math.hypot(pt[0] - approxCenter.x, pt[1] - approxCenter.z);
    if (d <= 28 && (!bestOsmSig || d < bestOsmSig.d)) bestOsmSig = { pt, d };
  }
  if (bestOsmSig) {
    let bestIdx = approxCenter.index;
    let bestD2 = Infinity;
    for (let i = Math.max(0, approxCenter.index - 22); i <= Math.min(nodes.length - 1, approxCenter.index + 22); i++) {
      const d2 = (nodes[i].x - bestOsmSig.pt[0]) ** 2 + (nodes[i].z - bestOsmSig.pt[1]) ** 2;
      if (d2 < bestD2) { bestD2 = d2; bestIdx = i; }
    }
    if (bestD2 < 12 * 12) s = nodes[bestIdx].s;
  }

  const centerFrame = routeStateAt(s);
  const matchedCatalog = MATCHED_SIGNAL_CATALOG
    .map((item) => ({ item, d: Math.hypot(item.worldAnchor[0] - centerFrame.x, item.worldAnchor[1] - centerFrame.z) }))
    .filter((x) => x.d <= 35)
    .sort((a, b) => a.d - b.d)[0]?.item ?? null;
  if (matchedCatalog) {
    return compileSignalFromCatalog(sig, matchedCatalog, s, centerFrame);
  }

  const matchedTurn = compiledTurnIntersections
    .filter((item) => Math.abs(item.s - s) <= 22)
    .sort((a, b) => Math.abs(a.s - s) - Math.abs(b.s - s))[0] ?? null;
  const matchedInt = compiledIntersections
    .filter((item) => Math.abs(item.s - s) <= 18)
    .sort((a, b) => Math.abs(a.s - s) - Math.abs(b.s - s))[0] ?? null;
  const halfCross = Math.max(4.0, Math.min(18.0, Number(matchedInt?.width ?? matchedTurn?.crossWidth ?? 8) / 2));

  // Sample approach orientation strictly before any turn apex; place pole-first
  // on a non-carriageway curb/sidewalk and cap cantilever arm length at 6.0 m.
  const entryS = matchedTurn
    ? Math.min(s - 6.0, matchedTurn.sIn)
    : s - Math.min(15.0, halfCross + 1.5);
  const entry = routeStateAt(entryS);
  const farOffset = halfCross + 1.5;
  const exitS = matchedTurn
    ? Math.max(s + 6.0, matchedTurn.sOut)
    : s + Math.min(15.0, halfCross + 1.5);
  const exit = routeStateAt(exitS);
  const heads = [];
  const mainSeedX = centerFrame.x + entry.tx * farOffset - entry.rx * (centerFrame.left + 1.6);
  const mainSeedZ = centerFrame.z + entry.tz * farOffset - entry.rz * (centerFrame.left + 1.6);
  const mainPole = clearPolePosition(mainSeedX, mainSeedZ, -entry.rx, -entry.rz, s, { maxRadius: 14 });
  if (mainPole) {
    const targetHead = [centerFrame.x + entry.tx * farOffset, centerFrame.z + entry.tz * farOffset];
    const dx = targetHead[0] - mainPole[0], dz = targetHead[1] - mainPole[1];
    const dist = Math.hypot(dx, dz) || 1;
    const armLen = Math.min(6.0, Math.max(2.5, dist));
    heads.push({
      kind: "main",
      face: +entry.heading.toFixed(4),
      pole: mainPole,
      poleId: `auto-${Math.round(s)}:main-f`,
      poleY: +surfaceYAt(mainPole[0], mainPole[1]).toFixed(3),
      head: [+(mainPole[0] + (dx / dist) * armLen).toFixed(2), +(mainPole[1] + (dz / dist) * armLen).toFixed(2)],
      arm: 1,
      hoods: 1,
    });
  }

  // Opposing main head on two-way roads, also mounted pole-first on its far side
  if ((exit.section?.lanesB ?? 0) > 0) {
    const revLat = opposingLaneOffsetAt(exit.s, exit.right);
    const oppSeedX = centerFrame.x - exit.tx * farOffset + exit.rx * (exit.right + 1.6);
    const oppSeedZ = centerFrame.z - exit.tz * farOffset + exit.rz * (exit.right + 1.6);
    const oppPole = clearPolePosition(oppSeedX, oppSeedZ, exit.rx, exit.rz, s, { maxRadius: 14 });
    if (oppPole) {
      const targetOpp = [
        centerFrame.x - exit.tx * farOffset + exit.rx * revLat,
        centerFrame.z - exit.tz * farOffset + exit.rz * revLat,
      ];
      const dx = targetOpp[0] - oppPole[0], dz = targetOpp[1] - oppPole[1];
      const dist = Math.hypot(dx, dz) || 1;
      const armLen = Math.min(6.0, Math.max(2.5, dist));
      let oppFace = exit.heading + Math.PI;
      while (oppFace > Math.PI) oppFace -= 2 * Math.PI;
      heads.push({
        kind: "main",
        face: +oppFace.toFixed(4),
        pole: oppPole,
        poleId: `auto-${Math.round(s)}:main-r`,
        poleY: +surfaceYAt(oppPole[0], oppPole[1]).toFixed(3),
        head: [+(oppPole[0] + (dx / dist) * armLen).toFixed(2), +(oppPole[1] + (dz / dist) * armLen).toFixed(2)],
        arm: 1,
      });
    }
  }

  // Cross-road corner signal heads cleared outside the carriageway
  const crossHeading = Number.isFinite(Number(matchedInt?.heading))
    ? Number(matchedInt.heading)
    : entry.heading + Math.PI / 2;
  const arms = matchedInt?.arms?.length
    ? matchedInt.arms.filter((arm) => arm.exists).map((arm) => arm.side)
    : [1, -1];
  for (const side of arms) {
    const baseLat = side < 0 ? -(centerFrame.left + 1.8) : centerFrame.right + 1.8;
    const rawCornerX = centerFrame.x + centerFrame.rx * baseLat - side * entry.tx * (halfCross + 1.5);
    const rawCornerZ = centerFrame.z + centerFrame.rz * baseLat - side * entry.tz * (halfCross + 1.5);
    const outDx = rawCornerX - centerFrame.x;
    const outDz = rawCornerZ - centerFrame.z;
    const crossPole = clearPolePosition(rawCornerX, rawCornerZ, outDx, outDz, s, { maxRadius: 14 });
    if (!crossPole) continue;
    let crossFace = crossHeading + (side > 0 ? Math.PI : 0);
    while (crossFace > Math.PI) crossFace -= 2 * Math.PI;
    while (crossFace < -Math.PI) crossFace += 2 * Math.PI;
    const fx = Math.sin(crossFace), fz = Math.cos(crossFace);
    heads.push({
      kind: "cross",
      face: +crossFace.toFixed(4),
      pole: crossPole,
      poleId: `auto-${Math.round(s)}:cross-${side}`,
      poleY: +surfaceYAt(crossPole[0], crossPole[1]).toFixed(3),
      head: [+(crossPole[0] + fx * 0.8).toFixed(2), +(crossPole[1] + fz * 0.8).toFixed(2)],
      arm: 1,
    });
  }

  return {
    s,
    name: sig.name,
    heads,
  };
}

const compiledSignals = (worldFeatures.signals ?? [])
  .map(compiledRouteObject)
  .map(compileSignalHeads);

const internalSignalLinks = dividedSignalLinks(junctionRoads);
for (const edge of trafficGraph.edges) {
  if (internalSignalLinks.has(edge.id)) edge.insideSignalJunction = true;
}
roadOverlays.stopLines = buildRoadStopLines(junctionRoads, roadOverlays.crosswalks, LANE_WIDTH, internalSignalLinks);
roadOverlays.graphLaneDividers = [];
projectRouteStopLines(compiledSignals, new RoutePath(nodes.map(node => [node.x, node.z])),
  roadOverlays.stopLines, junctionRoads, nodes.map(node => node.y));
// A PLATEAU seam may cut across a compiled NPC lane even when the adjacent
// polygons describe one physical carriageway.  Emit the same narrow visible
// asphalt patch used for the bus footprint; never collapse two lane centres
// onto one polygon boundary just to satisfy the seam.
for (const trafficPath of trafficPaths.filter((item) => item.role === "main" && item.id !== "main-forward-lane-0")) {
  for (let start = 0; start < trafficPath.points.length;) {
    if (!trafficPath.active[start] || onPlateauRoad(...trafficPath.points[start])) { start++; continue; }
    let end = start;
    while (end + 1 < trafficPath.points.length
      && trafficPath.active[end + 1]
      && !onPlateauRoad(...trafficPath.points[end + 1])) end++;
    const from = Math.max(0, start - 1), to = Math.min(nodes.length - 1, end + 1);
    const rows = [];
    for (let index = from; index <= to; index++) {
      if (!trafficPath.active[index]) continue;
      const previous = trafficPath.points[Math.max(from, index - 1)];
      const next = trafficPath.points[Math.min(to, index + 1)];
      const dx = next[0] - previous[0], dz = next[1] - previous[1];
      const length = Math.hypot(dx, dz) || 1;
      const nx = -dz / length, nz = dx / length;
      const [x, z] = trafficPath.points[index], y = nodes[index].y;
      rows.push([
        [+(x - nx * 1.15).toFixed(3), y, +(z - nz * 1.15).toFixed(3)],
        [+(x + nx * 1.15).toFixed(3), y, +(z + nz * 1.15).toFixed(3)],
      ]);
    }
    if (rows.length >= 2) surfacePatches.push({
      from: nodes[from].s,
      to: nodes[to].s,
      rows,
      kind: "traffic-lane-seam",
      laneId: trafficPath.id,
    });
    start = end + 1;
  }
}

function compiledStructure(structure) {
  const result = {
    ...compiledRouteObject(resolvedStructure(structure)),
    ...(effectiveStructureApproaches.get(structure.name) ?? {}),
  };
  // Flat river decks use PLATEAU terrain only; structural clearance is not
  // carried into the runtime route metadata.
  if (structure.profile === "flat-deck") {
    delete result.height;
    const ids = [...new Set(
      nodes
        .filter((n) => n.surfaceId && n.s >= result.from && n.s <= result.to)
        .map((n) => String(n.surfaceId).replace(/#.*$/, "")),
    )];
    if (ids.length) result.sourceFeatureIds = ids;
  }
  return result;
}

function compileSpeedZones(rawZones, compiledStops, intersections, totalS) {
  const stopS = (name) => compiledStops.find((st) => st.name === name)?.s;
  const ixS = (name) => intersections.find((ix) => ix.name === name)?.s;
  const resolveBoundary = (stopName, ixName, fallback) => {
    if (ixName) return ixS(ixName) ?? fallback;
    if (stopName) return stopS(stopName) ?? fallback;
    return fallback;
  };
  return (rawZones ?? []).map((z) => {
    if (Number.isFinite(Number(z.from)) && Number.isFinite(Number(z.to))) {
      return compiledRouteObject(z);
    }
    return {
      from: +resolveBoundary(z.fromStop, z.fromIntersection, 0).toFixed(3),
      to: +resolveBoundary(z.toStop, z.toIntersection, totalS).toFixed(3),
      limit: z.limit,
    };
  });
}

const network = {
  version: DRIVING_NETWORK_VERSION,
  generatedAt: new Date().toISOString(),
  source: { route: "OSM semantics", roadSurface: "PLATEAU transportation", terrain: "PLATEAU DEM" },
  path: nodes.map((n) => [n.x, n.z]),
  surfacePath: roadCenter.map((point) => [+(point.x).toFixed(3), +(point.z).toFixed(3)]),
  routeReferencePath: center.map((point) => [+(point.x).toFixed(3), +(point.z).toFixed(3)]),
  // `surfacePath` and the lane path intentionally have different geometry.
  // Preserve the lane path's distance parameter so all visual road features
  // line up with the compiled sections and structure intervals.
  surfaceS: nodes.map((n) => n.s),
  nodes,
  driveBounds,
  sections: compiledSections(),
  speedZones: compileSpeedZones(route.speedZones, stops, compiledIntersections, nodes.at(-1)?.s ?? 0),
  signals: compiledSignals,
  intersections: compiledIntersections,
  turnIntersections: compiledTurnIntersections,
  stops,
  structures: (worldFeatures.elevations ?? []).map(compiledStructure),
  bridges: (worldFeatures.bridges ?? []).map(railEdgesForBridge),
  rivers: worldFeatures.rivers ?? [],
  waterPolygons: osmSource.waterPolygons ?? [],
  osmExpressways: osmSource.expressways ?? [],
  osmVegetation: osmSource.vegetation ?? null,
  railStructures: (worldFeatures.railStructures ?? []).map(compiledRouteObject),
  selectedSurfaceIds: [...new Set(nodes.map((n) => n.surfaceId))],
  // Every vehicle lane path is compiled with the map. Runtime self-driving,
  // same-direction traffic and lane markings consume these canonical paths;
  // the unified OSM graph supplies the off-route NPC branches.
  trafficPaths,
  trafficGraph,
  surfacePatches,
  overlays: {
    nijoRotary: {
      stationRoads: osmSource.stationRoads ?? [],
      centerline: nijoRotary?.centerline ?? [],
      laneCount: nijoRotary ? 2 : 0,
      oneWay: Boolean(nijoRotary),
      road: nijoRoadOverlay(roadOverlays.crosswalks),
      vegetation: nijoVegetation(),
    },
    roads: roadOverlays,
  },
};

// The bus path and both lateral corners must be covered by selected PLATEAU
// traffic surfaces.  This is intentionally a build failure, never a runtime fallback.
roadOverlays.junctionMarkings = setMarkedPriorityRoads(junctionRoads, osmSource);
roadOverlays.channelizingIslands = [
  ...buildLaneProfileZebraIslands(LANE_PROFILES, osmRoadsById, (x, z) => gridHeight(x, z)),
  ...compileJunctionIslands(JUNCTION_LAYOUTS, buildProjOrigin, (x, z) => gridHeight(x, z)),
];
const graphEdgeById = new Map((trafficGraph.edges ?? []).map((edge) => [edge.id, edge]));
roadOverlays.junctionGuideLines = compileJunctionGuideLines(
  JUNCTION_LAYOUTS,
  trafficGraph.connectors ?? [],
  graphEdgeById,
  buildProjOrigin,
  (x, z) => gridHeight(x, z),
);
roadOverlays.pavementArrows = compilePavementArrows(
  PATCHES_ROADS.PAVEMENT_ARROWS ?? [],
  osmRoadsById,
  trafficGraph.edges ?? [],
  (x, z) => gridHeight(x, z),
);
network.junctionMarkingVisits = routeMarkingVisits(roadOverlays.junctionMarkings, streets,
  new RoutePath(raw.map(sample => sample.point), 2, network.surfaceS),
  new RoutePath(network.surfacePath, 2, network.surfaceS));
bindApproachControls(junctionRoads, trafficGraph);
bindPaintedStopSigns(trafficGraph, roadOverlays.stopLines);
roadOverlays.laneMarkings = buildRoadLaneMarkings(trafficGraph, roadOverlays, {
  surfaceExtent: corridorSurfaceExtent,
  surfaceYAt: (x, z) => gridHeight(x, z),
  laneWidth: LANE_WIDTH,
});
writeJson(outputFile, network, { compact: true });
console.log(JSON.stringify({ status: "driving-network-ok", output: outputFile, nodes: nodes.length, stops: stops.length, surfaces: network.selectedSurfaceIds.length, surfacePatches: surfacePatches.length }, null, 2));
