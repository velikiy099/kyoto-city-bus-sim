#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import * as THREE from "three";
import { createRouteRuntime } from "../src/route/routeData.js";
import { buildRailways } from "../src/world/railways.js";
import {
  configureTerrainGrid,
  configureWorldHeightSamplers,
  terrainHeightAtWorld,
} from "../src/world/declarative/continuousTerrain.js";
import { loadPipelineContext, resolveRoot } from "./lib/pipeline-context.mjs";

const read = (file) => JSON.parse(fs.readFileSync(resolveRoot(file), "utf8"));
const { paths } = loadPipelineContext("kyoto-18");

const routeData = read(paths.generatedRoute);
const drivingNetwork = read(paths.drivingNetwork);
const terrainGrid = read(paths.terrainGrid);
const railwaysDefs = read("src/data/definitions/railways.json");
const buildings = read(paths.plateauBuildings);
const region = read("data/regions/kyoto/region.json");
const sevenjoRailCache = read("tools/cache/route18_railways_sevenjo_toji.json");

const runtime = createRouteRuntime(routeData, drivingNetwork);
const { path, surfacePath, railStructures, osmExpressways } = runtime.route;

configureTerrainGrid(terrainGrid);
configureWorldHeightSamplers(
  path,
  runtime.terrainElevationAt,
  runtime.elevationAt,
  runtime.roadAttachmentHalfWidthAt,
  surfacePath,
);

const scene = new THREE.Scene();
buildRailways(scene, surfacePath, railStructures, osmExpressways, {
  drivePath: path,
  world: runtime,
  defs: railwaysDefs,
});

function collectVertices(root, predicate = () => true) {
  root.updateWorldMatrix(true, true);
  const verts = [];
  const v = new THREE.Vector3();
  root.traverse((obj) => {
    if (!obj.isMesh || !predicate(obj)) return;
    const pos = obj.geometry?.attributes?.position;
    if (!pos) return;
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(obj.matrixWorld);
      verts.push([v.x, v.y, v.z]);
    }
  });
  return verts;
}

// ---------------------------------------------------------------------------
// 1. [RC-1] JR Tokaido/Sanin Yard under Omiya Overpass
// ---------------------------------------------------------------------------
const jrYard = scene.getObjectByName("surface-rail-yard:jr-tokaido-omiya-yard");
assert(jrYard, "JR surface rail yard group is missing");

const yardBedVerts = collectVertices(
  jrYard,
  (m) => m.name.endsWith(":ballast") || m.name.includes(":sleeper") || m.name.includes(":rail"),
);
assert(yardBedVerts.length > 500, "JR yard vertices unexpectedly sparse");
let minClearAboveTerrain = Infinity;
let minX = Infinity;
let maxX = -Infinity;
for (const [x, y, z] of yardBedVerts) {
  const gy = terrainHeightAtWorld(x, z);
  const diff = y - gy;
  if (diff < minClearAboveTerrain) minClearAboveTerrain = diff;
  if (x < minX) minX = x;
  if (x > maxX) maxX = x;
  if (x >= 625 && x <= 650) {
    assert(
      y <= runtime.elevationAt(3732.3) - 2.0,
      `JR yard mesh too close to Omiya overpass deck at x=${x.toFixed(1)}: y=${y.toFixed(2)}`,
    );
  }
}
assert(
  minClearAboveTerrain >= 0.05,
  `JR yard buried below terrain: min(y - terrainY) = ${minClearAboveTerrain.toFixed(3)}m`,
);
assert(maxX - minX >= 600, `JR yard east-west span too short: ${(maxX - minX).toFixed(1)}m`);

// Verify >= 10 track ribbons cross Omiya-dori (x=638)
let tracksCrossingOmiya = 0;
jrYard.traverse((obj) => {
  if (!obj.isMesh || !obj.name.endsWith(":sleeper")) return;
  const pos = obj.geometry.attributes.position;
  let tMinX = Infinity;
  let tMaxX = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    if (x < tMinX) tMinX = x;
    if (x > tMaxX) tMaxX = x;
  }
  if (tMinX <= 638 && tMaxX >= 638) tracksCrossingOmiya++;
});
assert(tracksCrossingOmiya >= 10, `Expected >=10 JR tracks crossing Omiya-dori, got ${tracksCrossingOmiya}`);

