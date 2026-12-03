#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import * as THREE from "three";
import { createRouteRuntime } from "../src/route/routeData.js";
import { latLonToXZ } from "../src/util/geoProjection.js";
import { buildLandmarks } from "../src/world/landmarks.js";
import { buildNature } from "../src/world/nature.js";
import { isBuildingExcluded, prepareExclusions } from "../src/world/declarative/PlateauWorldRenderer.js";
import { configureTerrainGrid, configureWorldHeightSamplers, snapHierarchyToTerrain, terrainHeightAtWorld } from "../src/world/declarative/continuousTerrain.js";
import { loadPipelineContext, resolveRoot, routeIdFromArgv } from "./lib/pipeline-context.mjs";

// ---- 1. Unit tests for prepareExclusions / isBuildingExcluded ----
{
  const circle = prepareExclusions([{ x: 10, z: 20, r: 5 }]);
  assert.equal(isBuildingExcluded({ center: [13, 23] }, circle), true);
  assert.equal(isBuildingExcluded({ center: [14, 24] }, circle), false);

  // Axis-aligned and rotated OBB
  const obbAligned = prepareExclusions([{ type: "obb", x: 100, z: 200, halfW: 10, halfD: 4 }]);
  assert.equal(isBuildingExcluded({ center: [109, 203] }, obbAligned), true);
  assert.equal(isBuildingExcluded({ center: [103, 206] }, obbAligned), false);

  // Rotated by 90 deg (ry = PI/2): local +x maps to world -z, local +z maps to world +x
  const obbRot = prepareExclusions([{ type: "obb", x: 0, z: 0, halfW: 10, halfD: 2, rotationY: Math.PI / 2 }]);
  assert.equal(isBuildingExcluded({ center: [1.5, -8] }, obbRot), true);
  assert.equal(isBuildingExcluded({ center: [8, 0] }, obbRot), false);

  // Concave L-shaped polygon + margin
  const lPoly = [[0, 0], [20, 0], [20, 10], [10, 10], [10, 20], [0, 20]];
  const polyNoMargin = prepareExclusions([{ type: "polygon", polygon: lPoly, margin: 0 }]);
  assert.equal(isBuildingExcluded({ center: [5, 15] }, polyNoMargin), true);
  assert.equal(isBuildingExcluded({ center: [15, 15] }, polyNoMargin), false);

  const polyWithMargin = prepareExclusions([{ type: "polygon", polygon: lPoly, margin: 3 }]);
  assert.equal(isBuildingExcluded({ center: [11.5, 15] }, polyWithMargin), true);
  assert.equal(isBuildingExcluded({ center: [15, 15] }, polyWithMargin), false);

  // Polyline band
  const line = prepareExclusions([{ type: "polyline", points: [[0, 0], [50, 0], [50, 50]], halfWidth: 6 }]);
  assert.equal(isBuildingExcluded({ center: [25, 4] }, line), true);
  assert.equal(isBuildingExcluded({ center: [25, 8] }, line), false);
  assert.equal(isBuildingExcluded({ center: [54, 25] }, line), true);

  // Attribute filters apply uniformly to all shapes
  const filtered = prepareExclusions([{
    type: "obb", x: 0, z: 0, halfW: 10, halfD: 10,
    buildingClass: "3003", maxHeight: 5, maxStoreys: 1,
  }]);
  assert.equal(isBuildingExcluded({ center: [0, 0], height: 4, attributes: { class: "3003", storeysAboveGround: 1 } }, filtered), true);
  assert.equal(isBuildingExcluded({ center: [0, 0], height: 6, attributes: { class: "3003", storeysAboveGround: 1 } }, filtered), false);
  assert.equal(isBuildingExcluded({ center: [0, 0], height: 4, attributes: { class: "3001", storeysAboveGround: 1 } }, filtered), false);
  assert.equal(isBuildingExcluded({ center: [0, 0], height: 4, attributes: { class: "3003", storeysAboveGround: 2 } }, filtered), false);
}

