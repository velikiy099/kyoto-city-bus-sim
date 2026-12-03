#!/usr/bin/env node
/**
 * 路線データ & OSMコリドー抽出スクリプト (Region × Route 共通)
 *
 * 使い方:
 *   node tools/build-route-data.mjs [--route-id kyoto-18]
 *   node tools/build-route-data.mjs --route-id kyoto-18 --fallback
 *
 * 出力:
 *   - src/data/generated/<routeId>/route-data.json (Route固有データのみ)
 *   - data/osm/<routeId>-corridor.json (Worldパイプライン向けの投影済みOSMソース)
 *
 * データ出典: © OpenStreetMap contributors (ODbL)
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadPipelineContext, resolveRoot, routeIdFromArgv } from "./lib/pipeline-context.mjs";
import { OSM_ROAD_SOURCE_VERSION } from "./lib/road-data-versions.mjs";
import {
  computeLatLonBounds,
  filterExtraRoadsForRoute,
  filterRiverRelationsForRoute,
} from "./lib/corridor-filter.mjs";

const CTX = loadPipelineContext(routeIdFromArgv());
const REGION = CTX.region;
const ROUTE_DEF = CTX.route;
const TUNING = REGION.pipelineDefaults;
const ROAD_PATCHES = CTX.patches.roads;
const STRUCT_PATCHES = CTX.patches.structures;

const CACHE = resolveRoot("tools/cache");
const CACHE_PREFIX = ROUTE_DEF.osm?.cachePrefix ?? ROUTE_DEF.id;
const OUT = resolveRoot(CTX.paths.generatedRoute);
const OSM_VISUAL_OUT = resolveRoot(CTX.paths.osmVisualSource);

const RELATION_ID = ROUTE_DEF.osm.relationId;
const SOUTHBOUND_RELATION_ID = ROUTE_DEF.osm.southboundRelationId ?? null;
const REVERSE_BASE_RELATION = Boolean(ROUTE_DEF.osm.reverseBaseRelation);
const SEGMENT_REPLACEMENTS = ROUTE_DEF.osm.segmentReplacements ?? [];
const EXTRA_QUERY_BBOXES = ROUTE_DEF.osm.extraQueryBboxes ?? {};

const ALL_RIVER_RELATIONS = STRUCT_PATCHES.RIVER_RELATIONS ?? [];
const TERMINUS_INTERNAL_WAY_IDS = new Set(ROAD_PATCHES.TERMINUS_INTERNAL_WAY_IDS ?? []);
const OVERPASS_ENDPOINTS = TUNING.OVERPASS_ENDPOINTS;
const REFRESH_OSM = process.argv.includes("--refresh-osm");
const REFRESH_RIVER_ONLY = process.argv.includes("--refresh-river");
const OSM_RIVER_MAP = process.argv.find((arg) => arg.startsWith("--osm-river-map="))?.split("=").slice(1).join("=") ?? null;

const SCALE = TUNING.SCALE;
const RESAMPLE_STEP = TUNING.RESAMPLE_STEP;
const FILLET_RADIUS = TUNING.FILLET_RADIUS;
const FILLET_MIN_ANGLE = TUNING.FILLET_MIN_ANGLE;
const TURN_MIN_ANGLE = TUNING.TURN_MIN_ANGLE;
const TURN_FILLET_RADIUS = TUNING.TURN_FILLET_RADIUS;
const VISUAL_ROAD_TYPES = TUNING.VISUAL_ROAD_TYPES;
const OSM_VISUAL_CORRIDOR_METERS = TUNING.OSM_VISUAL_CORRIDOR_METERS;
const OSM_VEGETATION_CORRIDOR_METERS = TUNING.OSM_VEGETATION_CORRIDOR_METERS;

const STATION_BBOX = EXTRA_QUERY_BBOXES.station ?? null;
const DETOUR_BBOX = EXTRA_QUERY_BBOXES.detour ?? null;
const RAILWAY_BBOX = EXTRA_QUERY_BBOXES.railway ?? null;
const RIVER_BBOX = EXTRA_QUERY_BBOXES.river ?? null;

const ALL_EXTRA_ROADS = ROAD_PATCHES.EXTRA_ROADS ?? [];
const EXTRA_ROAD_TAG_OVERRIDES = Object.fromEntries(
  ALL_EXTRA_ROADS.filter((r) => r.tagOverride).map((r) => [String(r.id), r.tagOverride]),
);

const STOP_ORDER = ROUTE_DEF.stops?.order ?? [];
const NAME_ALIAS = ROUTE_DEF.stops?.nameAlias ?? {};
const EXTRA_STOPS = ROUTE_DEF.stops?.extraStops ?? {};
const STOP_OVERRIDES = ROUTE_DEF.stops?.overrides ?? {};
const FALLBACK_STOP_COORDS = ROUTE_DEF.stops?.fallbackCoords ?? {};

const ALL_BRIDGES = STRUCT_PATCHES.BRIDGES ?? [];
const SPEED_ZONES = ROUTE_DEF.speedZones ?? [];

// ---------------------------------------------------------------- utilities

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeGeneratedFile(path, contents) {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, contents);
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

// Overpass はレート制限(429)が頻発するためミラー横断+バックオフで再試行する
async function fetchJson(_url, body) {
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const url = OVERPASS_ENDPOINTS[attempt % OVERPASS_ENDPOINTS.length];
    try {
      const res = await fetch(url, {
        method: body ? "POST" : "GET",
        headers: {
          Accept: "application/json",
          "User-Agent":
            "cc-sample-game-route-builder/0.1 (OpenStreetMap data refresh)",
        },
        body: body ? new URLSearchParams({ data: body }) : undefined,
      });
      if (res.ok) {
        const data = await res.json();
        // Overpass can return a partial result with HTTP 200 after a timeout.
        if (data.remark || !Array.isArray(data.elements)) throw new Error(data.remark || "Missing OSM elements");
        return data;
      }
      const text = await res.text().catch(() => "");
      lastErr = new Error(
        `HTTP ${res.status} for ${url}${text ? `: ${text.slice(0, 300)}` : ""}`,
      );
      if (res.status !== 429 && res.status !== 504) throw lastErr;
    } catch (e) {
      lastErr = e;
    }
    const wait = 8000 * (attempt + 1);
    console.log(`  retry in ${wait / 1000}s (${lastErr.message.slice(0, 80)})`);
    await sleep(wait);
  }
  throw lastErr;
}

async function refreshRiverRelationCache(path, riverRel) {
  const relId = riverRel?.relationId;
  if (!relId) return { version: 0.6, elements: [] };
  const res = await fetch(`https://api.openstreetmap.org/api/0.6/relation/${relId}/full.json`, {
    headers: {
      Accept: "application/json",
      "User-Agent": "cc-sample-game-route-builder/0.1 (OpenStreetMap data refresh)",
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for OpenStreetMap relation ${relId}`);
  const relationData = await res.json();
  if (OSM_RIVER_MAP && existsSync(OSM_RIVER_MAP)) {
    const xml = readFileSync(OSM_RIVER_MAP, "utf8");
    const nodes = new Map();
    for (const match of xml.matchAll(/<node\s+id="(\d+)"[^>]*\slat="([^"]+)"[^>]*\slon="([^"]+)"[^>]*\s*\/?>(?:<\/node>)?/g)) {
      nodes.set(match[1], { lat: Number(match[2]), lon: Number(match[3]) });
    }
    const mapWays = [];
    for (const match of xml.matchAll(/<way\s+id="(\d+)"[^>]*>([\s\S]*?)<\/way>/g)) {
      const body = match[2];
      const tags = Object.fromEntries(
        [...body.matchAll(/<tag\s+k="([^"]+)"\s+v="([^"]*)"\s*\/?>(?:<\/tag>)?/g)]
          .map((tag) => [tag[1], tag[2]]),
      );
      const isRiverLine = tags.name === riverRel.name && tags.waterway === "river";
      const isWaterSurface = tags.natural === "water"
        || tags.waterway === "riverbank"
        || ["river", "canal"].includes(tags.water ?? "");
      if (!isRiverLine && !isWaterSurface) continue;
      const refs = [...body.matchAll(/<nd\s+ref="(\d+)"\s*\/?>(?:<\/nd>)?/g)].map((nd) => nd[1]);
      const geometry = refs.map((ref) => nodes.get(ref)).filter(Boolean);
      if (geometry.length > 1) mapWays.push({ type: "way", id: Number(match[1]), tags, nodes: refs.map(Number), geometry });
    }
    relationData.elements.push(...mapWays);
    console.log(`  parsed ${mapWays.length} ${riverRel.name} ways from OSM map bbox`);
  }
  const cached = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { version: 0.6, elements: [] };
  const memberIds = new Set(
    relationData.elements
      .find((element) => element.type === "relation" && element.id === relId)
      ?.members?.filter((member) => member.type === "way")
      .map((member) => String(member.ref)) ?? [],
  );
  const merged = new Map((cached.elements ?? []).map((element) => [`${element.type}/${element.id}`, element]));
  for (const element of relationData.elements) {
    if ((element.type === "relation" && element.id === relId)
      || (element.type === "way" && (memberIds.has(String(element.id))
        || element.tags?.natural === "water"
        || element.tags?.waterway === "riverbank"
        || ["river", "canal"].includes(element.tags?.water ?? "")))) {
      const previous = merged.get(`${element.type}/${element.id}`);
      merged.set(`${element.type}/${element.id}`, {
        ...(previous ?? {}),
        ...element,
        ...(element.geometry ? {} : previous?.geometry ? { geometry: previous.geometry } : {}),
      });
    }
  }
  const output = { ...cached, elements: [...merged.values()] };
  mkdirSync(CACHE, { recursive: true });
  writeGeneratedFile(path, JSON.stringify(output));
  console.log(`  merged OSM relation ${relId} into tools/cache/${path.split("/cache/").at(-1)}`);
  return output;
}

function loadCachedOrFetch(file, query) {
  const path = join(CACHE, file);
  if (REFRESH_RIVER_ONLY && file === `${CACHE_PREFIX}_rivers.json`)
    return refreshRiverRelationCache(path, ALL_RIVER_RELATIONS[0]);
  if (existsSync(path) && !REFRESH_OSM) {
    console.log(`  cache hit: tools/cache/${file}`);
    return Promise.resolve(JSON.parse(readFileSync(path, "utf8")));
  }
  console.log(`  fetching from Overpass: ${file} ...`);
  return fetchJson(null, query).then((data) => {
    mkdirSync(CACHE, { recursive: true });
    writeGeneratedFile(path, JSON.stringify(data));
    return data;
  });
}

const dist2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;
const parsePositive = (v) => {
  const n = Number(String(v ?? "").match(/\d+(\.\d+)?/)?.[0]);
  return Number.isFinite(n) && n > 0 ? n : null;
};

// way群(端点共有)を1本のポリラインに連結する
function connectWays(ways) {
  const segs = ways.map((w) => w.geometry.map((p) => [p.lat, p.lon]));
  let line = [...segs[0]];
  const used = new Set([0]);
  const EPS = 1e-13; // 座標一致判定(同一ノード共有なのでほぼ厳密一致)
  let progress = true;
  while (used.size < segs.length && progress) {
    progress = false;
    for (let i = 0; i < segs.length; i++) {
      if (used.has(i)) continue;
      const s = segs[i];
      if (dist2(line.at(-1), s[0]) < EPS) line = line.concat(s.slice(1));
      else if (dist2(line.at(-1), s.at(-1)) < EPS)
        line = line.concat([...s].reverse().slice(1));
      else if (dist2(line[0], s.at(-1)) < EPS)
        line = s.slice(0, -1).concat(line);
      else if (dist2(line[0], s[0]) < EPS)
        line = [...s].reverse().slice(0, -1).concat(line);
      else continue;
      used.add(i);
      progress = true;
      break;
    }
  }
  if (used.size !== segs.length) {
    throw new Error(`way連結失敗: ${used.size}/${segs.length} 本のみ連結`);
  }
  return line;
}

/** way を指定順に連結(各 way の向きは前の終端との距離で自動判定) */
function chainOrderedWays(ways, entry) {
  let line = [];
  let cursor = entry;
  for (const w of ways) {
    let seg = w.geometry.map((p) => [p.lat, p.lon]);
    if (dist2(seg.at(-1), cursor) < dist2(seg[0], cursor))
      seg = [...seg].reverse();
    line = line.concat(line.length ? seg.slice(1) : seg);
    cursor = line.at(-1);
  }
  return line;
}