// Verify JR yard envelope does not overlap PLATEAU buildings
const yardDef = railwaysDefs.SURFACE_RAIL_YARDS.find((y) => y.id === "jr-tokaido-omiya-yard");
for (const [ex, zN, zS] of yardDef.envelope) {
  for (const f of buildings.features) {
    const fp = f.footprint ?? [];
    if (!fp.length) continue;
    const fxs = fp.map((p) => p[0]);
    const fzs = fp.map((p) => p[1]);
    if (Math.max(...fxs) < ex - 5 || Math.min(...fxs) > ex + 5) continue;
    if (Math.max(...fzs) < zN || Math.min(...fzs) > zS) continue;
    assert.fail(`JR yard envelope overlaps building ${f.id} near x=${ex}`);
  }
}

// ---------------------------------------------------------------------------
// 2. [RC-2A] Tokaido Shinkansen Curved Viaduct
// ---------------------------------------------------------------------------
const shinkansen = scene.getObjectByName("elevated-railway:tokaido-shinkansen-kyoto");
assert(shinkansen, "Tokaido Shinkansen viaduct group is missing");
const legacyShinkansen = scene.children.find(
  (c) => c.isGroup && c.children.some((m) => m.geometry?.parameters?.depth === 190),
);
assert(!legacyShinkansen, "Legacy straight 190m Shinkansen box should not be present");

const shinkDeck = shinkansen.getObjectByName("elevated-railway:tokaido-shinkansen-kyoto:deck");
assert(shinkDeck, "Shinkansen deck mesh missing");
const shinkVerts = collectVertices(shinkDeck);
const shinkXs = shinkVerts.map((v) => v[0]);
const shinkSpan = Math.max(...shinkXs) - Math.min(...shinkXs);
assert(shinkSpan >= 1000, `Shinkansen span too short: ${shinkSpan.toFixed(1)}m`);

// Compare against raw OSM Shinkansen midpoint along x=200..1200 (especially curve x=450..600)
const [lat0, lon0] = region.projOrigin;
const mPerLat = 111320;
const mPerLon = 111320 * Math.cos((lat0 * Math.PI) / 180);
const proj = (lat, lon) => [(lon - lon0) * mPerLon, -(lat - lat0) * mPerLat];
const wayMap = new Map(
  sevenjoRailCache.elements.filter((e) => e.type === "way").map((e) => [e.id, e.geometry.map((p) => proj(p.lat, p.lon))]),
);
const osmN = [...[...wayMap.get(41753741)].reverse(), ...[...wayMap.get(41753770)].reverse().slice(1), ...[...wayMap.get(41753768)].reverse().slice(1)];
const osmS = [...wayMap.get(357704820), ...wayMap.get(357704825).slice(1), ...wayMap.get(357704835).slice(1)];
const zAtX = (pts, x) => {
  for (let i = 1; i < pts.length; i++) {
    const [x1, z1] = pts[i - 1], [x2, z2] = pts[i];
    if ((x1 <= x && x2 >= x) || (x2 <= x && x1 >= x)) return z1 + (z2 - z1) * ((x - x1) / (x2 - x1 || 1));
  }
  return null;
};
const shinkPos = shinkDeck.geometry.attributes.position;
for (const testX of [250, 450, 520, 565, 638, 800, 1100]) {
  const osmMidZ = (zAtX(osmN, testX) + zAtX(osmS, testX)) / 2;
  // Find nearest vertex pair (row) in shinkDeck
  let bestZ = null;
  let bestDx = Infinity;
  for (let i = 0; i + 1 < shinkPos.count; i += 2) {
    const rx = (shinkPos.getX(i) + shinkPos.getX(i + 1)) / 2;
    const rz = (shinkPos.getZ(i) + shinkPos.getZ(i + 1)) / 2;
    const dx = Math.abs(rx - testX);
    if (dx < bestDx) {
      bestDx = dx;
      bestZ = rz;
    }
  }
  assert(
    Math.abs(bestZ - osmMidZ) <= 1.5,
    `Shinkansen curve deviates from OSM at x=${testX}: meshZ=${bestZ.toFixed(2)} vs osmZ=${osmMidZ.toFixed(2)}`,
  );
}
const shinkSoffit = shinkansen.getObjectByName("elevated-railway:tokaido-shinkansen-kyoto:soffit");
const soffitVerts = collectVertices(shinkSoffit).filter(([x]) => Math.abs(x - 638) < 12);
const minCrossingSoffit = Math.min(...soffitVerts.map((v) => v[1]));
const busRoofAtShink = runtime.elevationAt(3829.6) + 3.0;
assert(
  minCrossingSoffit >= busRoofAtShink + 0.7,
  `Shinkansen soffit too low over Omiya Overpass: ${minCrossingSoffit.toFixed(2)} vs busRoof ${busRoofAtShink.toFixed(2)}`,
);

