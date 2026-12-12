import * as THREE from "three";
import { isNearRouteCorridor } from "../route/corridor.js";
import { loadTrees } from "../util/propsLib.js";
import { clippedRiverPoints, riverWidthMeters } from "./riverGeometry.js";
import { terrainHeightAtWorld } from "./declarative/continuousTerrain.js";
import { CFG } from "../config.js";

const mat = (color, opts = {}) =>
  new THREE.MeshLambertMaterial({ color, ...opts });

const DEFAULT_NATURE_DEFS = {
  RIVER_DEPTH: 3.2,
  BRIDGE_RAIL: { clearanceM: 1.1, heightM: 1.0, widthM: 0.32, segmentLengthM: 6 },
  TREE_DENSITY: { forestAreaM2PerTree: 15, scrubAreaM2PerTree: 30 },
  AVENUE_TREE_SEGMENTS: [],
  BRIDGE_SPAN: { paddingM: 10, exactWidthBridges: [] },
  PARKS: [],
};

// Use the same sloping boxes for the in-game barrier and clearance tests.
export function addCompiledRail(g, edgePoints, spec, collisions) {
  for (let i = 1; i < edgePoints.length; i++) {
    const a = edgePoints[i - 1], b = edgePoints[i];
    const dx = b[0] - a[0], dz = b[2] - a[2];
    const length = Math.hypot(dx, dz);
    if (length < 0.05) continue;
    const rail = new THREE.Mesh(
      new THREE.BoxGeometry(spec.widthM, spec.heightM, length + 0.04),
      mat(0xdfe3e6),
    );
    rail.position.set((a[0] + b[0]) / 2, (a[1] + b[1]) / 2 + spec.heightM / 2, (a[2] + b[2]) / 2);
    rail.rotation.order = "YXZ";
    rail.rotation.y = Math.atan2(dx, dz);
    rail.rotation.x = -Math.atan2(b[1] - a[1], length);
    g.add(rail);
    collisions?.addStaticObject(rail);
  }
}

// Free space around a tree measured against the bus body along the compiled
// driving lane. The road-surface centerline can be several metres away.
function treeClearance(drivePath, x, z, crownRadius) {
  if (!drivePath) return Infinity;
  const projection = drivePath.closestS([x, z]);
  const reach = CFG.bus.length + crownRadius;
  if (projection.dist > reach) return Infinity;
  let clearance = Infinity;
  const to = Math.min(drivePath.length, projection.s + reach);
  for (let s = Math.max(0, projection.s - reach); s <= to; s += 1) {
    const [px, pz] = drivePath.getPoint(s);
    const [fx, fz] = drivePath.getTangent(s);
    const dx = x - px, dz = z - pz;
    const forward = dx * fx + dz * fz;
    const outsideSide = Math.max(0, Math.abs(dx * fz - dz * fx) - CFG.bus.width / 2);
    const outsideEnd = Math.max(0, -CFG.bus.rearOverhang - forward, forward - (CFG.bus.length - CFG.bus.rearOverhang));
    clearance = Math.min(clearance, Math.hypot(outsideSide, outsideEnd));
  }
  return clearance;
}

/**
 * 川・橋・遠景の山・街路樹・公園植生
 * 川は bridges の s 位置で経路と直交する帯として描く。川底は RIVER_DEPTH ぶん低く、
 * 土手は段状(芝→護岸)に地表から水面まで下る。
 */