// ---- 2. Kyoto-18 real world data verification ----
globalThis.document ??= {
  createElement: () => ({ width: 512, height: 128, getContext: () => ({ fillRect() {}, fillText() {} }) }),
};
process.on("unhandledRejection", () => {});

const read = (file) => JSON.parse(fs.readFileSync(resolveRoot(file), "utf8"));
const ctx = loadPipelineContext(routeIdFromArgv());
const routeRaw = read(ctx.paths.generatedRoute);
const dn = read(ctx.paths.drivingNetwork);
const terrain = read(ctx.paths.terrainGrid);
const buildings = read(ctx.paths.plateauBuildings).features;
const natureDefs = read("src/data/definitions/nature.json");
const landmarkDefs = read("src/data/definitions/landmarks.json");
const semantics = read("src/data/definitions/route-semantics.json");

const runtime = createRouteRuntime(routeRaw, dn, semantics);
const path = runtime.route.path;
const surfacePath = runtime.route.surfacePath;
configureTerrainGrid(terrain.grid ?? terrain);
configureWorldHeightSamplers(
  path,
  runtime.terrainElevationAt,
  runtime.elevationAt,
  runtime.roadAttachmentHalfWidthAt,
  surfacePath,
);

const landmarkScene = new THREE.Scene();
const landmarkExcl = prepareExclusions(
  buildLandmarks(landmarkScene, surfacePath, { world: runtime.route, defs: landmarkDefs }),
);
for (const child of landmarkScene.children) {
  snapHierarchyToTerrain(child, terrainHeightAtWorld);
}

const natureScene = new THREE.Scene();
const natureExcl = prepareExclusions(
  buildNature(natureScene, surfacePath, {
    world: { ...runtime.route, ...runtime },
    drivePath: path,
    defs: natureDefs,
    roadSurfacesPromise: new Promise(() => {}),
  }),
);