/** line の from〜to 区間を detour で差し替える */
function spliceDetour(line, detour, from, to, label) {
  const iFrom = nearestIndex(line, from);
  const iTo = nearestIndex(line, to);
  if (!(iFrom < iTo))
    throw new Error(
      `差し替え区間の探索失敗(${label}) iFrom=${iFrom} iTo=${iTo}`,
    );
  return [...line.slice(0, iFrom + 1), ...detour, ...line.slice(iTo)];
}

const nearestIndex = (line, pt) => {
  let best = 0;
  let bd = Infinity;
  for (let i = 0; i < line.length; i++) {
    const d = dist2(line[i], pt);
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  return best;
};

// ------------------------------------------------------------ geometry pipeline

// 緯度経度 → メートル平面(equirectangular)。Three.js: 北=-z, 東=+x
function project(latlon, origin) {
  const [lat0, lon0] = origin;
  const kLat = 111320;
  const kLon = 111320 * Math.cos((lat0 * Math.PI) / 180);
  return latlon.map(([lat, lon]) => [
    (lon - lon0) * kLon,
    -(lat - lat0) * kLat,
  ]);
}

const VISUAL_TAG_KEYS = [
  "highway",
  "name",
  "oneway",
  "lanes",
  "lanes:forward",
  "lanes:backward",
  "lane_markings",
  "lane_markings:forward",
  "lane_markings:backward",
  "divider",
  "width",
  "priority_road",
  "priority_road:forward",
  "priority_road:backward",
  "direction",
  "stop",
  "stop:direction",
  "give_way:direction",
  "sidewalk",
  "sidewalk:left",
  "sidewalk:right",
  "sidewalk:both",
  "footway",
  "surface",
  "junction",
  "bridge",
  "layer",
  "access",
  "vehicle",
  "motor_vehicle",
  "maxspeed",
  "turn:lanes",
  "crossing",
  "crossing:markings",
  "crossing:signals",
  "barrier",
  "height",
  "natural",
  "landuse",
  "leisure",
];

function pickTags(tags = {}, keys = VISUAL_TAG_KEYS) {
  return Object.fromEntries(
    keys
      .filter((key) => tags[key] != null && tags[key] !== "")
      .map((key) => [key, tags[key]]),
  );
}

function buildOsmVisualSource(ways, nodes, origin) {
  const roads = [];
  const sidewalks = [];
  const stationRoads = [];
  const crossings = [];
  const pedestrianWays = [];
  const hedges = [];
  const [stationSouth, stationWest, stationNorth, stationEast] = STATION_BBOX ?? [0, 0, -1, -1];
  for (const way of ways ?? []) {
    const tags = way.tags ?? {};
    const geometry = way.geometry ?? [];
    const projected = project(geometry.map((point) => [point.lat, point.lon]), origin)
      .map(([x, z]) => [x * SCALE, z * SCALE]);
    const isSidewalk = tags.footway === "sidewalk" || tags["area:highway"] === "footway";
    // RDP is useful for display-only geometry, but traffic topology needs the
    // original OSM node sequence so way.nodes remains aligned with points.
    const points = (VISUAL_ROAD_TYPES.includes(tags.highway) && !isSidewalk
      ? projected
      : rdp(projected, 0.2)
    ).map(([x, z]) => [+x.toFixed(2), +z.toFixed(2)]);
    if (points.length < 2) continue;
    const isNonMajorService = ["driveway", "parking_aisle", "drive-through", "alley"].includes(
      tags.service ?? "",
    );
    const record = {
      id: way.id,
      points,
      nodeIds: way.nodes ?? [],
      tags: pickTags(tags),
      ...(isNonMajorService ? { nonMajorService: true } : {}),
      source: { provider: "OpenStreetMap", wayId: way.id },
    };
    const isCrossing = tags.footway === "crossing"
      || tags.crossing === "marked"
      || tags["crossing:markings"] === "yes";
    const isPedestrianStructure = ["footway", "steps", "pedestrian"].includes(tags.highway)
      && tags.bridge === "yes";
    if (isCrossing) crossings.push(record);
    if (isPedestrianStructure) pedestrianWays.push(record);
    if (tags.barrier === "hedge") hedges.push(record);
    if (isSidewalk) sidewalks.push(record);
    else if (VISUAL_ROAD_TYPES.includes(tags.highway)) roads.push(record);
    if (
      !isSidewalk &&
      ["service", "unclassified"].includes(tags.highway) &&
      geometry.some((point) =>
        point.lat >= stationSouth && point.lat <= stationNorth &&
        point.lon >= stationWest && point.lon <= stationEast,
      )
    ) {
      stationRoads.push(record);
    }
  }
  const controlNodes = (nodes ?? [])
    .filter((node) => ["traffic_signals", "stop", "give_way"].includes(node.tags?.highway))
    .map((node) => {
      const [[x, z]] = project([[node.lat, node.lon]], origin);
      return { id: node.id, point: [+x.toFixed(2), +z.toFixed(2)], tags: pickTags(node.tags ?? {}) };
    });
  const trafficSignals = controlNodes.filter((node) => node.tags.highway === "traffic_signals");
  const junctionControls = controlNodes.filter((node) => node.tags.highway !== "traffic_signals");
  return { roads, sidewalks, stationRoads, crossings, pedestrianWays, hedges, trafficSignals, junctionControls };
}

/**
 * Keep the mapped Meishin mainline as a continuous OSM-derived overlay.
 * Ramps are intentionally excluded: they are separate motorway_link ways and
 * must not be mistaken for the mainline carriageway. Each source way remains
 * a segment so bridge/layer tags are preserved for the runtime renderer.
 */
function buildOsmExpressways(ways, origin) {
  return (ways ?? [])
    .filter((way) => way.tags?.highway === "motorway" && way.geometry?.length > 1)
    .map((way) => {
      const points = rdp(
        project(way.geometry.map((point) => [point.lat, point.lon]), origin)
          .map(([x, z]) => [x * SCALE, z * SCALE]),
        0.35,
      ).map(([x, z]) => [+x.toFixed(2), +z.toFixed(2)]);
      const lanes = parsePositive(way.tags?.lanes) ?? 3;
      const taggedWidth = parsePositive(way.tags?.width);
      return {
        id: way.id,
        points,
        width: +(taggedWidth ?? (lanes * 3.5 + 4.5)).toFixed(1),
        lanes,
        bridge: way.tags?.bridge === "yes",
        layer: Number(way.tags?.layer ?? 0) || 0,
        tags: pickTags(way.tags),
        source: { provider: "OpenStreetMap", wayId: way.id },
      };
    })
    .filter((way) => way.points.length > 1);
}

const OSM_TREE_AREA_TAGS = new Set(["wood", "forest", "scrub"]);
const OSM_GREEN_AREA_TAGS = new Set(["grass", "park", "garden"]);

function buildOsmVegetationSource(elements, origin) {
  const trees = [];
  const treeRows = [];
  const treeAreas = [];
  const greenAreas = [];
  for (const element of elements ?? []) {
    const tags = element.tags ?? {};
    if (element.type === "node" && tags.natural === "tree") {
      const [x, z] = project([[element.lat, element.lon]], origin)[0];
      trees.push({
        id: element.id,
        point: [+(x * SCALE).toFixed(2), +(z * SCALE).toFixed(2)],
        species: tags.species ?? tags.genus ?? null,
      });
      continue;
    }
    if (element.type !== "way" || !element.geometry?.length) continue;
    let points = project(
      element.geometry.map((point) => [point.lat, point.lon]),
      origin,
    ).map(([x, z]) => [x * SCALE, z * SCALE]);
    if (points.length < 2) continue;
    const natural = tags.natural ?? "";
    const landuse = tags.landuse ?? "";
    const leisure = tags.leisure ?? "";
    if (natural === "tree_row") {
      treeRows.push({
        id: element.id,
        points: rdp(points, 0.4).map(([x, z]) => [+x.toFixed(2), +z.toFixed(2)]),
      });
    }
    if (OSM_TREE_AREA_TAGS.has(natural) || landuse === "forest") {
      if (points.length > 2 && dist2(points[0], points.at(-1)) < 0.25)
        points = points.slice(0, -1);
      treeAreas.push({
        id: element.id,
        kind: natural || landuse,
        polygon: rdp(points, 0.8).map(([x, z]) => [+x.toFixed(2), +z.toFixed(2)]),
      });
    }
    if (OSM_GREEN_AREA_TAGS.has(landuse) || OSM_GREEN_AREA_TAGS.has(leisure)) {
      if (points.length > 2 && dist2(points[0], points.at(-1)) < 0.25)
        points = points.slice(0, -1);
      greenAreas.push({
        id: element.id,
        kind: landuse || leisure,
        polygon: rdp(points, 0.8).map(([x, z]) => [+x.toFixed(2), +z.toFixed(2)]),
      });
    }
  }
  return { trees, treeRows, treeAreas, greenAreas };
}

const RAILWAY_TAG_KEYS = [
  "railway",
  "name",
  "name:ja",
  "gauge",
  "highspeed",
  "service",
  "usage",
  "railway:preserved",
];

function buildOsmRailways(ways, origin) {
  return (ways ?? [])
    .filter((way) => way.geometry?.length > 1)
    .map((way) => ({
      id: way.id,
      points: project(way.geometry.map((p) => [p.lat, p.lon]), origin)
        .map(([x, z]) => [+(x * SCALE).toFixed(2), +(z * SCALE).toFixed(2)]),
      tags: pickTags(way.tags ?? {}, RAILWAY_TAG_KEYS),
    }));
}

const RIVER_TAG_KEYS = ["waterway", "name", "name:ja", "width"];

function buildOsmRiverWays(ways, origin) {
  return (ways ?? [])
    .filter((way) => way.geometry?.length > 1)
    .map((way) => ({
      id: way.id,
      points: project(way.geometry.map((p) => [p.lat, p.lon]), origin)
        .map(([x, z]) => [+(x * SCALE).toFixed(2), +(z * SCALE).toFixed(2)]),
      tags: pickTags(way.tags ?? {}, RIVER_TAG_KEYS),
    }));
}

function buildOsmExtraRoads(ways, origin) {
  return (ways ?? [])
    .filter((way) => way.geometry?.length > 1)
    .map((way) => {
      const override = EXTRA_ROAD_TAG_OVERRIDES[String(way.id)] ?? {};
      const geometry = way.geometry.map((p) => [p.lat, p.lon]);
      if (geometry[0][0] > geometry.at(-1)[0]) geometry.reverse();
      const points = rdp(
        project(geometry, origin).map(([x, z]) => [x * SCALE, z * SCALE]),
        0.4,
      ).map(([x, z]) => [+x.toFixed(2), +z.toFixed(2)]);
      return {
        id: way.id,
        name: way.tags?.name ?? override.name,
        points,
        width: ROAD_PATCHES.EXTRA_ROAD_WIDTH_M ?? 3.2,
        lanes: Number(way.tags?.lanes) || override.lanes,
        oneway: true,
        direction: override.direction,
      };
    });
}

// Ramer-Douglas-Peucker 簡略化
function rdp(pts, eps) {
  if (pts.length < 3) return pts;
  const [a, b] = [pts[0], pts.at(-1)];
  let maxD = 0;
  let idx = 0;
  const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
  const len = Math.hypot(dx, dz) || 1e-12;
  for (let i = 1; i < pts.length - 1; i++) {
    const d = Math.abs(dx * (a[1] - pts[i][1]) - (a[0] - pts[i][0]) * dz) / len;
    if (d > maxD) {
      maxD = d;
      idx = i;
    }
  }
  if (maxD <= eps) return [a, b];
  return rdp(pts.slice(0, idx + 1), eps)
    .slice(0, -1)
    .concat(rdp(pts.slice(idx), eps));
}

// 鋭い折れを円弧フィレットに置換。TURN_MIN_ANGLE 以上の折れ(右左折交差点)は
// 小半径 turnRadius で曲げ、交差点情報(頂点・接点・進入/退出方位)を corners に記録する。
function filletCorners(
  pts,
  radius,
  minAngleDeg,
  turnMinAngleDeg = Infinity,
  turnRadius = radius,
) {
  const out = [pts[0]];
  const corners = [];
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i];
    const v1 = [p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]];
    const v2 = [pts[i + 1][0] - p[0], pts[i + 1][1] - p[1]];
    const l1 = Math.hypot(...v1);
    const l2 = Math.hypot(...v2);
    if (l1 < 1e-6 || l2 < 1e-6) continue;
    const u1 = [v1[0] / l1, v1[1] / l1];
    const u2 = [v2[0] / l2, v2[1] / l2];
    const cross = u1[0] * u2[1] - u1[1] * u2[0];
    const dot = u1[0] * u2[0] + u1[1] * u2[1];
    const angle = Math.atan2(cross, dot); // 転回角(符号付き)
    if (Math.abs(angle) < (minAngleDeg * Math.PI) / 180) {
      out.push(p);
      continue;
    }
    const isTurn = Math.abs(angle) >= (turnMinAngleDeg * Math.PI) / 180;
    const baseR = isTurn ? turnRadius : radius;
    let d = baseR * Math.tan(Math.abs(angle) / 2);
    const dMax = 0.45 * Math.min(l1, l2);
    const r = d > dMax ? dMax / Math.tan(Math.abs(angle) / 2) : baseR;
    d = Math.min(d, dMax);
    const t1 = [p[0] - u1[0] * d, p[1] - u1[1] * d];
    const sign = Math.sign(angle);
    const n1 = [-u1[1] * sign, u1[0] * sign];
    const c = [t1[0] + n1[0] * r, t1[1] + n1[1] * r];
    const a0 = Math.atan2(t1[1] - c[1], t1[0] - c[0]);
    const steps = Math.max(
      2,
      Math.ceil(Math.abs(angle) / ((5 * Math.PI) / 180)),
    );
    for (let k = 0; k <= steps; k++) {
      const a = a0 + (angle * k) / steps;
      out.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]);
    }
    if (isTurn) {
      corners.push({
        vertex: p,
        t1,
        t2: [p[0] + u2[0] * d, p[1] + u2[1] * d],
        u1,
        u2,
        angle,
        r,
        d,
      });
    }
  }
  out.push(pts.at(-1));
  return { pts: out, corners };
}

