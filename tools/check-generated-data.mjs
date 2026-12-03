import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { ROUTES } from "../src/route/routeRegistry.js";
import { loadPipelineContext, resolveRoot, routeIdFromArgv } from "./lib/pipeline-context.mjs";
import { DRIVING_NETWORK_VERSION, OSM_ROAD_SOURCE_VERSION, TRAFFIC_GRAPH_VERSION } from "./lib/road-data-versions.mjs";

function checkRoute(routeId) {
  const { paths } = loadPipelineContext(routeId);
  const required = [
    paths.generatedRoute, paths.drivingNetwork, paths.terrainGrid, paths.routeElevation,
    paths.osmVisualSource, paths.worldManifest, paths.plateauBuildings, paths.plateauTransportation,
    paths.plateauTerrain, paths.plateauBridges, paths.plateauWater, paths.plateauVegetation,
    paths.plateauFurniture, paths.osmOverlays,
  ];
  const missing = required.filter(file => !existsSync(resolveRoot(file)));
  if (missing.length) {
    throw new Error(`生成データが不足しています (${routeId}):\n${missing.map(file => `- ${file}`).join("\n")}`
      + `\nnpm run build-data -- --route-id ${routeId}、npm run world:download、npm run world:build -- --route-id ${routeId} を実行してください。`);
  }

  const output = resolveRoot(paths.drivingNetwork);
  const network = JSON.parse(readFileSync(output, "utf8"));
  const version = Number(network.trafficGraph?.version ?? 0);
  if (Number(network.version ?? 0) >= DRIVING_NETWORK_VERSION
    && version >= TRAFFIC_GRAPH_VERSION
    && Array.isArray(network.junctionMarkingVisits)
    && Array.isArray(network.rivers)
    && Array.isArray(network.waterPolygons)) return;
  if (!Number.isFinite(version) || version < 5) {
    throw new Error(`古い走行地図です (${routeId}, v${version})。npm run build-data -- --route-id ${routeId} と npm run world:build -- --route-id ${routeId} を実行してください。`);
  }

  const run = (script, ...args) => execFileSync(process.execPath,
    [resolveRoot(script), "--route-id", routeId, ...args], { stdio: "inherit" });
  const source = JSON.parse(readFileSync(resolveRoot(paths.osmVisualSource), "utf8"));
  if (!(source.version >= OSM_ROAD_SOURCE_VERSION)
    || !Array.isArray(source.junctionControls)
    || !Array.isArray(source.railways)
    || !Array.isArray(source.riverWays)
    || !Array.isArray(source.waterPolygons)) {
    console.log(`${routeId} のOSM道路・標識データを更新します。`);
    run("tools/build-route-data.mjs");
  }
  console.log(`${routeId} の停止線と交差点優先を再生成します。`);
  const temporary = `${output}.${process.pid}.tmp`;
  try {
    run("tools/world/build-driving-network.mjs", "--output", temporary);
    renameSync(temporary, output);
  } finally {
    rmSync(temporary, { force: true });
  }
}

// A production build can launch every registered service via ?route=.
// A targeted CLI check still only needs the requested route's assets.
const targeted = process.argv.slice(2).some(arg => /^--route(?:-id)?(?:=|$)/.test(arg));
try {
  for (const id of targeted ? [routeIdFromArgv()] : Object.keys(ROUTES)) checkRoute(id);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