// ---------------------------------------------------------------------------
// 3. [RC-2B] Meishin Expressway Continuous Viaduct/Embankment
// ---------------------------------------------------------------------------
const expChain0 = scene.getObjectByName("osm-expressway:chain:0");
const expChain1 = scene.getObjectByName("osm-expressway:chain:1");
assert(expChain0 && expChain1, "Expected 2 stitched Meishin expressway chains");
assert(!scene.getObjectByName("osm-expressway:chain:2"), "Unexpected 3rd fragmented Meishin chain");

const expVerts = [
  ...collectVertices(expChain0, (m) => m.name.endsWith(":top")),
  ...collectVertices(expChain1, (m) => m.name.endsWith(":top")),
];
const expMinX = Math.min(...expVerts.map((v) => v[0]));
const expMaxX = Math.max(...expVerts.map((v) => v[0]));
assert(expMaxX > 400 && expMinX < -1700, `Meishin span incomplete: x=[${expMinX.toFixed(0)}..${expMaxX.toFixed(0)}]`);

for (const [x, y, z] of expVerts) {
  const gy = terrainHeightAtWorld(x, z);
  assert(y - gy >= 5.5, `Meishin deck dropped to ground at (${x.toFixed(1)}, ${z.toFixed(1)}): y-gy=${(y - gy).toFixed(2)}`);
}

// Check continuous deck above T32 East (x=200), T38-39 West (x=-1280, -1380, -1480), and residential culverts (-1333, -1423)
for (const probeX of [200, -1280, -1333, -1380, -1423, -1480]) {
  const hits = expVerts.filter(([x]) => Math.abs(x - probeX) <= 8);
  assert(hits.length >= 4, `Meishin elevated deck missing around x=${probeX}`);
}

// Verify NO piers inside the two residential culverts at x=-1333 and x=-1423
// and verify embankment slopes remain solid obstacles (not marked driveSurface).
let embankmentSlopeCount = 0;
for (const chain of [expChain0, expChain1]) {
  chain.traverse((obj) => {
    if (!obj.isMesh) return;
    if (obj.name.includes(":embankment-slope:")) {
      embankmentSlopeCount++;
      assert.equal(obj.userData.driveSurface, false, `Embankment slope ${obj.name} must remain collision-enabled`);
    }
    if (!obj.name.startsWith("osm-expressway-pier:")) return;
    const px = obj.position.x;
    assert(!(px >= -1340 && px <= -1326), `Pier blocking residential culvert x=-1333 at x=${px.toFixed(1)}`);
    assert(!(px >= -1432 && px <= -1415), `Pier blocking residential culvert x=-1423 at x=${px.toFixed(1)}`);
  });
}
assert(embankmentSlopeCount > 0, "Expected Meishin embankment slopes to be present");

// Verify EB and WB inner median walls do not cross/overlap each other
const wallTopEdgeAtX = (mesh, targetX) => {
  const pos = mesh.geometry.attributes.position;
  for (let i = 0; i + 2 < pos.count; i += 2) {
    const x1 = pos.getX(i), z1 = pos.getZ(i);
    const x2 = pos.getX(i + 2), z2 = pos.getZ(i + 2);
    if ((x1 <= targetX && x2 >= targetX) || (x2 <= targetX && x1 >= targetX)) {
      if (Math.abs(x2 - x1) < 1e-6) continue;
      return z1 + (z2 - z1) * ((targetX - x1) / (x2 - x1));
    }
  }
  return null;
};
const wall0 = expChain0.getObjectByName("osm-expressway:chain:0:wall:inner");
const wall1 = expChain1.getObjectByName("osm-expressway:chain:1:wall:inner");
const initSign = Math.sign(wallTopEdgeAtX(wall0, 0) - wallTopEdgeAtX(wall1, 0));
assert(initSign !== 0, "Median walls coincide at x=0");
for (let x = -1650; x <= 400; x += 50) {
  const z0 = wallTopEdgeAtX(wall0, x);
  const z1 = wallTopEdgeAtX(wall1, x);
  assert(z0 != null && z1 != null, `Missing median wall sample at x=${x}`);
  assert(Math.sign(z0 - z1) === initSign && Math.abs(z0 - z1) >= 0.8, `Meishin median walls overlap/cross at x=${x}: z0=${z0.toFixed(2)}, z1=${z1.toFixed(2)}`);
}