// 等間隔リサンプル
function resample(pts, step) {
  const out = [pts[0]];
  let carry = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const [a, b] = [pts[i], pts[i + 1]];
    const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
    let t = step - carry;
    while (t <= segLen) {
      out.push([
        a[0] + ((b[0] - a[0]) * t) / segLen,
        a[1] + ((b[1] - a[1]) * t) / segLen,
      ]);
      t += step;
    }
    carry = segLen - (t - step);
  }
  out.push(pts.at(-1));
  return out;
}

// 点をポリラインに射影して弧長 s を返す(fromS 以降を探索: 停留所順の単調性を保証)
function projectToPath(path, cumLen, pt, fromS = 0) {
  let bestS = fromS;
  let bd = Infinity;
  for (let i = 0; i < path.length - 1; i++) {
    if (cumLen[i + 1] < fromS) continue;
    const [a, b] = [path[i], path[i + 1]];
    const [abx, abz] = [b[0] - a[0], b[1] - a[1]];
    const ab2 = abx * abx + abz * abz || 1e-12;
    let t = ((pt[0] - a[0]) * abx + (pt[1] - a[1]) * abz) / ab2;
    t = Math.max(0, Math.min(1, t));
    const q = [a[0] + abx * t, a[1] + abz * t];
    const s = cumLen[i] + Math.hypot(abx, abz) * t;
    if (s < fromS) continue;
    const d = dist2(q, pt);
    if (d < bd) {
      bd = d;
      bestS = s;
    }
  }
  return { s: bestS, dist: Math.sqrt(bd) };
}

