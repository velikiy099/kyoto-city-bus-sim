#!/usr/bin/env node
import fs from "node:fs";
import { readJson } from "./lib.mjs";
import { loadPipelineContext, resolveRoot, routeIdFromArgv } from "../lib/pipeline-context.mjs";

const ctx = loadPipelineContext(routeIdFromArgv());
const cfg = ctx.worldConfig;
const files = {
  manifest: cfg.output.worldManifest,
  buildings: cfg.output.plateauBuildings,
  transportation: cfg.output.plateauTransportation,
  terrain: cfg.output.plateauTerrain,
  bridges: cfg.output.plateauBridges,
  furniture: cfg.output.plateauFurniture,
  water: cfg.output.plateauWater,
  vegetation: cfg.output.plateauVegetation,
  osmOverlays: cfg.output.osmOverlays,
  routeElevation: cfg.output.routeElevation,
  drivingNetwork: cfg.output.drivingNetwork,
  runtimeTerrain: cfg.output.terrainGrid,
};
for (const [name, relative] of Object.entries(files)) {
  const file = resolveRoot(relative);
  if (!fs.existsSync(file)) throw new Error(`${name} output is missing: ${file}`);
}
const data = Object.fromEntries(Object.entries(files).map(([name, relative]) => [name, readJson(resolveRoot(relative))]));
if (data.manifest.version !== 3 || !Array.isArray(data.manifest.layers)) throw new Error("Invalid world manifest");
if (!Array.isArray(data.buildings.features)) throw new Error("Invalid building layer");
if (!Array.isArray(data.transportation.features)) throw new Error("Invalid transportation layer");
if (!data.terrain.grid) throw new Error("Invalid connected terrain layer");
{
  const grid = data.terrain.grid;
  if (!(grid.width >= 2 && grid.height >= 2) || !Array.isArray(grid.heights) || grid.heights.length !== grid.width * grid.height) {
    throw new Error("Invalid connected terrain grid");
  }
}
if (!Array.isArray(data.routeElevation.samples)) throw new Error("Invalid route elevation profile");
if (JSON.stringify(data.terrain.grid) !== JSON.stringify(data.runtimeTerrain)) {
  throw new Error("Runtime terrain grid is not synchronized with generated PLATEAU terrain");
}
if (!Array.isArray(data.drivingNetwork.nodes) || data.drivingNetwork.nodes.length < 2) throw new Error("Invalid compiled driving network");
if (Number(data.drivingNetwork.version ?? 0) < 3) throw new Error("Outdated compiled driving network version");
if (!Array.isArray(data.drivingNetwork.stops) || !Array.isArray(data.drivingNetwork.surfacePatches) || !Array.isArray(data.drivingNetwork.trafficPaths)) throw new Error("Compiled driving network is incomplete");
if (!Array.isArray(data.drivingNetwork.rivers) || !Array.isArray(data.drivingNetwork.waterPolygons) || !Array.isArray(data.drivingNetwork.osmExpressways) || !data.drivingNetwork.osmVegetation) {
  throw new Error("Compiled driving network is missing world environment layers");
}
if (!Array.isArray(data.drivingNetwork.trafficGraph?.edges) || !Array.isArray(data.drivingNetwork.trafficGraph?.connectors)) throw new Error("Unified traffic graph is missing");
if (!Array.isArray(data.osmOverlays.features)) throw new Error("Invalid OSM road overlay layer");
if (Number(data.osmOverlays.stats?.overlayOutsideRoadArea ?? 0) > 0.01) {
  throw new Error(`OSM road overlays extend outside PLATEAU roads: ${data.osmOverlays.stats.overlayOutsideRoadArea}m²`);
}
for (const overlay of data.osmOverlays.features) {
  if (!overlay.id || overlay.kind !== "sidewalk") throw new Error(`Invalid OSM overlay: ${overlay.id}`);
  if (!Array.isArray(overlay.polygon) || overlay.polygon.length < 3) throw new Error(`Invalid OSM overlay polygon: ${overlay.id}`);
}

const ids = new Set();
for (const building of data.buildings.features) {
  if (!building.id || ids.has(building.id)) throw new Error(`Missing or duplicate building id: ${building.id}`);
  ids.add(building.id);
  if (!Array.isArray(building.footprint) || building.footprint.length < 3) throw new Error(`Invalid footprint: ${building.id}`);
  if (!(Number(building.height) >= 2.8)) throw new Error(`Invalid building height: ${building.id}`);
}
for (const surface of [...data.transportation.features, ...data.bridges.features, ...data.water.features, ...data.vegetation.features].slice(0, 5000)) {
  if (!Array.isArray(surface.polygon) || surface.polygon.length < 3) throw new Error(`Invalid surface polygon: ${surface.id}`);
}
console.log(JSON.stringify({
  status: data.manifest.status,
  plateauYear: data.manifest.sources?.plateau?.year,
  osmRelationId: data.manifest.sources?.osm?.relationId,
  counts: {
    buildings: data.buildings.features.length,
    transportation: data.transportation.features.length,
    terrainGridVertices: data.terrain.grid?.heights?.length ?? 0,
    terrainGridTriangles: data.terrain.grid ? (data.terrain.grid.width - 1) * (data.terrain.grid.height - 1) * 2 : 0,
    bridges: data.bridges.features.length,
    furniture: data.furniture.features.length,
    water: data.water.features.length,
    vegetation: data.vegetation.features.length,
    osmOverlays: data.osmOverlays.features.length,
    routeElevationSamples: data.routeElevation.samples.length,
    drivingNetworkNodes: data.drivingNetwork.nodes.length,
  },
}, null, 2));