// Verify Street-View soffit clearance at both Route 18 crossings (s≈8238, s≈10455)
// and verify abutment walls stay strictly underneath the Meishin viaduct footprint.
const outerTop0 = expChain0.getObjectByName("osm-expressway:chain:0:top");
const outerTop1 = expChain1.getObjectByName("osm-expressway:chain:1:top");
const zSpanAtX = (targetX) => {
  const zs = [];
  for (const mesh of [outerTop0, outerTop1]) {
    const pos = mesh.geometry.attributes.position;
    for (const offset of [0, 1]) {
      for (let i = offset; i + 2 < pos.count; i += 2) {
        const x1 = pos.getX(i), z1 = pos.getZ(i);
        const x2 = pos.getX(i + 2), z2 = pos.getZ(i + 2);
        if ((x1 <= targetX && x2 >= targetX) || (x2 <= targetX && x1 >= targetX)) {
          if (Math.abs(x2 - x1) < 1e-6) continue;
          zs.push(z1 + (z2 - z1) * ((targetX - x1) / (x2 - x1)));
        }
      }
    }
  }
  return zs.length ? [Math.min(...zs), Math.max(...zs)] : null;
};
const crossingGroup = scene.getObjectByName("osm-expressway:crossings");
assert(crossingGroup, "osm-expressway:crossings group missing");
let abutmentCount = 0;
crossingGroup.traverse((obj) => {
  if (!obj.isMesh || !obj.name.startsWith("osm-expressway:abutment:")) return;
  abutmentCount++;
  for (const [vx, , vz] of collectVertices(obj)) {
    const span = zSpanAtX(vx);
    assert(span, `Could not sample Meishin deck Z-span at x=${vx.toFixed(1)} for ${obj.name}`);
    assert(
      vz >= span[0] - 0.3 && vz <= span[1] + 0.3,
      `Abutment ${obj.name} protrudes outside Meishin viaduct at x=${vx.toFixed(1)}: z=${vz.toFixed(2)} vs deck [${span[0].toFixed(2)}..${span[1].toFixed(2)}]`,
    );
  }
});
assert(abutmentCount >= 3, `Expected >=3 crossing abutment walls, got ${abutmentCount}`);

for (const sCross of [8238.4, 10455.6]) {
  const [cx, cz] = surfacePath.getPoint(sCross);
  const soffit0 = collectVertices(expChain0.getObjectByName("osm-expressway:chain:0:soffit")).filter(([x, , z]) => Math.hypot(x - cx, z - cz) < 25);
  const soffit1 = collectVertices(expChain1.getObjectByName("osm-expressway:chain:1:soffit")).filter(([x, , z]) => Math.hypot(x - cx, z - cz) < 25);
  const allSoffits = [...soffit0, ...soffit1];
  assert(allSoffits.length > 0, `Missing Meishin soffit at Route 18 crossing s=${sCross}`);
  const minClear = Math.min(...allSoffits.map(([x, y, z]) => y - terrainHeightAtWorld(x, z)));
  assert(minClear >= 4.4 && minClear <= 5.5, `Unexpected Meishin soffit clearance at s=${sCross}: ${minClear.toFixed(2)}m`);
}

// ---------------------------------------------------------------------------
// 4. [RC-2C] JR Sanin Line South Extension
// ---------------------------------------------------------------------------
const saninSouth = scene.getObjectByName("elevated-railway:jr-sanin-nijo-south");
assert(saninSouth, "JR Sanin south viaduct group missing");
const saninVerts = collectVertices(saninSouth.getObjectByName("elevated-railway:jr-sanin-nijo-south:deck"));
const saninMaxZ = Math.max(...saninVerts.map((v) => v[2]));
assert(saninMaxZ >= -3150, `JR Sanin south viaduct ends too early: maxZ=${saninMaxZ.toFixed(1)} (expected >= -3150)`);

console.log(
  JSON.stringify(
    {
      status: "railways-and-expressways-ok",
      jrYardSpanM: +(maxX - minX).toFixed(1),
      jrYardTracksAtOmiya: tracksCrossingOmiya,
      jrYardMinClearAboveTerrainM: +minClearAboveTerrain.toFixed(3),
      shinkansenSpanM: +shinkSpan.toFixed(1),
      meishinSpanX: [+expMinX.toFixed(1), +expMaxX.toFixed(1)],
      jrSaninSouthMaxZ: +saninMaxZ.toFixed(1),
    },
    null,
    2,
  ),
);