// ---------------------------------------------------------------- main

async function buildFromOSM() {
  console.log("[1/5] OSMデータ取得");
  const relData = await loadCachedOrFetch(
    `${CACHE_PREFIX}_osm.json`,
    `[out:json][timeout:90];relation(${RELATION_ID});out body geom;`,
  );
  const nodeData = await loadCachedOrFetch(
    `${CACHE_PREFIX}_nodes.json`,
    `[out:json][timeout:90];rel(${RELATION_ID});node(r);out body;`,
  );
  const southboundRelData = SOUTHBOUND_RELATION_ID
    ? await loadCachedOrFetch(
        `${CACHE_PREFIX}_southbound_osm.json`,
        `[out:json][timeout:90];relation(${SOUTHBOUND_RELATION_ID});out body geom;`,
      )
    : { elements: [] };
  const southboundNodeData = SOUTHBOUND_RELATION_ID
    ? await loadCachedOrFetch(
        `${CACHE_PREFIX}_southbound_nodes.json`,
        `[out:json][timeout:90];rel(${SOUTHBOUND_RELATION_ID});node(r);out body;`,
      )
    : { elements: [] };

  const rel = relData.elements.find((e) => e.type === "relation");
  const southboundRel = SOUTHBOUND_RELATION_ID
    ? southboundRelData.elements.find((e) => e.type === "relation" && e.id === SOUTHBOUND_RELATION_ID)
    : null;

  const extraQueryWayIds = SEGMENT_REPLACEMENTS
    .filter((seg) => seg.kind === "wayIds" && seg.cacheFile)
    .flatMap((seg) => seg.wayIds ?? []);
  const routeNodesQuery = extraQueryWayIds.length
    ? `rel(${RELATION_ID})->.routeRel;
way(r.routeRel)->.relWays;
way(id:${extraQueryWayIds.join(",")})->.extraRouteWays;
(.relWays; .extraRouteWays;)->.routeWays;
node(w.routeWays)->.routeNodes;`
    : `rel(${RELATION_ID})->.routeRel;
way(r.routeRel)->.routeWays;
node(w.routeWays)->.routeNodes;`;

  const ways = rel.members.filter(
    (m) =>
      m.type === "way" &&
      m.role === "" &&
      !TERMINUS_INTERNAL_WAY_IDS.has(m.ref),
  );
  let line = connectWays(ways);
  if (REVERSE_BASE_RELATION && line[0][0] < line.at(-1)[0]) line.reverse();

  const autoRouteBounds = computeLatLonBounds(line, Math.max(OSM_VISUAL_CORRIDOR_METERS, 400));
  const [visualSouth, visualWest, visualNorth, visualEast] = DETOUR_BBOX ?? autoRouteBounds;
  const [vegetationSouth, vegetationWest, vegetationNorth, vegetationEast] = DETOUR_BBOX ?? autoRouteBounds;
  const [railSouth, railWest, railNorth, railEast] = RAILWAY_BBOX ?? autoRouteBounds;
  const [riverSouth, riverWest, riverNorth, riverEast] = RIVER_BBOX ?? autoRouteBounds;

  const activeRiverRelations = filterRiverRelationsForRoute(ALL_RIVER_RELATIONS, autoRouteBounds);
  const riverRelClauses = activeRiverRelations
    .map((r) => `relation(${r.relationId})->.riverRel_${r.relationId};\n  way(r.riverRel_${r.relationId});`)
    .join("\n  ");

  const visualRoadPattern = `^(${VISUAL_ROAD_TYPES.join("|")})$`;
  const visualData = await loadCachedOrFetch(
    `${CACHE_PREFIX}_visual_roads.json`,
    `[out:json][timeout:120];
${routeNodesQuery}
(
  way(around.routeNodes:${OSM_VISUAL_CORRIDOR_METERS})["highway"~"${visualRoadPattern}"];
  way(around.routeNodes:${OSM_VISUAL_CORRIDOR_METERS})["footway"="sidewalk"];
  way(around.routeNodes:${OSM_VISUAL_CORRIDOR_METERS})["highway"]["sidewalk"];
  way(around.routeNodes:${OSM_VISUAL_CORRIDOR_METERS})["footway"="crossing"];
  way(around.routeNodes:${OSM_VISUAL_CORRIDOR_METERS})["highway"="crossing"];
  way(around.routeNodes:${OSM_VISUAL_CORRIDOR_METERS})["highway"~"^(footway|steps|pedestrian)$"]["bridge"="yes"];
  way(around.routeNodes:${OSM_VISUAL_CORRIDOR_METERS})["barrier"="hedge"];
  node(around.routeNodes:${OSM_VISUAL_CORRIDOR_METERS})["highway"="traffic_signals"];
  way["highway"~"${visualRoadPattern}"](${visualSouth},${visualWest},${visualNorth},${visualEast});
  way["footway"="sidewalk"](${visualSouth},${visualWest},${visualNorth},${visualEast});
  way["highway"] ["sidewalk"](${visualSouth},${visualWest},${visualNorth},${visualEast});
  way["footway"="crossing"](${visualSouth},${visualWest},${visualNorth},${visualEast});
  way["highway"="crossing"](${visualSouth},${visualWest},${visualNorth},${visualEast});
  way["highway"~"^(footway|steps|pedestrian)$"]["bridge"="yes"](${visualSouth},${visualWest},${visualNorth},${visualEast});
  way["barrier"="hedge"](${visualSouth},${visualWest},${visualNorth},${visualEast});
  node["highway"="traffic_signals"](${visualSouth},${visualWest},${visualNorth},${visualEast});
);
out body geom;`,
  );
  const vegetationData = await loadCachedOrFetch(
    `${CACHE_PREFIX}_vegetation.json`,
    `[out:json][timeout:120];
${routeNodesQuery}
(
  node(around.routeNodes:${OSM_VEGETATION_CORRIDOR_METERS})["natural"="tree"];
  way(around.routeNodes:${OSM_VEGETATION_CORRIDOR_METERS})["natural"~"^(wood|scrub|tree_row)$"];
  way(around.routeNodes:${OSM_VEGETATION_CORRIDOR_METERS})["landuse"~"^(forest|grass|orchard|plant_nursery)$"];
  way(around.routeNodes:${OSM_VEGETATION_CORRIDOR_METERS})["leisure"~"^(park|garden)$"];
  node["natural"="tree"](${vegetationSouth},${vegetationWest},${vegetationNorth},${vegetationEast});
  way["natural"~"^(wood|scrub|tree_row)$"](${vegetationSouth},${vegetationWest},${vegetationNorth},${vegetationEast});
  way["landuse"~"^(forest|grass|orchard|plant_nursery)$"](${vegetationSouth},${vegetationWest},${vegetationNorth},${vegetationEast});
  way["leisure"~"^(park|garden)$"](${vegetationSouth},${vegetationWest},${vegetationNorth},${vegetationEast});
);
out body geom;`,
  );
  const railwayData = await loadCachedOrFetch(
    `${CACHE_PREFIX}_railways_sevenjo_toji.json`,
    `[out:json][timeout:90];
(
  way[railway](${railSouth},${railWest},${railNorth},${railEast});
);
out body geom;`,
  );
  const riverData = await loadCachedOrFetch(
    `${CACHE_PREFIX}_rivers.json`,
    `[out:json][timeout:90];
(
  way["waterway"~"^(river|stream|canal)$"](${riverSouth},${riverWest},${riverNorth},${riverEast});
  way["waterway"="riverbank"](${riverSouth},${riverWest},${riverNorth},${riverEast});
  way["natural"="water"](${riverSouth},${riverWest},${riverNorth},${riverEast});
  way["water"~"^(river|canal)$"](${riverSouth},${riverWest},${riverNorth},${riverEast});
  relation["natural"="water"](${riverSouth},${riverWest},${riverNorth},${riverEast});
  relation["water"~"^(river|canal)$"](${riverSouth},${riverWest},${riverNorth},${riverEast});
  ${riverRelClauses}
);
out body geom;`,
  );

  const northboundPlatformRefs = rel.members
    .filter((m) => m.role.startsWith("platform") || m.role.startsWith("stop"))
    .map((m) => m.ref);
  const southboundPlatformRefs = southboundRel?.members
    ?.filter((m) => m.role.startsWith("platform") || m.role.startsWith("stop"))
    .map((m) => m.ref) ?? [];
  const nodeById = new Map(nodeData.elements.map((n) => [n.id, n]));
  const southboundNodeById = new Map(southboundNodeData.elements.map((n) => [n.id, n]));

  console.log("[2/5] 経路連結 → 路線別区間差し替えを適用");
  const allCandidateWays = visualData.elements;
  const extraReplacedWays = [];
  for (const seg of SEGMENT_REPLACEMENTS) {
    if (seg.kind === "wayIds") {
      let sourceElements = allCandidateWays;
      if (seg.cacheFile) {
        const fetched = await loadCachedOrFetch(
          seg.cacheFile,
          `[out:json][timeout:60];way(id:${seg.wayIds.join(",")});out body geom;`,
        );
        sourceElements = fetched.elements;
      }
      const segWays = seg.wayIds.map((id) => {
        const w = sourceElements.find((e) => e.type === "way" && e.id === id);
        if (!w?.geometry?.length) {
          throw new Error(`区間差し替え(${seg.id}) way が見つからない: ${id}`);
        }
        return w;
      });
      extraReplacedWays.push(...segWays);
      const chained = chainOrderedWays(segWays, seg.from);
      const patchPoints = seg.includeFromPoint ? [seg.from, ...chained] : chained;
      line = spliceDetour(line, patchPoints, seg.from, seg.to, seg.id);
    } else if (seg.kind === "polyline") {
      line = spliceDetour(line, seg.points, seg.from, seg.to, seg.id);
    }
  }

  const finalRouteBounds = computeLatLonBounds(line, Math.max(OSM_VISUAL_CORRIDOR_METERS, 400));

  console.log("[3/5] 停留所を進行順に整列");
  const useSouthboundStops = southboundPlatformRefs.length > 0;
  const stopRefs = useSouthboundStops ? southboundPlatformRefs : northboundPlatformRefs;
  const stopNodes = useSouthboundStops ? southboundNodeById : nodeById;
  const osmStops = stopRefs
    .map((ref) => stopNodes.get(ref))
    .filter(Boolean)
    .map((n) => ({
      name: NAME_ALIAS[n.tags?.name] ?? n.tags?.name,
      latlon: [n.lat, n.lon],
      tags: n.tags ?? {},
      osmId: n.id,
    }))
    .filter((stop) => stop.name);
  if (!useSouthboundStops) {
    osmStops.reverse();
    for (const [name, latlon] of Object.entries(EXTRA_STOPS))
      osmStops.push({ name, latlon });
  }
  for (const st of osmStops) {
    if ((!useSouthboundStops || st.name === "上鳥羽村山町") && STOP_OVERRIDES[st.name])
      st.latlon = STOP_OVERRIDES[st.name];
  }
  if (useSouthboundStops) {
    for (const [stopName, coords] of Object.entries(STOP_OVERRIDES)) {
      if (stopName === "上鳥羽村山町" && !osmStops.some((stop) => stop.name === stopName)) {
        osmStops.push({ name: stopName, latlon: coords, tags: {}, osmId: null });
      }
    }
  }
  const orderedNames = STOP_ORDER.length ? STOP_ORDER : osmStops.map((s) => s.name);
  const stopsLL = orderedNames.map((name) => {
    const hit = osmStops.find((s) => s.name === name);
    if (!hit) throw new Error(`停留所がOSMデータに見つからない: ${name}`);
    return {
      name,
      latlon: hit.latlon,
      tags: hit.tags ?? {},
      osmId: hit.osmId,
    };
  });

  const byId = (arr) => {
    const seen = new Set();
    return arr.filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)));
  };
  const visualWays = byId([
    ...visualData.elements.filter((e) => e.type === "way" && e.geometry?.length > 1),
    ...extraReplacedWays.filter((e) => e.type === "way" && e.geometry?.length > 1),
  ]);
  const controlWays = visualWays.filter((way) => VISUAL_ROAD_TYPES.includes(way.tags?.highway));
  const signData = controlWays.length ? await loadCachedOrFetch(
    `${CACHE_PREFIX}_junction_signs.json`,
    `[out:json][timeout:90];way(id:${controlWays.map((way) => way.id).join(",")});node(w)["highway"~"^(stop|give_way)$"];out body;`,
  ) : { elements: [] };
  const visualNodes = byId([
    ...signData.elements,
    ...visualData.elements.filter((e) => e.type === "node" && e.tags?.highway === "traffic_signals"),
  ]);
  const railways = railwayData.elements.filter(
    (e) => e.type === "way" && e.tags?.railway && e.geometry?.length > 1,
  );
  const directRiverWays = riverData.elements.filter(
    (e) => e.type === "way" && e.tags?.waterway && e.geometry?.length > 1,
  );
  const sourceRiverWaysById = new Map(
    riverData.elements
      .filter((element) => element.type === "way" && element.geometry?.length > 1)
      .map((element) => [String(element.id), element]),
  );
  const relationRiverWays = riverData.elements
    .filter((e) => e.type === "relation" && e.members?.length)
    .flatMap((relation) => relation.members
      .filter((member) => member.type === "way"
        && !["outer", "inner"].includes(member.role ?? "")
        && (member.geometry?.length > 1 || sourceRiverWaysById.get(String(member.ref))?.geometry?.length > 1))
      .map((member) => {
        const sourceWay = sourceRiverWaysById.get(String(member.ref));
        return {
          ...(sourceWay ?? {}),
          ...member,
          id: member.ref ?? member.id,
          geometry: member.geometry ?? sourceWay?.geometry,
          type: "way",
          tags: {
            ...(relation.tags ?? {}),
            ...(sourceWay?.tags ?? {}),
            ...(member.tags ?? {}),
            waterway: member.tags?.waterway ?? relation.tags?.waterway ?? "river",
          },
        };
      }));
  const riverWays = [...new Map(
    [...directRiverWays, ...relationRiverWays]
      .filter((way) => way.id != null)
      .map((way) => [String(way.id), way]),
  ).values()];
  const directWaterElements = riverData.elements.filter(
    (e) => e.type === "way"
      && e.geometry?.length >= 3
      && (e.tags?.waterway === "riverbank"
        || e.tags?.natural === "water"
        || ["river", "canal"].includes(e.tags?.water)),
  );
  const relationWaterElements = riverData.elements
    .filter((e) => e.type === "relation" && e.members?.length)
    .flatMap((relation) => relation.members
      .filter((member) => member.type === "way"
        && ["outer", "inner"].includes(member.role ?? "")
        && (member.geometry?.length >= 3 || sourceRiverWaysById.get(String(member.ref))?.geometry?.length >= 3))
      .map((member) => {
        const sourceWay = sourceRiverWaysById.get(String(member.ref));
        return {
          ...(sourceWay ?? {}),
          ...member,
          id: member.ref ?? member.id,
          geometry: member.geometry ?? sourceWay?.geometry,
          type: "way",
          tags: { ...(relation.tags ?? {}), ...(sourceWay?.tags ?? {}), ...(member.tags ?? {}) },
        };
      }));
  const waterElements = [...new Map(
    [...directWaterElements, ...relationWaterElements]
      .filter((way) => way.id != null)
      .map((way) => [String(way.id), way]),
  ).values()];

  const activeExtraRoads = filterExtraRoadsForRoute(ALL_EXTRA_ROADS, finalRouteBounds);
  const extraRoadWays = activeExtraRoads
    .map((cfgRoad) => visualWays.find((e) => e.type === "way" && e.id === cfgRoad.id))
    .filter((e) => e?.geometry?.length > 1);

  return {
    line,
    stopsLL,
    visualWays,
    visualNodes,
    vegetationElements: vegetationData.elements,
    railways,
    riverWays,
    waterElements,
    extraRoadWays,
    expresswayWays: visualWays,
    source: SOUTHBOUND_RELATION_ID
      ? `OpenStreetMap relations ${RELATION_ID} (route geometry) and ${SOUTHBOUND_RELATION_ID} (southbound stops) © OpenStreetMap contributors (ODbL)`
      : `OpenStreetMap relation ${RELATION_ID} © OpenStreetMap contributors (ODbL)`,
  };
}