if (ctx.routeId === "kyoto-18") {
  // Parks & rivers: no circular exclusions produced by buildNature
  assert.equal(
    natureExcl.some((e) => !e.type || e.type === "circle"),
    false,
    "buildNature must not emit circular building exclusions",
  );

  // Toba-Rikyu Park: only the 3 buildings inside OSM way 341709499 are excluded
  const parkExcl = natureExcl.filter((e) => e.type === "polygon" && e.polygon?.length === 8);
  assert.equal(parkExcl.length, 1, "Expected Toba-Rikyu polygon exclusion");
  const excludedByPark = buildings.filter((b) => isBuildingExcluded(b, parkExcl));
  assert.deepEqual(
    excludedByPark.map((b) => b.id).sort(),
    [
      "bldg_350a109e-0269-4f12-84fd-1205b77fca0f",
      "bldg_72e283d0-0e28-4aa6-bf5a-dbc0ae5c01a3",
      "bldg_7b8946dd-4cdd-4723-adde-9014e9403322",
    ],
    "Toba-Rikyu Park must exclude only the 3 interior structures",
  );

  // Shimotoba east dense housing (34.9495, 135.7449) must remain intact
  const [eastX, eastZ] = latLonToXZ(34.9495, 135.7449);
  const eastHousing = buildings.filter((b) => Math.hypot(b.center[0] - eastX, b.center[1] - eastZ) < 60);
  assert.ok(eastHousing.length >= 25, `Expected >=25 east housing buildings, got ${eastHousing.length}`);
  assert.equal(
    eastHousing.filter((b) => isBuildingExcluded(b, natureExcl)).length,
    0,
    "Shimotoba east housing must not be excluded by park/river masks",
  );

  // Toji: 5 custom GLB buildings + 1 east-north wall replacement are excluded; Kodo/Jikido/Miedo/Kanjoin remain
  const tojiPos = landmarkDefs.TOJI_POS;
  const eastNorthWall = landmarkDefs.TOJI_REFS?.buildingExclusions?.eastNorthWall;
  const tojiAnchors = [
    ...Object.values(tojiPos),
    ...(eastNorthWall ? [eastNorthWall] : []),
  ];
  const tojiExclEntries = landmarkExcl.filter((e) =>
    tojiAnchors.some((p) => p.x === e.x && p.z === e.z),
  );
  assert.equal(tojiExclEntries.length, 6, "Expected 6 individual Toji exclusions (5 GLBs + east-north wall)");
  const excludedAtToji = buildings.filter((b) => isBuildingExcluded(b, tojiExclEntries));
  assert.deepEqual(
    excludedAtToji.map((b) => b.id).sort(),
    [
      "bldg_05e0f78c-9115-4472-babb-0ba715460f02", // Pagoda
      "bldg_08b8c6bd-f177-4f52-ac22-2e68b47d7493", // East north wall replacement
      "bldg_324e7112-55ff-49aa-90f8-e6a40c039892", // Kondo
      "bldg_53e44ed1-a558-4121-b476-9543f518d355", // Todaimon
      "bldg_b170a8f2-e19d-4806-87a7-d50193e8862c", // Keigamon
      "bldg_d6db3424-78ab-4a6a-994f-1c383846d977", // Nandaimon
    ],
    "Toji must exclude only the 5 GLB buildings and the east-north wall building",
  );
  for (const preservedId of [
    "bldg_f1daae71-2f47-426c-84e1-5105ac280c70", // Kodo
    "bldg_b6610d1b-6205-428b-b29e-0554d14ea80e", // Jikido
    "bldg_61dbfe64-0f0f-4fc0-8aed-f9ef3c4acf46", // Miedo
    "bldg_95eb6760-fa84-4484-b19e-568b23694fc6", // Kanjoin
  ]) {
    const b = buildings.find((item) => item.id === preservedId);
    assert.ok(b, `Missing expected Toji building ${preservedId}`);
    assert.equal(isBuildingExcluded(b, tojiExclEntries), false, `Toji building ${preservedId} must remain`);
  }

  // Toji gravel ground conforms to terrainHeightAtWorld + 0.04 across all vertices after snapHierarchyToTerrain
  const gravel = landmarkScene.getObjectByName("toji-gravel-ground");
  assert.ok(gravel?.isMesh, "Missing toji-gravel-ground mesh");
  gravel.updateWorldMatrix(true, true);
  const posAttr = gravel.geometry.attributes.position;
  const normAttr = gravel.geometry.attributes.normal;
  const v = new THREE.Vector3();
  let maxErr = 0;
  let minNormalY = Infinity;
  let minZ = Infinity;
  for (let i = 0; i < posAttr.count; i++) {
    v.fromBufferAttribute(posAttr, i).applyMatrix4(gravel.matrixWorld);
    const expectedY = terrainHeightAtWorld(v.x, v.z) + 0.04;
    maxErr = Math.max(maxErr, Math.abs(v.y - expectedY));
    minNormalY = Math.min(minNormalY, normAttr.getY(i));
    minZ = Math.min(minZ, v.z);
  }
  assert.ok(maxErr < 0.001, `Toji gravel terrain mismatch ${maxErr}m`);
  assert.ok(minNormalY > 0.9, `Toji gravel normal must point upward, min ny=${minNormalY}`);
  const expectedGravelNorthZ = landmarkDefs.TOJI_REFS.bounds.gravelNorthZ;
  assert.ok(Math.abs(minZ - expectedGravelNorthZ) < 1e-3, `Toji gravel north Z=${minZ} !== ${expectedGravelNorthZ}`);

  console.log(JSON.stringify({
    status: "building-exclusions-ok",
    parkExcluded: excludedByPark.length,
    shimotobaEastPreserved: eastHousing.length,
    tojiExcluded: excludedAtToji.length,
    gravelVertices: posAttr.count,
    gravelMinZ: Number(minZ.toFixed(3)),
    gravelMaxTerrainErrorM: Number(maxErr.toFixed(6)),
    gravelMinNormalY: Number(minNormalY.toFixed(4)),
  }, null, 2));
} else {
  console.log(JSON.stringify({ status: "building-exclusions-ok", unitTestsOnly: true }, null, 2));
}
