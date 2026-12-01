import { WORLD_CONFIG } from "./config.js";
import { PlateauWorldRenderer, loadWorldManifest } from "./PlateauWorldRenderer.js";
import { snapHierarchyToTerrain } from "./continuousTerrain.js";
import { createAsphaltSurfaceIndex } from "./asphaltSurfaceIndex.js";
import { collectLandmarkAsphaltPolygons } from "../landmarks.js";

const asArray = (value) => Array.isArray(value) ? value : [];

function busStopShelterExclusions(stops) {
  const result = [];
  const filter = { r: 8, buildingClass: "3003", maxHeight: 5, maxStoreys: 0 };
  for (const stop of asArray(stops)) {
    if (!stop?.shelter) continue;
    if (Number.isFinite(stop.anchor?.x) && Number.isFinite(stop.anchor?.z)) {
      result.push({ x: stop.anchor.x, z: stop.anchor.z, ...filter });
    }
    if (
      Array.isArray(stop.platform) &&
      stop.platform.length >= 2 &&
      Number.isFinite(stop.platform[0]) &&
      Number.isFinite(stop.platform[1])
    ) {
      result.push({ x: stop.platform[0], z: stop.platform[1], ...filter });
    }
  }
  return result;
}

function captureAndSnap(scene, build, heightAtWorld, collisions) {
  const before = new Set(scene.children);
  const result = build();
  for (const child of scene.children) {
    if (before.has(child)) continue;
    snapHierarchyToTerrain(child, heightAtWorld);
    collisions?.addStaticObject(child);
  }
  return result;
}

/**
 * Build the PLATEAU-authoritative scenery.
 *
 * OSM-derived data is consumed as route/network structure metadata and clipped
 * road-marking/sidewalk overlays. Generic OSM building/ground
 * rendering is never added here. PLATEAU remains the terrain and road-surface source.
 * Where a route is structurally elevated, the matching carriageway portion of the
 * original PLATEAU transportation mesh is moved to the same height used by vehicles
 * and road furniture; no duplicate road plate is added.
 */
export async function buildWorldScenery(scene, path, world, builders) {
  const surfacePath = world.surfacePath ?? path;
  const { collisions } = builders;
  // Railway/viaduct builders already distinguish ground height from deck height.
  const railways = builders.buildRailways(scene, surfacePath, world.railStructures, world.osmExpressways ?? [], {
    world,
    drivePath: path,
    collisions,
    defs: world.definitions?.railways,
  });

  const landmarkExclusions = asArray(
    captureAndSnap(
      scene,
      () => builders.buildLandmarks(scene, surfacePath, { world, collisions, defs: world.definitions?.landmarks }),
      builders.terrainHeightAtWorld,
      collisions,
    ),
  );
  let resolveRoadSurfaces;
  const roadSurfacesPromise = new Promise((resolve) => {
    resolveRoadSurfaces = resolve;
  });
  const natureExclusions = asArray(
    builders.buildNature(scene, surfacePath, {
      world,
      drivePath: path,
      collisions,
      defs: world.definitions?.nature,
      roadSurfacesPromise,
    }),
  );
  const exclusions = [
    ...landmarkExclusions,
    ...natureExclusions,
    ...asArray(builders.turnExclusions()),
    ...busStopShelterExclusions(builders.stops ?? world.drivingNetwork?.stops),
  ];

  const manifest = await loadWorldManifest(world.worldManifestUrl ?? WORLD_CONFIG.manifestUrl);
  const renderer = new PlateauWorldRenderer(scene, {
    exclusions,
    collisions,
    enabled: WORLD_CONFIG.render,
    routePath: world.surfacePath ?? path,
    routeData: world,
    terrainHeightAtWorld: builders.terrainHeightAtWorld,
    roadHeightAtWorld: builders.roadHeightAtWorld,
    routeHeightAtS: builders.elevationAt,
  });
  const plateau = await renderer.load(manifest);
  resolveRoadSurfaces({
    roadFeatures: plateau.roadFeatures ?? [],
    sidewalkFeatures: plateau.sidewalkFeatures ?? [],
  });
  const asphaltIndex = createAsphaltSurfaceIndex({
    roadFeatures: plateau.roadFeatures ?? [],
    drivingNetwork: world.drivingNetwork,
    extraPolygons: collectLandmarkAsphaltPolygons(surfacePath, world.definitions?.landmarks),
  });
  if (plateau.hasConnectedTerrain && builders.baseTerrain) builders.baseTerrain.visible = false;
  if (!plateau.hasPlateauBuildings) {
    throw new Error("PLATEAU building layer is empty; OSM building fallback is intentionally disabled.");
  }
  console.info("PLATEAU-authoritative world loaded", { counts: plateau.counts, asphaltPolygons: asphaltIndex.polygonCount });
  return { mode: "plateau", exclusions, plateau, manifest, railways, asphaltIndex };
}