function buildFallback() {
  console.log("[fallback] 内蔵の実測停留所座標(OSM由来)を直結して経路を生成");
  const coords = {
    ...FALLBACK_STOP_COORDS,
    ...STOP_OVERRIDES,
    ...EXTRA_STOPS,
  };
  const line = STOP_ORDER.map((n) => coords[n]);
  const stopsLL = STOP_ORDER.map((n) => ({ name: n, latlon: coords[n] }));
  const routeBounds = computeLatLonBounds(line, 400);
  const extraRoadsFallback = filterExtraRoadsForRoute(ALL_EXTRA_ROADS, routeBounds).map((road) => ({
    ...road,
    geometry: road.geometry.map(([lat, lon]) => ({ lat, lon })),
  }));
  return {
    line,
    stopsLL,
    visualWays: [],
    visualNodes: [],
    vegetationElements: [],
    railways: [],
    riverWays: [],
    waterElements: [],
    extraRoadWays: extraRoadsFallback,
    expresswayWays: [],
    source: "fallback: OSM実測停留所座標の直結近似",
  };
}

async function main() {
  const fallback = process.argv.includes("--fallback");
  const {
    line,
    stopsLL,
    visualWays,
    visualNodes,
    vegetationElements,
    railways,
    riverWays,
    waterElements,
    extraRoadWays,
    expresswayWays,
    source,
  } = fallback ? buildFallback() : await buildFromOSM();

  console.log(
    "[4/5] 座標変換: 投影 → スケール → フィレット → リサンプル",
  );

  const origin = Array.isArray(REGION.projOrigin) && REGION.projOrigin.length === 2
    ? REGION.projOrigin
    : [
        line.reduce((a, p) => a + p[0], 0) / line.length,
        line.reduce((a, p) => a + p[1], 0) / line.length,
      ];
  const roundedOrigin = [+origin[0].toFixed(7), +origin[1].toFixed(7)];

  const osmExpressways = buildOsmExpressways(expresswayWays, origin);
  const riverSurfaceAnchors = ALL_BRIDGES.map((bridge) => ({
    name: bridge.river,
    point: bridge.anchor,
  }));
  const waterSurfaceName = (element) => {
    const taggedName = element.tags?.name ?? element.tags?.["name:ja"] ?? null;
    if (taggedName) return taggedName;
    const isRiverSurface = element.tags?.waterway === "riverbank"
      || element.tags?.water === "river"
      || element.tags?.water === "canal";
    if (!isRiverSurface || !element.geometry?.length) return null;
    const center = element.geometry.reduce(
      (sum, point) => [sum[0] + point.lat, sum[1] + point.lon],
      [0, 0],
    ).map((value) => value / element.geometry.length);
    const nearest = riverSurfaceAnchors
      .map((anchor) => ({
        ...anchor,
        distance: Math.hypot(
          (center[0] - anchor.point[0]) * 111320,
          (center[1] - anchor.point[1]) * 111320 * Math.cos((center[0] * Math.PI) / 180),
        ),
      }))
      .sort((a, b) => a.distance - b.distance)[0];
    return nearest?.distance <= (STRUCT_PATCHES.WATER_SURFACE_NAMING?.maxAnchorDistanceM ?? 1800)
      ? nearest.name
      : null;
  };
  const waterPolygons = waterElements.map((element) => {
    const polygon = project(
      element.geometry.map((point) => [point.lat, point.lon]),
      origin,
    ).map(([x, z]) => [+(x * SCALE).toFixed(2), +(z * SCALE).toFixed(2)]);
    return {
      id: element.id,
      name: waterSurfaceName(element),
      tags: pickTags(element.tags ?? {}),
      polygon,
    };
  }).filter((item) => item.polygon.length >= 3);

  const osmVisual = buildOsmVisualSource(visualWays, visualNodes, origin);
  const osmVegetation = buildOsmVegetationSource(vegetationElements, origin);
  const osmRailways = buildOsmRailways(railways, origin);
  const osmRiverWays = buildOsmRiverWays(riverWays, origin);
  const osmExtraRoads = buildOsmExtraRoads(extraRoadWays, origin);

  mkdirSync(dirname(OSM_VISUAL_OUT), { recursive: true });
  writeGeneratedFile(
    OSM_VISUAL_OUT,
    JSON.stringify({
      version: OSM_ROAD_SOURCE_VERSION,
      generatedAt: new Date().toISOString(),
      source: {
        provider: "OpenStreetMap",
        relationId: RELATION_ID,
        license: "ODbL",
        corridorMeters: OSM_VISUAL_CORRIDOR_METERS,
      },
      projOrigin: roundedOrigin,
      scale: SCALE,
      roads: osmVisual.roads,
      sidewalks: osmVisual.sidewalks,
      stationRoads: osmVisual.stationRoads,
      crossings: osmVisual.crossings,
      pedestrianWays: osmVisual.pedestrianWays,
      hedges: osmVisual.hedges,
      trafficSignals: osmVisual.trafficSignals,
      junctionControls: osmVisual.junctionControls,
      expressways: osmExpressways,
      vegetation: osmVegetation,
      railways: osmRailways,
      riverWays: osmRiverWays,
      waterPolygons,
      extraRoads: osmExtraRoads,
    }),
  );

  let path = project(line, origin).map(([x, z]) => [x * SCALE, z * SCALE]);
  path = rdp(path, 1.2);
  // 始端に助走 18m・終端に 30m を直線延長(始発でバスを停留所手前に置く / 終点で停まり切る)
  const ext = (a, b, d) => {
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1e-9;
    return [a[0] + ((a[0] - b[0]) / l) * d, a[1] + ((a[1] - b[1]) / l) * d];
  };
  path.unshift(ext(path[0], path[1], TUNING.PATH_START_EXTENSION_M));
  path.push(ext(path.at(-1), path.at(-2), TUNING.PATH_END_EXTENSION_M));
  const filleted = filletCorners(
    path,
    FILLET_RADIUS,
    FILLET_MIN_ANGLE,
    TURN_MIN_ANGLE,
    TURN_FILLET_RADIUS,
  );
  const turnCorners = filleted.corners.map((c) => ({
    vertex: c.vertex.map((v) => +v.toFixed(2)),
    t1: c.t1.map((v) => +v.toFixed(2)),
    t2: c.t2.map((v) => +v.toFixed(2)),
    u1: c.u1.map((v) => +v.toFixed(6)),
    u2: c.u2.map((v) => +v.toFixed(6)),
    angle: +c.angle.toFixed(6),
    d: +c.d.toFixed(2),
  }));
  // OSM のway中心線から離れる全体平滑化は行わない。交差点だけは
  // filletCorners() の実走用円弧で処理し、それ以外は OSM の実形状を保つ。
  path = resample(filleted.pts, RESAMPLE_STEP);
  path = path.map(([x, z]) => [+x.toFixed(2), +z.toFixed(2)]);

  const cumLen = [0];
  for (let i = 1; i < path.length; i++) {
    cumLen.push(
      cumLen[i - 1] +
        Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]),
    );
  }
  const totalLength = cumLen.at(-1);

  console.log("[5/5] 停留所を弧長に射影");
  let cursor = 0;
  const stops = stopsLL.map(({ name, latlon, tags, osmId }) => {
    const pt = project([latlon], origin)[0].map((v) => v * SCALE);
    const { s, dist } = projectToPath(path, cumLen, pt, cursor);
    cursor = s + 10; // 次の停留所はこの先(単調性)
    return {
      name,
      s: +s.toFixed(1),
      projDist: +dist.toFixed(1),
      platform: pt.map((v) => +v.toFixed(2)),
      ...(osmId != null ? { osmId } : {}),
      ...(tags?.shelter === "yes" ? { shelter: true } : {}),
      ...(tags?.bench === "yes" ? { bench: true } : {}),
    };
  });
  const terminalStopName = STOP_ORDER.at(-1);
  const terminalStopLL = terminalStopName ? stopsLL.find((st) => st.name === terminalStopName) : stopsLL.at(-1);
  const terminalStopPt = terminalStopLL
    ? project([terminalStopLL.latlon], origin)[0].map((v) => v * SCALE)
    : null;

  const out = {
    routeId: ROUTE_DEF.id,
    regionId: REGION.id,
    routeName: ROUTE_DEF.routeName,
    source,
    generatedAt: new Date().toISOString(),
    scale: SCALE,
    projOrigin: roundedOrigin, // 投影原点 [lat, lon](座標変換用)
    totalLength: +totalLength.toFixed(1),
    path,
    turnCorners,
    terminalStop: terminalStopPt
      ? { x: +terminalStopPt[0].toFixed(2), z: +terminalStopPt[1].toFixed(2) }
      : null,
    stops: stops.map(({ name, s, platform, osmId, shelter, bench }) => ({
      name,
      s,
      platform,
      ...(osmId != null ? { osmId } : {}),
      ...(shelter ? { shelter: true } : {}),
      ...(bench ? { bench: true } : {}),
    })),
    speedZones: SPEED_ZONES,
  };
  mkdirSync(dirname(OUT), { recursive: true });
  writeGeneratedFile(OUT, JSON.stringify(out));

  // ---- 検証ログ ----
  console.log("\n=== 生成結果 ===");
  console.log(
    `経路点数: ${path.length}  全長: ${totalLength.toFixed(0)}m (実距離 約${(totalLength / SCALE / 1000).toFixed(2)}km)`,
  );
  console.log(`データ源: ${source}`);
  console.log(`停留所${stops.length}(s値 / 射影誤差m):`);
  for (const st of stops)
    console.log(
      `  ${String(st.s).padStart(7)}  ${st.name}  (±${st.projDist}m)`,
    );
  console.log(
    `角ターン候補: ${turnCorners.length}  速度定義: ${SPEED_ZONES.length}  OSM道路: ${osmVisual.roads.length}  OSM信号: ${osmVisual.trafficSignals.length}`,
  );
  const bad = stops.filter((st, i) => i > 0 && st.s <= stops[i - 1].s);
  if (bad.length)
    throw new Error(
      `s値が単調増加でない停留所: ${bad.map((b) => b.name).join(",")}`,
    );
  if (STOP_ORDER.length && stops.length !== STOP_ORDER.length)
    throw new Error(`停留所数が一致しない: ${stops.length} !== ${STOP_ORDER.length}`);
  console.log(`\nOK → ${OUT}`);
  console.log(`OK → ${OSM_VISUAL_OUT}`);
}

main().catch((e) => {
  console.error("生成失敗:", e.message);
  console.error("ネットワーク不通の場合は --fallback を試してください");
  process.exit(1);
});