export function buildNature(scene, path, options = {}) {
  const world = options?.world ?? {};
  const defs = { ...DEFAULT_NATURE_DEFS, ...(options?.defs ?? {}) };
  const elevationAt = world.elevationAt ?? (() => 0);
  const leftWidthAt = world.leftWidthAt ?? (() => 4);
  const rightWidthAt = world.rightWidthAt ?? (() => 4);
  const driveBoundsAt = world.driveBoundsAt ?? (() => ({ left: 4, right: 4 }));
  const turnExclusions = world.turnExclusions ?? (() => []);

  const RIVER_DEPTH = defs.RIVER_DEPTH;
  const BANK_TIERS = [
    { h: 1.2, w: 6, color: 0x7ba15e }, // 上段: 芝の土手
    { h: RIVER_DEPTH - 1.2, w: 4.5, color: 0x9c9178 }, // 下段: 護岸(土)
  ];
  const BRIDGE_RAIL_CLEARANCE = defs.BRIDGE_RAIL.clearanceM;
  const BRIDGE_RAIL_HEIGHT = defs.BRIDGE_RAIL.heightM;
  const BRIDGE_RAIL_WIDTH = defs.BRIDGE_RAIL.widthM;
  const RAIL_SEGMENT_LENGTH = defs.BRIDGE_RAIL.segmentLengthM;
  const FOREST_TREE_AREA_M2 = defs.TREE_DENSITY.forestAreaM2PerTree;
  const SCRUB_AREA_M2 = defs.TREE_DENSITY.scrubAreaM2PerTree;

  const g = new THREE.Group();
  scene.add(g);
  const exclusions = [];

  // 河川橋の欄干・桁・橋脚上端は、道路本体と同じ経路標高を直接使う。
  // 横端のワールド座標から道路を再検索すると、橋の下の地表や近接道路を
  // 拾う場合があるため、橋上構造物では roadHeightAtWorld() に依存しない。
  const bridgeRoadHeightAt = (_x, _z, s) => elevationAt(s);

  // ---- 川と橋 ----
  // 実測ポリライン(route.rivers。tools/build-route-data.mjs が OSM waterway から切り出し
  // ゲーム座標へ投影済み)があればそれに沿ったリボンとして川を描く。
  // 経路との交差角は橋によって様々で、4橋とも実際にはほぼ並走に近い浅い角度(-6°〜21°)
  // でしか交差しない。旧実装は「橋の直交方向(across)に2枚を177mずつ離して置く」前提
  // だったため、浅い角度の橋では水面が経路から100m以上離れた場所へ飛んでしまい、
  // (1) 運転中は川が全く見えず、(2) その飛んだ水面・土手の巨大な板(340m×高々数m)が
  // 遠景に不自然に突き刺さって見える、という2つの不具合が同時に起きていた。
  // 経路直近に水面を1枚センターで置くリボン方式に置き換えることで両方を解消する。

  /** points に沿った帯ジオメトリ(offFrom/offTo は各頂点の進行方向に対する左法線オフセット) */
  function ribbonGeometry(points, offFrom, offTo, y) {
    const positions = [];
    const indices = [];
    for (let i = 0; i < points.length; i++) {
      const prev = points[Math.max(0, i - 1)];
      const next = points[Math.min(points.length - 1, i + 1)];
      const dx = next[0] - prev[0],
        dz = next[1] - prev[1];
      const l = Math.hypot(dx, dz) || 1e-9;
      const nx = -dz / l,
        nz = dx / l;
      const p = points[i];
      const x0 = p[0] + nx * offFrom;
      const z0 = p[1] + nz * offFrom;
      const x1 = p[0] + nx * offTo;
      const z1 = p[1] + nz * offTo;
      positions.push(x0, terrainHeightAtWorld(x0, z0) + y, z0);
      positions.push(x1, terrainHeightAtWorld(x1, z1) + y, z1);
      if (i > 0) {
        const b = i * 2;
        indices.push(b - 2, b - 1, b, b - 1, b + 1, b);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute(
      "position",
      new THREE.Float32BufferAttribute(positions, 3),
    );
    geo.setIndex(indices);
    geo.computeVertexNormals();
    return geo;
  }

  function waterPolygonGeometry(polygon) {
    const shape = polygon.map(([x, z]) => new THREE.Vector2(x, z));
    const triangles = THREE.ShapeUtils.triangulateShape(shape, []);
    const waterYAt = (x, z) => terrainHeightAtWorld(x, z) - RIVER_DEPTH + 0.05;
    const positions = [];
    const indices = [];
    const addTriangle = (a, b, c, depth = 0) => {
      const ya = waterYAt(a[0], a[1]);
      const yb = waterYAt(b[0], b[1]);
      const yc = waterYAt(c[0], c[1]);
      const maxEdge = Math.max(
        Math.hypot(b[0] - a[0], b[1] - a[1]),
        Math.hypot(c[0] - b[0], c[1] - b[1]),
        Math.hypot(a[0] - c[0], a[1] - c[1]),
      );
      const center = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3];
      const planarY = (ya + yb + yc) / 3;
      const targetY = waterYAt(center[0], center[1]);
      if (depth < 4 && (maxEdge > 80 || Math.abs(targetY - planarY) > 0.25)) {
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
      positions.push(a[0], ya, a[1], b[0], yb, b[1], c[0], yc, c[1]);
      indices.push(base, base + 1, base + 2);
    };
    for (const [i0, i1, i2] of triangles) {
      addTriangle(polygon[i0], polygon[i1], polygon[i2]);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    return geometry;
  }

  /** 道路の曲線に追従する欄干を短い箱の連続として描く */
  function addBridgeRail(side, fromS, toS, deckHalfWidth = null, edgePoints = null) {
    if (edgePoints?.length >= 2) {
      addCompiledRail(g, edgePoints, defs.BRIDGE_RAIL, options.collisions);
      return;
    }
    for (let s = fromS; s < toS; s += RAIL_SEGMENT_LENGTH) {
      const nextS = Math.min(toS, s + RAIL_SEGMENT_LENGTH);
      const midS = (s + nextS) / 2;
      const [rx, rz] = path.getPoint(midS);
      const [tx, tz] = path.getTangent(midS);
      const nx = -tz,
        nz = tx;
      const roadEdge = deckHalfWidth ?? (
        side < 0 ? leftWidthAt(midS) : rightWidthAt(midS)
      );
      const railOffset = roadEdge + BRIDGE_RAIL_CLEARANCE;
      const rail = new THREE.Mesh(
        new THREE.BoxGeometry(
          BRIDGE_RAIL_WIDTH,
          BRIDGE_RAIL_HEIGHT,
          Math.max(0.5, nextS - s + 0.15),
        ),
        mat(0xdfe3e6),
      );
      const roadY = bridgeRoadHeightAt(
        rx + nx * side * railOffset,
        rz + nz * side * railOffset,
        midS,
      );
      rail.position.set(
        rx + nx * side * railOffset,
        roadY + BRIDGE_RAIL_HEIGHT / 2,
        rz + nz * side * railOffset,
      );
      rail.rotation.y = Math.atan2(tx, tz);
      g.add(rail);
      options.collisions?.addStaticObject(rail);
    }
  }

  const cleanPolygon = (polygon) => {
    const points = (polygon ?? []).filter(
      (point) => Array.isArray(point) && point.length >= 2,
    ).map(([x, z]) => [Number(x), Number(z)]);
    if (points.length > 1) {
      const first = points[0];
      const last = points.at(-1);
      if (Math.hypot(first[0] - last[0], first[1] - last[1]) < 0.2)
        points.pop();
    }
    return points.length >= 3 ? points : null;
  };
  const polygonArea = (pts) => {
    let area = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      area += a[0] * b[1] - b[0] * a[1];
    }
    return Math.abs(area / 2);
  };
  const pointInPolygon = (x, z, pts) => {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, zi] = pts[i];
      const [xj, zj] = pts[j];
      const intersects = zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi || 1e-9) + xi;
      if (intersects) inside = !inside;
    }
    return inside;
  };

  const waterPolygonsByName = new Set(
    (world.waterPolygons ?? []).map((polygon) => polygon.name).filter(Boolean),
  );
  for (const polygon of world.waterPolygons ?? []) {
    if (polygon.polygon?.length < 3) continue;
    g.add(new THREE.Mesh(
      waterPolygonGeometry(polygon.polygon),
      mat(0x4fa8d8, { transparent: true, opacity: 0.82, side: THREE.DoubleSide }),
    ));
  }

  const addedRiverWaterExclusions = new Set();
  for (const br of world.bridges ?? []) {
    const riverLine = (world.rivers ?? []).find((river) => river.bridgeName === br.name);
    const w = riverWidthMeters(br, riverLine);
    const halfW = w / 2;
    const bridgeSpan = defs.BRIDGE_SPAN.exactWidthBridges.includes(br.name)
      ? w
      : w + defs.BRIDGE_SPAN.paddingM;

    const points = clippedRiverPoints(path, br, world.rivers);

    const hasSourceWaterPolygon = waterPolygonsByName.has(br.river);
    // A riverbank/natural=water polygon is the authoritative water surface.
    // The centreline ribbon is only a fallback for OSM waterway=river data.
    if (!hasSourceWaterPolygon) g.add(
      new THREE.Mesh(
        ribbonGeometry(points, -halfW, halfW, -RIVER_DEPTH + 0.05),
        mat(0x4fa8d8),
      ),
    );
    // 土手(地表→水面の段状斜面)。両岸・両段(BANK_TIERS)で計4本のリボン。
    if (!hasSourceWaterPolygon) for (const bankSide of [-1, 1]) {
      let yTop = 0,
        distFromWater = halfW;
      for (const tier of BANK_TIERS) {
        const yMid = yTop - tier.h / 2;
        const from = bankSide * distFromWater;
        const to = bankSide * (distFromWater + tier.w);
        g.add(
          new THREE.Mesh(
            ribbonGeometry(
              points,
              Math.min(from, to),
              Math.max(from, to),
              yMid,
            ),
            mat(tier.color),
          ),
        );
        yTop -= tier.h;
        distFromWater += tier.w;
      }
    }
    // 水面上のみ建物を除外し、堤防沿い住宅を巻き込まないようにする
    if (hasSourceWaterPolygon) {
      if (!addedRiverWaterExclusions.has(br.river)) {
        addedRiverWaterExclusions.add(br.river);
        for (const wp of world.waterPolygons ?? []) {
          if (wp.name !== br.river) continue;
          const cleaned = cleanPolygon(wp.polygon);
          if (cleaned) exclusions.push({ type: "polygon", polygon: cleaned, margin: 0 });
        }
      }
    } else if (points.length >= 2) {
      exclusions.push({ type: "polyline", points, halfWidth: halfW + 4 });
    }

    // 可視路面は elevationAt(s) を使う道路レイヤーだけが描く。
    // 別の灰色デッキを重ねると道路勾配との差で路面を覆うため生成しない。
    const railFrom = Math.max(0, br.s - bridgeSpan / 2);
    const railTo = Math.min(path.length, br.s + bridgeSpan / 2);
    // Width is compiled from the selected PLATEAU/OSM road surface with the
    // driving network; bridge names never alter geometry at runtime.
    const deckHalfWidth = br.railHalfWidth ?? null;
    for (const side of [-1, 1])
      addBridgeRail(
        side,
        railFrom,
        railTo,
        deckHalfWidth,
        side < 0 ? br.railEdges?.left : br.railEdges?.right,
      );

    // 長い河川橋は、河床から桁下までを結ぶ橋脚を実際の路面標高に合わせて配置する。
    // 地形メッシュ側で河川谷を掘り下げているため、橋脚下端も同じ深さを使う。
    const supportCount = Math.max(0, Math.ceil(bridgeSpan / 55) - 1);
    for (let i = 1; i <= supportCount; i++) {
      const sPier = railFrom + ((railTo - railFrom) * i) / (supportCount + 1);
      const [sx, sz] = path.getPoint(sPier);
      const topY = bridgeRoadHeightAt(sx, sz, sPier) - 0.9;
      const bedY = terrainHeightAtWorld(sx, sz) - RIVER_DEPTH + 0.15;
      const height = Math.max(0.8, topY - bedY);
      const pier = new THREE.Mesh(
        new THREE.CylinderGeometry(0.75, 0.95, height, 10),
        mat(0x8f9699),
      );
      pier.position.set(sx, bedY + height / 2, sz);
      g.add(pier);
      options.collisions?.addStaticObject(pier);
    }
  }

  // ---- 遠景の山(北・東・西 — 京都盆地) ----
  let minX = Infinity,
    maxX = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity;
  for (const [x, z] of path.points) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }
  const cx = (minX + maxX) / 2;
  const mountainMat = mat(0x6d8577);
  const mk = (x, z, r, h) => {
    const m = new THREE.Mesh(new THREE.ConeGeometry(r, h, 7), mountainMat);
    m.position.set(x, terrainHeightAtWorld(x, z), z);
    g.add(m);
  };
  // 北山(遠景・北側)
  for (let i = 0; i < 6; i++)
    mk(
      cx - 900 + i * 420,
      minZ - 750 - (i % 2) * 160,
      520 + (i % 3) * 130,
      260 + (i % 2) * 110,
    );
  // 東山(左手)
  for (let i = 0; i < 7; i++)
    mk(
      maxX + 950 + (i % 2) * 200,
      minZ + 300 + i * 640,
      480 + (i % 3) * 120,
      230 + (i % 3) * 80,
    );
  // 西山(右手)
  for (let i = 0; i < 6; i++)
    mk(
      minX - 980 - (i % 2) * 240,
      minZ + 500 + i * 700,
      560 + (i % 3) * 140,
      280 + (i % 2) * 100,
    );

  // ---- 街路樹(Blender製2種を InstancedMesh で量産) ----
  const turnZones = turnExclusions(); // 右左折交差点のスタブ道路上には植えない
  const items = [];
  const scrubItems = [];
  const treeKeys = new Set();
  const scrubKeys = new Set();
  const addTree = (x, z) => {
    const key = `${x.toFixed(2)}:${z.toFixed(2)}`;
    if (treeKeys.has(key)) return false;
    treeKeys.add(key);
    items.push([x, z]);
    return true;
  };
  const addScrub = (x, z) => {
    const key = `${x.toFixed(2)}:${z.toFixed(2)}`;
    if (treeKeys.has(key) || scrubKeys.has(key)) return false;
    scrubKeys.add(key);
    scrubItems.push([x, z]);
    return true;
  };
  const isValidTreePos = (x, z) => {
    if (turnZones.some((e) => (x - e.x) ** 2 + (z - e.z) ** 2 < e.r * e.r))
      return false;
    const { s: ts, lateral: tlat } = path.closestS([x, z]);
    const bounds = driveBoundsAt(ts);
    return tlat < -bounds.left - 1.5 || tlat > bounds.right + 1.5;
  };

  // OSM green areas remain visible even when the selected PLATEAU vegetation
  // layer is empty. In particular, these polygons form the islands and
  // planted edges of station rotaries.
  const greenPositions = [];
  const greenIndices = [];
  const greenYAt = (x, z) => terrainHeightAtWorld(x, z) + 0.08;
  const addGreenTriangle = (a, b, c, depth = 0) => {
    const ya = greenYAt(a[0], a[1]);
    const yb = greenYAt(b[0], b[1]);
    const yc = greenYAt(c[0], c[1]);
    const maxEdge = Math.max(
      Math.hypot(b[0] - a[0], b[1] - a[1]),
      Math.hypot(c[0] - b[0], c[1] - b[1]),
      Math.hypot(a[0] - c[0], a[1] - c[1]),
    );
    const center = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3];
    const planarY = (ya + yb + yc) / 3;
    const targetY = greenYAt(center[0], center[1]);
    if (depth < 5 && (maxEdge > 20 || Math.abs(targetY - planarY) > 0.015)) {
      const ab = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const bc = [(b[0] + c[0]) / 2, (b[1] + c[1]) / 2];
      const ca = [(c[0] + a[0]) / 2, (c[1] + a[1]) / 2];
      addGreenTriangle(a, ab, ca, depth + 1);
      addGreenTriangle(ab, b, bc, depth + 1);
      addGreenTriangle(ca, bc, c, depth + 1);
      addGreenTriangle(ab, bc, ca, depth + 1);
      return;
    }
    const base = greenPositions.length / 3;
    greenPositions.push(a[0], ya, a[1], b[0], yb, b[1], c[0], yc, c[1]);
    greenIndices.push(base, base + 1, base + 2);
  };
  for (const area of world.osmVegetation?.greenAreas ?? []) {
    const polygon = cleanPolygon(area.polygon);
    if (!polygon) continue;
    const faces = THREE.ShapeUtils.triangulateShape(
      polygon.map(([x, z]) => new THREE.Vector2(x, z)),
      [],
    );
    for (const face of faces) {
      addGreenTriangle(polygon[face[0]], polygon[face[1]], polygon[face[2]]);
    }
  }
  if (greenIndices.length) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(greenPositions, 3));
    geometry.setIndex(greenIndices);
    geometry.computeVertexNormals();
    const green = new THREE.Mesh(
      geometry,
      mat(0x739660, {
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      }),
    );
    green.name = "osm-planted-green-areas";
    g.add(green);
  }

  // Exact OSM tree nodes, tree rows, woodland polygons, and scrub polygons.
  // Point trees are placed at their mapped coordinates; areas are sampled only
  // inside the mapped polygon so they do not become generic roadside scatter.
  if (world.osmVegetation) {
    for (const tree of world.osmVegetation.trees ?? []) {
      if (tree.point?.length >= 2 && isValidTreePos(tree.point[0], tree.point[1]))
        addTree(tree.point[0], tree.point[1]);
    }
    let areaSeed = 24001;
    for (const areaData of world.osmVegetation.treeAreas ?? []) {
      const polygon = cleanPolygon(areaData.polygon);
      if (!polygon) continue;
      const bounds = polygon.reduce(
        (acc, [x, z]) => ({
          minX: Math.min(acc.minX, x),
          maxX: Math.max(acc.maxX, x),
          minZ: Math.min(acc.minZ, z),
          maxZ: Math.max(acc.maxZ, z),
        }),
        { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity },
      );
      const isScrub = areaData.kind === "scrub";
      const count = Math.min(
        4000,
        Math.floor(polygonArea(polygon) / (isScrub ? SCRUB_AREA_M2 : FOREST_TREE_AREA_M2)),
      );
      if (count < 1) continue;
      let seed = areaSeed++;
      const random = () => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed / 0x7fffffff;
      };
      let placed = 0;
      for (let attempt = 0; attempt < count * 12 && placed < count; attempt++) {
        const x = bounds.minX + random() * (bounds.maxX - bounds.minX);
        const z = bounds.minZ + random() * (bounds.maxZ - bounds.minZ);
        if (pointInPolygon(x, z, polygon) && isValidTreePos(x, z)) {
          if ((isScrub ? addScrub : addTree)(x, z)) placed++;
        }
      }
    }
    for (const row of world.osmVegetation.treeRows ?? []) {
      const points = row.points ?? row;
      for (let i = 0; i < points.length - 1; i++) {
        const a = points[i];
        const b = points[i + 1];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const count = Math.max(1, Math.floor(len / 7));
        for (let j = 0; j <= count; j++) {
          const t = j / count;
          const x = a[0] + (b[0] - a[0]) * t;
          const z = a[1] + (b[1] - a[1]) * t;
          if (isValidTreePos(x, z)) addTree(x, z);
        }
      }
    }
  }

  const bridgeRanges = [
    ...(world.bridges ?? []).map((b) => ({ from: b.s - (b.length ?? 0) / 2 - 4, to: b.s + (b.length ?? 0) / 2 + 4 })),
    ...(world.elevations ?? [])
      .filter((e) => e.profile === "flat-deck" || Number(e.height) > 0)
      .map((e) => ({ from: Number(e.from) - 4, to: Number(e.to) + 4 })),
  ];
  // ---- 地域定義公園(経路コリドー内の公園のみ樹木を配置し実測ポリゴン/OBBで建物を除外する) ----
  for (const park of defs.PARKS ?? []) {
    if (!park?.worldPos) continue;
    const { x: cx, z: cz } = park.worldPos;
    if (!isNearRouteCorridor(path, cx, cz, park.corridorRadiusM ?? 400)) continue;
    const halfW = park.halfW ?? 60;
    const halfD = park.halfD ?? 60;
    const margin = park.exclusionMarginM ?? 0;
    const osmArea = park.osmWayId != null
      ? (world.osmVegetation?.greenAreas ?? []).find((area) => String(area.id) === String(park.osmWayId))
      : null;
    const parkPolygon = cleanPolygon(park.polygon) ?? cleanPolygon(osmArea?.polygon);
    let seed = park.seed ?? 9001;
    const rndSeeded = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const treeCount = park.treeCount ?? 0;
    if (parkPolygon) {
      exclusions.push({ type: "polygon", polygon: parkPolygon, margin });
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const [px, pz] of parkPolygon) {
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (pz < minZ) minZ = pz;
        if (pz > maxZ) maxZ = pz;
      }
      let placed = 0;
      for (let attempt = 0; attempt < treeCount * 12 && placed < treeCount; attempt++) {
        const x = minX + rndSeeded() * (maxX - minX);
        const z = minZ + rndSeeded() * (maxZ - minZ);
        if (!pointInPolygon(x, z, parkPolygon)) continue;
        if (!isValidTreePos(x, z)) continue;
        if (addTree(x, z)) placed++;
      }
    } else {
      const rotationY = park.rotationY ?? 0;
      exclusions.push({ type: "obb", x: cx, z: cz, halfW: halfW + margin, halfD: halfD + margin, rotationY });
      const cosR = Math.cos(rotationY);
      const sinR = Math.sin(rotationY);
      for (let i = 0; i < treeCount; i++) {
        const lx = (rndSeeded() - 0.5) * 2 * halfW;
        const lz = (rndSeeded() - 0.5) * 2 * halfD;
        const x = cx + lx * cosR + lz * sinR;
        const z = cz - lx * sinR + lz * cosR;
        if (!isValidTreePos(x, z)) continue;
        addTree(x, z);
      }
    }
  }

  // 座標由来の決定的な擬似乱数(向き・大きさのばらつき)
  const rnd = (x, z, k) => {
    const v = Math.sin(x * 127.1 + z * 311.7 + k * 74.7) * 43758.5453;
    return v - Math.floor(v);
  };
  const buildPolyGrid = (polygons, cellSize = 80) => {
    const grid = new Map();
    const entries = [];
    for (const pts of polygons) {
      if (!pts || pts.length < 3) continue;
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const [x, z] of pts) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      const entry = { pts, minX, maxX, minZ, maxZ };
      entries.push(entry);
      const ix0 = Math.floor(minX / cellSize), ix1 = Math.floor(maxX / cellSize);
      const iz0 = Math.floor(minZ / cellSize), iz1 = Math.floor(maxZ / cellSize);
      for (let iz = iz0; iz <= iz1; iz++) {
        for (let ix = ix0; ix <= ix1; ix++) {
          const key = `${ix}:${iz}`;
          let bucket = grid.get(key);
          if (!bucket) { bucket = []; grid.set(key, bucket); }
          bucket.push(entry);
        }
      }
    }
    return {
      contains(x, z) {
        const bucket = grid.get(`${Math.floor(x / cellSize)}:${Math.floor(z / cellSize)}`);
        if (!bucket) return false;
        for (const e of bucket) {
          if (x >= e.minX && x <= e.maxX && z >= e.minZ && z <= e.maxZ && pointInPolygon(x, z, e.pts)) {
            return true;
          }
        }
        return false;
      },
    };
  };

  const greenGrid = buildPolyGrid((world.osmVegetation?.greenAreas ?? []).map((a) => cleanPolygon(a.polygon)));
  const waterGrid = buildPolyGrid((world.waterPolygons ?? []).map((w) => cleanPolygon(w.polygon)));

  Promise.all([loadTrees(), options?.roadSurfacesPromise ?? Promise.resolve(null)]).then(([lib, surfaces]) => {
    const roadGrid = buildPolyGrid(
      (surfaces?.roadFeatures ?? []).map((f) => cleanPolygon((f.polygon ?? []).map(([x, , z]) => [x, z]))),
    );
    const sidewalkGrid = buildPolyGrid(
      (surfaces?.sidewalkFeatures ?? []).map((f) => cleanPolygon((f.polygon ?? []).map(([x, , z]) => [x, z]))),
    );
    const isClearTreePlacement = (x, z) => {
      if (waterGrid.contains(x, z)) return false;
      const { s: ts, lateral: tlat } = path.closestS([x, z]);
      const bounds = driveBoundsAt(ts);
      if (bridgeRanges.some((r) => ts >= r.from && ts <= r.to) && Math.abs(tlat) < Math.max(bounds.left, bounds.right) + 5) {
        return false;
      }
      if (roadGrid.contains(x, z) && !greenGrid.contains(x, z)) return false;
      return true;
    };
    const placedTrees = items.filter(([x, z]) => isClearTreePlacement(x, z));
    const placedScrubs = scrubItems.filter(([x, z]) => isClearTreePlacement(x, z));

    // ---- 歩道ポリゴン実測に基づく並木区間（大宮通・九条通など） ----
    const stopAnchors = (world.drivingNetwork?.stops ?? []).map((st) => st.anchor).filter(Boolean);
    const intersections = world.intersections ?? [];
    const avenueTrees = [];
    for (const seg of defs.AVENUE_TREE_SEGMENTS ?? []) {
      if (!Array.isArray(seg?.fromPos) || !Array.isArray(seg?.toPos)) continue;
      const segDx = seg.toPos[0] - seg.fromPos[0];
      const segDz = seg.toPos[1] - seg.fromPos[1];
      const segLen = Math.hypot(segDx, segDz);
      if (segLen < 1) continue;
      const segUx = segDx / segLen;
      const segUz = segDz / segLen;
      const corridorRadiusM = seg.corridorRadiusM ?? 40;
      const a = path.closestS(seg.fromPos);
      const b = path.closestS(seg.toPos);
      if (a.dist > corridorRadiusM || b.dist > corridorRadiusM) continue;
      const sStart = Math.min(a.s, b.s);
      const sEnd = Math.max(a.s, b.s);
      const stepM = seg.stepM ?? 16;
      const searchMinM = seg.searchMinM ?? 9;
      const searchMaxM = seg.searchMaxM ?? 18;
      const sides = seg.sides ?? [-1, 1];
      const avoidPoints = seg.avoidPoints ?? [];

      for (let s = sStart; s <= sEnd; s += stepM) {
        if (intersections.some((ix) => Math.abs(s - ix.s) < 9)) continue;
        const [px, pz] = path.getPoint(s);
        const [tx, tz] = path.getTangent(s);
        const dirSign = tx * segUx + tz * segUz < 0 ? -1 : 1;
        const nx = -tz * dirSign;
        const nz = tx * dirSign;
        for (const side of sides) {
          const hits = [];
          for (let d = searchMinM; d <= searchMaxM; d += 0.5) {
            if (sidewalkGrid.contains(px + nx * side * d, pz + nz * side * d)) {
              hits.push(d);
            }
          }
          if (!hits.length) continue;
          const dMid = (hits[0] + hits.at(-1)) * 0.5;
          const x = px + nx * side * dMid;
          const z = pz + nz * side * dMid;
          if (turnZones.some((e) => (x - e.x) ** 2 + (z - e.z) ** 2 < e.r * e.r)) continue;
          if (waterGrid.contains(x, z)) continue;
          if (avoidPoints.some(([ax, az, r]) => (x - ax) ** 2 + (z - az) ** 2 < r * r)) continue;
          if (stopAnchors.some((sa) => (x - sa.x) ** 2 + (z - sa.z) ** 2 < 64)) continue;
          if (placedTrees.some(([tx0, tz0]) => (x - tx0) ** 2 + (z - tz0) ** 2 < 49)) continue;
          if (avenueTrees.some(([tx0, tz0]) => (x - tx0) ** 2 + (z - tz0) ** 2 < 49)) continue;
          avenueTrees.push([x, z]);
        }
      }
    }

    const dummy = new THREE.Object3D();
    const tint = new THREE.Color();
    const addInstancedAsset = (assetName, positions, {
      scaleMin,
      scaleSpan,
      vScaleMin,
      vScaleSpan,
      tiltRad,
      foliageName = null,
    }) => {
      const root = lib.getObjectByName(assetName);
      if (!root || !positions.length) return;
      let radius = 0, height = 0;
      root.traverse(part => {
        if (!part.isMesh) return;
        const pos = part.geometry.attributes.position;
        for (let i = 0; i < pos.count; i++) {
          radius = Math.max(radius, Math.hypot(pos.getX(i), pos.getZ(i)));
          height = Math.max(height, Math.abs(pos.getY(i)));
        }
      });
      const plants = [];
      for (const [x, z] of positions) {
        const scale = scaleMin + rnd(x, z, 2) * scaleSpan;
        const vertical = scale * (vScaleMin + rnd(x, z, 8) * vScaleSpan);
        const lean = height * vertical * Math.sin(2 * tiltRad);
        const clearance = treeClearance(options.drivePath, x, z, radius * scale + lean);
        // Keep the trunk and crown together when pruning a narrow roadside
        // tree. Omit a planting if even a slender crown would block the lane.
        const horizontal = Math.min(scale, (clearance - lean - 0.4) / radius);
        if (horizontal < scale * 0.4) continue;
        dummy.position.set(x, terrainHeightAtWorld(x, z), z);
        dummy.rotation.set(
          (rnd(x, z, 3) - 0.5) * tiltRad * 2,
          rnd(x, z, 1) * Math.PI * 2,
          (rnd(x, z, 5) - 0.5) * tiltRad * 2,
        );
        dummy.scale.set(horizontal, vertical, horizontal);
        dummy.updateMatrix();
        plants.push({ x, z, matrix: dummy.matrix.clone() });
      }
      if (!plants.length) return;
      const TREE_CHUNK_SIZE = 400;
      const chunks = new Map();
      for (const plant of plants) {
        const key = `${Math.floor(plant.x / TREE_CHUNK_SIZE)},${Math.floor(plant.z / TREE_CHUNK_SIZE)}`;
        let list = chunks.get(key);
        if (!list) {
          list = [];
          chunks.set(key, list);
        }
        list.push(plant);
      }
      root.traverse((part) => {
        if (!part.isMesh) return;
        const isFoliage = part.name.includes("Foliage") || part.material?.name?.includes("Foliage");
        for (const cellPlants of chunks.values()) {
          const inst = new THREE.InstancedMesh(part.geometry, part.material, cellPlants.length);
          if (isFoliage && foliageName) inst.name = foliageName;
          cellPlants.forEach(({ x, z, matrix }, i) => {
            inst.setMatrixAt(i, matrix);
            if (isFoliage) {
              const shade = 0.82 + rnd(x, z, 9) * 0.26;
              tint.setRGB(
                shade * (0.93 + rnd(x, z, 10) * 0.12),
                shade * (0.98 + rnd(x, z, 12) * 0.08),
                shade * (0.88 + rnd(x, z, 13) * 0.12),
              );
              inst.setColorAt(i, tint);
            }
          });
          inst.instanceMatrix.needsUpdate = true;
          if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
          inst.computeBoundingSphere();
          g.add(inst);
          options.collisions?.addStaticObject(inst);
        }
      });
    };

    const speciesBuckets = {
      TreeKeyaki: [],
      TreeKusunoki: [],
      TreeGinkgo: [],
      TreeCedar: [],
    };
    for (const pos of placedTrees) {
      const pick = rnd(pos[0], pos[1], 11);
      const name = pick < 0.34
        ? "TreeKeyaki"
        : pick < 0.64
          ? "TreeKusunoki"
          : pick < 0.85
            ? "TreeGinkgo"
            : "TreeCedar";
      speciesBuckets[name].push(pos);
    }
    for (const [name, own] of Object.entries(speciesBuckets)) {
      addInstancedAsset(name, own, {
        scaleMin: 0.82,
        scaleSpan: 0.40,
        vScaleMin: 0.94,
        vScaleSpan: 0.14,
        tiltRad: 0.03,
      });
    }

    const avenueBuckets = {
      TreeKeyaki: [],
      TreeGinkgo: [],
      TreeKusunoki: [],
    };
    for (const pos of avenueTrees) {
      const pick = rnd(pos[0], pos[1], 15);
      const name = pick < 0.50
        ? "TreeKeyaki"
        : pick < 0.80
          ? "TreeGinkgo"
          : "TreeKusunoki";
      avenueBuckets[name].push(pos);
    }
    for (const [name, own] of Object.entries(avenueBuckets)) {
      addInstancedAsset(name, own, {
        scaleMin: 0.78,
        scaleSpan: 0.24,
        vScaleMin: 0.94,
        vScaleSpan: 0.12,
        tiltRad: 0.025,
      });
    }

    // OSM natural=scrub は地表近くの低木群として Shrub アセットをインスタンス描画する。
    addInstancedAsset("Shrub", placedScrubs, {
      scaleMin: 0.95,
      scaleSpan: 0.60,
      vScaleMin: 0.88,
      vScaleSpan: 0.24,
      tiltRad: 0.06,
      foliageName: "osm-scrub-stands",
    });
  });

  return exclusions;
}
