import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { loadPipelineContext, resolveRoot, routeIdFromArgv } from "./lib/pipeline-context.mjs";

const REQUIRED_TRAFFIC_GRAPH_VERSION = 6;
const ctx = loadPipelineContext(routeIdFromArgv());
const requiredFiles = [
  ctx.paths.routeFile,
  ctx.paths.drivingNetwork,
  ctx.paths.terrainGrid,
  ctx.paths.routeElevation,
  ctx.paths.osmVisualSource,
  ctx.paths.worldManifest,
  ctx.paths.plateauBuildings,
  ctx.paths.plateauTransportation,
  ctx.paths.plateauTerrain,
  ctx.paths.plateauBridges,
  ctx.paths.plateauWater,
  ctx.paths.plateauVegetation,
  ctx.paths.plateauFurniture,
  ctx.paths.osmOverlays,
];

const missingFiles = requiredFiles.filter((relPath) => !existsSync(resolveRoot(relPath)));

if (missingFiles.length === 0) {
  let network = null;
  try {
    network = JSON.parse(readFileSync(resolveRoot(ctx.paths.drivingNetwork), "utf8"));
  } catch (error) {
    console.error(`生成データの読み込みに失敗しました (${ctx.paths.drivingNetwork}): ${error?.message ?? error}`);
    process.exit(1);
  }
  const graphVersion = Number(network?.trafficGraph?.version ?? 0);
  if (graphVersion >= REQUIRED_TRAFFIC_GRAPH_VERSION) {
    process.exit(0);
  }
  if (graphVersion === 5) {
    // These installations already have all the source files needed to add
    // the approach widths, junction controls and revised terminal geometry.
    const output = resolveRoot(ctx.paths.drivingNetwork);
    const temporary = `${output}.${process.pid}.tmp`;
    console.log("既存の地図から交差点と終点の走行データを更新します。");
    try {
      execFileSync(process.execPath, [resolveRoot("tools/world/build-driving-network.mjs"),
        "--route-id", ctx.routeId, "--output", temporary], { stdio: "inherit" });
      renameSync(temporary, output);
    } finally {
      rmSync(temporary, { force: true });
    }
    process.exit(0);
  }
  console.error(
    `生成データが古いバージョンです (${ctx.routeId}: trafficGraph v${graphVersion} < 必須 v${REQUIRED_TRAFFIC_GRAPH_VERSION})。`
    + "交差点の進入路とNPC交通のデータを更新してください。",
  );
  console.error("\n次のコマンドで走行ネットワークを再生成してください:");
  console.error(`- node tools/world/build-driving-network.mjs --route-id ${ctx.routeId}`);
  console.error(`- または npm run world:build -- --route-id ${ctx.routeId}`);
  process.exit(1);
}

console.error(`生成データが不足しています (${ctx.routeId})。次のファイルが見つかりません:`);
for (const relPath of missingFiles) {
  console.error(`- ${relPath}`);
}

console.error("\n次の手順でデータを再生成してください:");
console.error(
  `1. npm run build-data -- --route-id ${ctx.routeId} … OSM経路データ生成(初回はネットワーク必須、tools/cache があればオフライン可)`,
);
console.error("2. npm run world:download … PLATEAU CityGML ZIP取得(数GB、初回のみ)");
console.error(
  `3. npm run world:build -- --route-id ${ctx.routeId} … ワールドデータ生成(data/work/plateau/selected が既にあれば --skip-extract で選択展開を省略可)`,
);

process.exitCode = 1;
