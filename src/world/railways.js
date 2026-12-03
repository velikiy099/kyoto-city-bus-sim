import * as THREE from "three";
import { terrainHeightAtWorld } from "./declarative/continuousTerrain.js";
import { makeCar, makeTruck } from "./traffic/vehicleModels.js";
import { isNearRouteCorridor } from "../route/corridor.js";
import { CFG } from "../config.js";

const DEFAULT_RAILWAY_DEFS = {
  CONVENTIONAL_UNDERPASS: { trackCountDefault: 6, trackSpacingM: 3.2, approachDefaultM: 52, deckHalfDefaultM: 7.2 },
  SHINKANSEN_VIADUCT: { deckY: 8.2, pierRowsM: [-70, -35, 0, 35, 70] },
  EXPRESSWAY_VIADUCT: { deckY: 7.0, pierRowsDefaultM: [-75, 75], variantRules: [] },
  OSM_EXPRESSWAY_DEFAULTS: {
    soffitOffset: 4.8,
    deckTopOffset: 6.1,
    barrierHeight: 3.15,
    medianWallHeight: 0.85,
    embankmentFlareM: 4.8,
  },
  ELEVATED_RAILWAY_DEFAULTS: {
    soffitOffset: 6.8,
    deckTopOffset: 8.1,
    parapetHeight: 1.35,
    pierStepM: 24,
    catenaryStepM: 36,
  },
};

const mat = (color, opts = {}) =>
  new THREE.MeshLambertMaterial({ color, ...opts });

function at(path, s) {
  const [x, z] = path.getPoint(Math.max(0, Math.min(path.length - 0.1, s)));
  return { x, z };
}

function addRailPair(group, trackOffset, railY, railLength, railGauge = 1.35) {
  const sleeper = new THREE.Mesh(
    new THREE.BoxGeometry(2.7, 0.08, railLength),
    mat(0x5b4a3c),
  );
  sleeper.position.set(trackOffset, railY - 0.06, 0);
  group.add(sleeper);
  for (const side of [-1, 1]) {
    const rail = new THREE.Mesh(
      new THREE.BoxGeometry(0.12, 0.12, railLength),
      mat(0xcbd0d5),
    );
    rail.position.set(trackOffset + (side * railGauge) / 2, railY, 0);
    group.add(rail);
  }
}

function addDeckRails(group, width, y, length) {
  for (const side of [-1, 1]) {
    const parapet = new THREE.Mesh(
      new THREE.BoxGeometry(0.55, 1.1, length),
      mat(0xbec5c9),
    );
    parapet.position.set(side * (width / 2 - 0.3), y, 0);
    group.add(parapet);
  }
}

const OVERPASS_PARAPET_HEIGHT = 1.0;
const OVERPASS_PARAPET_WIDTH = 0.3;
const OVERPASS_PARAPET_SEGMENT = 4;

/** 跨線橋の橋面端に、約1m高コンクリート欄干だけを置く。 */
function addOverpassParapets(scene, path, fromS, toS, deckHalf, elevationAt, gradeAt, drivePath) {
  const material = mat(0xbfc4c7);
  for (const side of [-1, 1]) {
    for (let s = fromS; s < toS; s += OVERPASS_PARAPET_SEGMENT) {
      const nextS = Math.min(toS, s + OVERPASS_PARAPET_SEGMENT);
      const midS = (s + nextS) / 2;
      const [x, z] = path.getPoint(midS);
      const [tx, tz] = path.getTangent(midS);
      const nx = -tz;
      const nz = tx;
      // Leave the entrance/exit open where the through lane merges sideways
      // onto the deck. Include the body overhang when approaching at an angle.
      if (drivePath) {
        const [px, pz] = drivePath.getPoint(midS);
        const [fx, fz] = drivePath.getTangent(midS);
        const laneOffset = side * ((px - x) * nx + (pz - z) * nz);
        const across = side * (fx * nx + fz * nz);
        const swing = Math.max(across * (CFG.bus.length - CFG.bus.rearOverhang), -across * CFG.bus.rearOverhang);
        if (laneOffset + swing + CFG.bus.width / 2 + 0.5 > deckHalf) continue;
      }
      const offset = side * (deckHalf + OVERPASS_PARAPET_WIDTH / 2);
      const parapet = new THREE.Mesh(
        new THREE.BoxGeometry(
          OVERPASS_PARAPET_WIDTH,
          OVERPASS_PARAPET_HEIGHT,
          Math.max(0.5, nextS - s + 0.08),
        ),
        material,
      );
      parapet.position.set(
        x + nx * offset,
        elevationAt(midS) + OVERPASS_PARAPET_HEIGHT / 2,
        z + nz * offset,
      );
      parapet.rotation.order = "YXZ";
      parapet.rotation.y = Math.atan2(tx, tz);
      parapet.rotation.x = -Math.atan(gradeAt(midS));
      parapet.name = "overpass-parapet";
      scene.add(parapet);
    }
  }
}

/** Build a terrain-conforming surface railway yard from an OSM envelope and track polylines. */
function buildSurfaceRailYard(scene, spec, routePath) {
  const envelope = spec.envelope ?? [];
  if (envelope.length < 2) return false;
  const anchor = spec.corridorAnchor ?? [envelope[0][0], (envelope[0][1] + envelope[0][2]) / 2];
  if (!isNearRouteCorridor(routePath, anchor[0], anchor[1], spec.corridorRadiusM ?? 450)) {
    return false;
  }

  // Resample envelope along X at <= 6m intervals so ballast closely follows continuous terrain.
  const rows = [envelope[0]];
  for (let i = 1; i < envelope.length; i++) {
    const a = envelope[i - 1];
    const b = envelope[i];
    const steps = Math.max(1, Math.ceil(Math.abs(b[0] - a[0]) / 6));
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      rows.push([
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
      ]);
    }
  }

  const group = new THREE.Group();
  group.name = `surface-rail-yard:${spec.id ?? "yard"}`;

  // Subdivided ballast bed following terrain triangles without burial or Z-fighting.
  const zSteps = 6;
  const cols = zSteps + 1;
  const ballastPos = [];
  const ballastIdx = [];
  for (let i = 0; i < rows.length; i++) {
    const [x, zN, zS] = rows[i];
    for (let j = 0; j < cols; j++) {
      const z = zN + ((zS - zN) * j) / zSteps;
      ballastPos.push(x, terrainHeightAtWorld(x, z) + 0.16, z);
    }
  }
  for (let i = 0; i < rows.length - 1; i++) {
    for (let j = 0; j < zSteps; j++) {
      const a = i * cols + j;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      ballastIdx.push(a, c, b, b, c, d);
    }
  }
  const ballastGeo = new THREE.BufferGeometry();
  ballastGeo.setAttribute("position", new THREE.Float32BufferAttribute(ballastPos, 3));
  ballastGeo.setIndex(ballastIdx);
  ballastGeo.computeVertexNormals();
  const ballastMesh = new THREE.Mesh(
    ballastGeo,
    mat(0x635f59, { side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }),
  );
  ballastMesh.name = `${group.name}:ballast`;
  ballastMesh.userData.driveSurface = true;
  group.add(ballastMesh);

  // Terrain-conforming sleepers and 1067mm rails for each OSM track polyline.
  const sleeperMat = mat(0x4e463d, { side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  const railMat = mat(0xcbd0d5, { side: THREE.DoubleSide });
  const gaugeHalf = 1.067 / 2;
  const tracks = spec.tracks ?? [];
  for (let ti = 0; ti < tracks.length; ti++) {
    const raw = tracks[ti];
    if (!raw || raw.length < 2) continue;
    const pts = resample2d(raw, 6);
    const frames = pts.map((pt, i) => {
      const prev = pts[Math.max(0, i - 1)];
      const next = pts[Math.min(pts.length - 1, i + 1)];
      const dx = next[0] - prev[0];
      const dz = next[1] - prev[1];
      const len = Math.hypot(dx, dz) || 1;
      return {
        x: pt[0],
        z: pt[1],
        nx: -dz / len,
        nz: dx / len,
        gy: terrainHeightAtWorld(pt[0], pt[1]),
      };
    });
    const addTrackRibbon = (latCenter, halfSpan, yOffset, material, suffix) => {
      addRibbonMesh(
        group,
        frames.map((f) => [
          [f.x + f.nx * (latCenter + halfSpan), f.gy + yOffset, f.z + f.nz * (latCenter + halfSpan)],
          [f.x + f.nx * (latCenter - halfSpan), f.gy + yOffset, f.z + f.nz * (latCenter - halfSpan)],
        ]),
        material,
        `${group.name}:track:${ti}:${suffix}`,
        true,
      );
    };
    addTrackRibbon(0, 1.05, 0.22, sleeperMat, "sleeper");
    addTrackRibbon(-gaugeHalf, 0.06, 0.28, railMat, "railL");
    addTrackRibbon(gaugeHalf, 0.06, 0.28, railMat, "railR");
  }

  // North & South concrete yard boundary walls (cleared around overpass & side roads).
  const wallMat = mat(0x8c9295, { side: THREE.DoubleSide });
  const clearZones = spec.wallClearZones ?? [];
  const isClearedX = (x) => clearZones.some((z) => x >= z.xMin && x <= z.xMax);
  for (const [edgeIdx, label] of [[1, "N"], [2, "S"]]) {
    let run = [];
    const flush = () => {
      if (run.length >= 2) {
        addRibbonMesh(
          group,
          run.map(([x, z]) => {
            const gy = terrainHeightAtWorld(x, z);
            return [[x, gy + 1.25, z], [x, gy - 0.1, z]];
          }),
          wallMat,
          `${group.name}:wall:${label}`,
        );
      }
      run = [];
    };
    for (const row of rows) {
      if (isClearedX(row[0])) flush();
      else run.push([row[0], row[edgeIdx]]);
    }
    flush();
  }

  scene.add(group);
  return true;
}

function buildConventionalUnderpass(scene, path, spec, ctx, skipBed = false) {
  if (!skipBed) {
    const p = at(path, spec.s);
    const length = spec.length ?? 180;
    const width = spec.width ?? 28;
    const tx = Math.sin(spec.heading);
    const tz = Math.cos(spec.heading);
    const nx = -tz;
    const nz = tx;
    const g = new THREE.Group();
    g.name = "conventional-underpass-fallback";

    const steps = Math.max(4, Math.ceil(length / 6));
    const bedRows = [];
    for (let i = 0; i <= steps; i++) {
      const along = -length / 2 + (length * i) / steps;
      const cx = p.x + tx * along;
      const cz = p.z + tz * along;
      const gy = terrainHeightAtWorld(cx, cz);
      bedRows.push([
        [cx + nx * (width / 2), gy + 0.16, cz + nz * (width / 2)],
        [cx - nx * (width / 2), gy + 0.16, cz - nz * (width / 2)],
      ]);
    }
    addRibbonMesh(
      g,
      bedRows,
      mat(0x635f59, { side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }),
      "conventional-underpass:ballast",
      true,
    );

    const defs = ctx.defs.CONVENTIONAL_UNDERPASS;
    const trackCount = spec.trackCount ?? defs.trackCountDefault;
    const spacing = defs.trackSpacingM;
    const first = -((trackCount - 1) * spacing) / 2;
    const sleeperMat = mat(0x5b4a3c, { side: THREE.DoubleSide });
    const railMat = mat(0xcbd0d5, { side: THREE.DoubleSide });
    for (let ti = 0; ti < trackCount; ti++) {
      const off = first + ti * spacing;
      const addStrip = (lat, halfSpan, yOff, material, suffix) => {
        const rows = [];
        for (let i = 0; i <= steps; i++) {
          const along = -(length - 8) / 2 + ((length - 8) * i) / steps;
          const cx = p.x + tx * along + nx * (off + lat);
          const cz = p.z + tz * along + nz * (off + lat);
          const gy = terrainHeightAtWorld(cx, cz);
          rows.push([
            [cx + nx * halfSpan, gy + yOff, cz + nz * halfSpan],
            [cx - nx * halfSpan, gy + yOff, cz - nz * halfSpan],
          ]);
        }
        addRibbonMesh(g, rows, material, `conventional-underpass:${ti}:${suffix}`, true);
      };
      addStrip(0, 1.1, 0.22, sleeperMat, "sleeper");
      addStrip(-0.675, 0.06, 0.28, railMat, "railL");
      addStrip(0.675, 0.06, 0.28, railMat, "railR");
    }
    scene.add(g);
  }

  const defs = ctx.defs.CONVENTIONAL_UNDERPASS;
  const railFrom = spec.fromS ?? spec.s - 30;
  const railTo = spec.toS ?? spec.s + 30;
  const sFrom = spec.bridgeFromS ?? railFrom;
  const sTo = spec.bridgeToS ?? railTo;
  const aIn = spec.approachIn ?? defs.approachDefaultM;
  const aOut = spec.approachOut ?? defs.approachDefaultM;
  const deckHalf = spec.deckHalf ?? defs.deckHalfDefaultM;
  addOverpassParapets(scene, path, sFrom - aIn, sTo + aOut, deckHalf, ctx.elevationAt, ctx.gradeAt, ctx.drivePath);
}

function buildShinkansenViaduct(scene, path, spec, ctx) {
  const p = at(path, spec.s);
  const g = new THREE.Group();
  g.position.set(p.x, terrainHeightAtWorld(p.x, p.z), p.z);
  g.rotation.y = spec.heading;

  const length = spec.length ?? 190;
  const width = spec.width ?? 16;
  const defs = ctx.defs.SHINKANSEN_VIADUCT;
  const deckY = defs.deckY;
  const girder = new THREE.Mesh(
    new THREE.BoxGeometry(width, 1.05, length),
    mat(0xd7d9d6),
  );
  girder.position.y = deckY;
  g.add(girder);
  addDeckRails(g, width, deckY + 0.85, length);

  // 橋脚(道路上には立てない — 高架は線路が道路と直交して跨ぐ)
  const clearHalf = ctx.halfWidthAt(spec.s) + 4;
  for (const z of defs.pierRowsM) {
    if (Math.abs(z) < clearHalf) continue;
    const wx = p.x + Math.sin(spec.heading) * z;
    const wz = p.z + Math.cos(spec.heading) * z;
    const localGround = terrainHeightAtWorld(wx, wz) - g.position.y;
    const pierTop = deckY - 0.55;
    const pierHeight = Math.max(0.8, pierTop - localGround);
    const pier = new THREE.Mesh(
      new THREE.BoxGeometry(width * 0.55, pierHeight, 1.15),
      mat(0xb8b8b1),
    );
    pier.position.set(0, localGround + pierHeight / 2, z);
    g.add(pier);
  }

  for (const offset of [-2.7, 2.7])
    addRailPair(g, offset, deckY + 0.72, length - 10, 1.45);
  scene.add(g);
}

/** 高速道路の高架(片道3車線・中央分離帯)。経路と斜めに交差する一般的な立体交差。 */
function buildExpresswayViaduct(scene, path, spec, ctx) {
  const p = at(path, spec.s);
  const g = new THREE.Group();
  g.position.set(p.x, terrainHeightAtWorld(p.x, p.z), p.z);
  g.rotation.y = spec.heading;

  const length = spec.length ?? 210;
  const width = spec.width ?? 27;
  const expDefs = ctx.defs.EXPRESSWAY_VIADUCT;
  const deckY = expDefs.deckY;
  const girder = new THREE.Mesh(
    new THREE.BoxGeometry(width, 1.2, length),
    mat(0xaeb2ae),
  );
  girder.position.y = deckY;
  g.add(girder);
  const deckTop = deckY + 0.62;
  const surf = new THREE.Mesh(
    new THREE.BoxGeometry(width - 1.2, 0.14, length),
    mat(0x4a4f55),
  );
  surf.position.y = deckTop;
  surf.userData.driveSurface = true;
  g.add(surf);

  const lanesEachWay = spec.lanesEachWay ?? 3;
  const laneW = (width - 4) / (lanesEachWay * 2);
  for (let side of [-1, 1]) {
    for (let i = 1; i < lanesEachWay; i++) {
      const line = new THREE.Mesh(
        new THREE.BoxGeometry(0.15, 0.02, length - 6),
        mat(0xe8e8e8),
      );
      line.position.set(
        side * (laneW * i + (side < 0 ? 1 : 0.5)),
        deckTop + 0.08,
        0,
      );
      line.userData.driveSurface = true;
      g.add(line);
    }
  }
  const median = new THREE.Mesh(
    new THREE.BoxGeometry(1.6, 0.5, length),
    mat(0x8a9080),
  );
  median.position.y = deckTop + 0.25;
  g.add(median);
  for (const side of [-1, 1]) {
    const parapet = new THREE.Mesh(
      new THREE.BoxGeometry(0.4, 1.05, length),
      mat(0xc4c8c4),
    );
    parapet.position.set(side * (width / 2 - 0.2), deckTop + 0.5, 0);
    g.add(parapet);
  }

  const matchedRule = (expDefs.variantRules ?? []).find(
    (rule) => rule.nameIncludes && spec.name?.includes(rule.nameIncludes),
  );

  const addFenceLine = (z, span, height = 2.2) => {
    const fenceMat = mat(0xb9bfbd, { transparent: true, opacity: 0.78 });
    const postMat = mat(0x737a78);
    const postStep = 5;
    for (let x = -span / 2; x <= span / 2 + 0.1; x += postStep) {
      const post = new THREE.Mesh(
        new THREE.BoxGeometry(0.12, height, 0.12),
        postMat,
      );
      post.position.set(x, height / 2, z);
      g.add(post);
    }
    const panel = new THREE.Mesh(
      new THREE.BoxGeometry(span, height - 0.2, 0.06),
      fenceMat,
    );
    panel.position.set(0, height / 2, z);
    g.add(panel);
    for (const y of [0.75, height - 0.35]) {
      const rail = new THREE.Mesh(
        new THREE.BoxGeometry(span, 0.08, 0.08),
        postMat,
      );
      rail.position.set(0, y, z);
      g.add(rail);
    }
  };

  if (matchedRule?.roadsideFences) {
    const routeClear = ctx.halfWidthAt(spec.s) + 1.2;
    const fenceZ = routeClear + 1.0;
    addFenceLine(-fenceZ, width - 2.0, 2.4);
    addFenceLine(fenceZ, width - 2.0, 2.4);
  }

  if (matchedRule?.riverWall) {
    const riverSide = spec.riverSide ?? -1;
    const wall = new THREE.Mesh(
      new THREE.BoxGeometry(0.45, 1.8, length - 12),
      mat(0x9da39f),
    );
    wall.position.set(riverSide * (width / 2 - 0.7), 0.9, 0);
    g.add(wall);
  }

  // 橋脚は横長の板ではなく、道路・水面を避けた細い柱として配置する。
  const clearHalf = ctx.halfWidthAt(spec.s) + 5;
  const riverZones = ctx.bridges.map((br) => {
    const b = at(path, br.s);
    return { x: b.x, z: b.z, r: Math.max(18, br.length * 0.85) / 2 + 24 };
  });
  const pierRows = spec.pierRows ?? matchedRule?.pierRowsM ?? expDefs.pierRowsDefaultM;
  const pierX = Math.min(
    width / 2 - 1.5,
    Math.max(clearHalf + 1, width * 0.38),
  );
  const pierXs = spec.pierXs ?? [-pierX, pierX];
  for (const z of pierRows) {
    for (const x of pierXs) {
      if (Math.abs(x) < clearHalf) continue;
      const wx = p.x + Math.cos(spec.heading) * x + Math.sin(spec.heading) * z;
      const wz = p.z - Math.sin(spec.heading) * x + Math.cos(spec.heading) * z;
      if (
        riverZones.some(
          (rz) => (wx - rz.x) ** 2 + (wz - rz.z) ** 2 < rz.r * rz.r,
        )
      )
        continue;
      const localGround = terrainHeightAtWorld(wx, wz) - g.position.y;
      const pierTop = deckY - 0.6;
      const pierHeight = Math.max(0.8, pierTop - localGround);
      const pier = new THREE.Mesh(
        new THREE.BoxGeometry(1.8, pierHeight, 1.8),
        mat(0x9c9f9c),
      );
      pier.position.set(x, localGround + pierHeight / 2, z);
      g.add(pier);
    }
  }
  scene.add(g);
}

/** Render an OSM motorway way as a 3D box-girder viaduct with sound barriers,
 * cleared portal piers, and overhead traffic (matching Meishin Expressway).
 */
function resample2d(points, maxStep = 6) {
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
}

function addRibbonMesh(scene, rows, material, name, driveSurface = false) {
  if (rows.length < 2) return null;
  const positions = [];
  const indices = [];
  for (const [l, r] of rows) positions.push(l[0], l[1], l[2], r[0], r[1], r[2]);
  for (let i = 0; i < rows.length - 1; i++) {
    const a = i * 2, b = a + 1, c = a + 2, d = a + 3;
    indices.push(a, c, b, b, c, d);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  const mesh = new THREE.Mesh(geo, material);
  mesh.name = name;
  mesh.userData.driveSurface = driveSurface;
  scene.add(mesh);
  return mesh;
}

/** Stitch connected same-direction motorway ways into continuous carriageways. */
function stitchExpresswayWays(specs) {
  const valid = (specs ?? []).filter((s) => (s.points?.length ?? 0) >= 2);
  const used = new Set();
  const chains = [];
  const dist2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;

  for (let i = 0; i < valid.length; i++) {
    if (used.has(i)) continue;
    used.add(i);
    const segs = [valid[i]];
    let changed = true;
    while (changed) {
      changed = false;
      const headPt = segs[0].points[0];
      const tailPt = segs[segs.length - 1].points[segs[segs.length - 1].points.length - 1];
      for (let j = 0; j < valid.length; j++) {
        if (used.has(j)) continue;
        const cand = valid[j];
        if (dist2(cand.points[0], tailPt) < 2.25) {
          segs.push(cand);
          used.add(j);
          changed = true;
          break;
        }
        if (dist2(cand.points[cand.points.length - 1], headPt) < 2.25) {
          segs.unshift(cand);
          used.add(j);
          changed = true;
          break;
        }
      }
    }
    chains.push(segs);
  }
  return chains;
}

function addStripedClearanceBeam(group, pA, pB, yBottom, height, depth, name) {
  const dx = pB[0] - pA[0];
  const dz = pB[1] - pA[1];
  const totalLen = Math.hypot(dx, dz);
  if (totalLen < 1) return;
  const stripeLen = 0.85;
  const count = Math.max(2, Math.round(totalLen / stripeLen));
  const step = totalLen / count;
  const yaw = Math.atan2(dx, dz);
  const yellowMat = mat(0xf2c230);
  const blackMat = mat(0x202224);
  const geo = new THREE.BoxGeometry(depth, height, step + 0.02);
  for (let i = 0; i < count; i++) {
    const t = (i + 0.5) / count;
    const mesh = new THREE.Mesh(geo, i % 2 === 0 ? yellowMat : blackMat);
    mesh.position.set(pA[0] + dx * t, yBottom + height / 2, pA[1] + dz * t);
    mesh.rotation.y = yaw;
    mesh.name = name;
    group.add(mesh);
  }
}

function buildOsmExpressways(scene, specs, routePath, ctx) {
  const chains = stitchExpresswayWays(specs);
  if (!chains.length) return [];

  const expDefs = ctx.defs?.OSM_EXPRESSWAY_DEFAULTS ?? DEFAULT_RAILWAY_DEFS.OSM_EXPRESSWAY_DEFAULTS;
  const soffitOffset = Number(expDefs.soffitOffset ?? 4.8);
  const deckTopOffset = Number(expDefs.deckTopOffset ?? 6.1);
  const barrierHeight = Number(expDefs.barrierHeight ?? 3.15);
  const medianWallHeight = Number(expDefs.medianWallHeight ?? 0.85);
  const embankmentFlareM = Number(expDefs.embankmentFlareM ?? 4.8);
  const deckThickness = deckTopOffset - soffitOffset;

  const halfWidthAt = ctx.halfWidthAt ?? (() => 4);
  const driveBoundsAt = ctx.driveBoundsAt ?? ((s) => ({ left: halfWidthAt(s), right: halfWidthAt(s) }));
  const drivePath = ctx.drivePath;

  const roadClearCheck = (px, pz, extraPad = 3.2) => {
    for (const p of [routePath, drivePath]) {
      const pr = p?.closestS?.([px, pz]);
      if (!pr) continue;
      const db = driveBoundsAt(pr.s);
      const sideBound = pr.lateral < 0 ? db.left : db.right;
      const minClear = Math.max(halfWidthAt(pr.s), sideBound) + extraPad;
      if (pr.dist < minClear) return true;
    }
    return false;
  };

  const riverZones = (ctx.bridges ?? []).map((br) => {
    const b = at(routePath, br.s);
    return { x: b.x, z: b.z, r: Math.max(18, br.length * 0.85) / 2 + 24 };
  });

  // Shared materials
  const asphaltMat = mat(0x454a50, { side: THREE.DoubleSide });
  const soffitMat = mat(0xb5b9b6, { side: THREE.DoubleSide });
  const concreteMat = mat(0xc2c6c2, { side: THREE.DoubleSide });
  const beigePanelMat = mat(0xd9d5c8, { side: THREE.DoubleSide });
  const blueStripeMat = mat(0x285696, { side: THREE.DoubleSide });
  const hoodMat = mat(0xe4e0cc, { side: THREE.DoubleSide });
  const copingMat = mat(0x686e72, { side: THREE.DoubleSide });
  const medianCopingMat = mat(0x7d8285, { side: THREE.DoubleSide });
  const slopeGrassMat = mat(0x4f6d3b, { side: THREE.DoubleSide });
  const retainingMat = mat(0x9a9f9c, { side: THREE.DoubleSide });
  const abutmentMat = mat(0xc9cdc8);
  const abutmentCapMat = mat(0xaeb3af);
  const pierMat = mat(0x9a9f9c);
  const lineMat = mat(0xebeae4, { side: THREE.DoubleSide });

  const tracksOut = [];
  const crossingsSeen = new Map();

  for (let ci = 0; ci < chains.length; ci++) {
    const chain = chains[ci];
    const group = new THREE.Group();
    group.name = `osm-expressway:chain:${ci}`;

    // Build resampled frames while preserving each constituent way's bridge/width/lane metadata.
    const frames = [];
    for (let wi = 0; wi < chain.length; wi++) {
      const way = chain[wi];
      const pts = resample2d(way.points, 6);
      let wayLen = 0;
      for (let k = 1; k < way.points.length; k++) {
        wayLen += Math.hypot(way.points[k][0] - way.points[k - 1][0], way.points[k][1] - way.points[k - 1][1]);
      }
      const isBridgeRaw = way.bridge === true || Number(way.layer) > 0;
      const width = Math.max(4, Number(way.width) || 15);
      const lanes = Math.max(2, Number(way.lanes) || 3);
      const oneway = way.tags?.oneway === "yes";

      for (let pi = 0; pi < pts.length; pi++) {
        if (wi > 0 && pi === 0) continue;
        const [x, z] = pts[pi];
        // Short underpass opening on way 1138246437/1138246438 where layer=-1 road 1138246439 crosses.
        const isLocalCulvert = (way.id === 1138246437 || way.id === 1138246438) && x >= 98 && x <= 122;
        const isBridge = isBridgeRaw || isLocalCulvert;
        const effWayLen = isLocalCulvert ? 20 : wayLen;
        frames.push({
          x,
          z,
          isBridge,
          wayLen: effWayLen,
          wayId: way.id,
          width,
          lanes,
          oneway,
          outerHW: width / 2,
          innerHW: oneway ? Math.min(width / 2 - 1.5, Math.max(lanes * 1.65, 4.2)) : width / 2,
          rawGy: terrainHeightAtWorld(x, z),
        });
      }
    }
    if (frames.length < 2) continue;

    // Tangents, normals, and smoothed deck/soffit elevation (including lateral edge terrain).
    for (let i = 0; i < frames.length; i++) {
      const prev = frames[Math.max(0, i - 1)];
      const next = frames[Math.min(frames.length - 1, i + 1)];
      const dx = next.x - prev.x;
      const dz = next.z - prev.z;
      const len = Math.hypot(dx, dz) || 1;
      frames[i].tx = dx / len;
      frames[i].tz = dz / len;
      frames[i].nx = -dz / len;
      frames[i].nz = dx / len;
      const outGy = terrainHeightAtWorld(
        frames[i].x - frames[i].nx * frames[i].outerHW,
        frames[i].z - frames[i].nz * frames[i].outerHW,
      );
      const inGy = terrainHeightAtWorld(
        frames[i].x + frames[i].nx * frames[i].innerHW,
        frames[i].z + frames[i].nz * frames[i].innerHW,
      );
      frames[i].maxEdgeGy = Math.max(frames[i].rawGy, outGy, inGy);
    }
    for (let i = 0; i < frames.length; i++) {
      let sum = 0;
      let count = 0;
      for (let j = Math.max(0, i - 3); j <= Math.min(frames.length - 1, i + 3); j++) {
        sum += frames[j].maxEdgeGy;
        count++;
      }
      const baseGy = Math.max(frames[i].maxEdgeGy, sum / count);
      frames[i].baseGy = baseGy;
      frames[i].soffitY = baseGy + soffitOffset;
      frames[i].deckTopY = frames[i].soffitY + deckThickness;
    }

    // Continuous concrete box-girder deck, soffit, fascia webs, and barriers across entire chain.
    addRibbonMesh(
      group,
      frames.map((f) => [
        [f.x + f.nx * (f.innerHW - 0.35), f.deckTopY + 0.02, f.z + f.nz * (f.innerHW - 0.35)],
        [f.x - f.nx * (f.outerHW - 0.35), f.deckTopY + 0.02, f.z - f.nz * (f.outerHW - 0.35)],
      ]),
      asphaltMat,
      `${group.name}:top`,
      true,
    );
    addRibbonMesh(
      group,
      frames.map((f) => [
        [f.x - f.nx * (f.outerHW - 0.35), f.soffitY, f.z - f.nz * (f.outerHW - 0.35)],
        [f.x + f.nx * (f.innerHW - 0.35), f.soffitY, f.z + f.nz * (f.innerHW - 0.35)],
      ]),
      soffitMat,
      `${group.name}:soffit`,
    );

    // Outer (left of travel, side = -1) fascia + Street-View Meishin sound barrier
    addRibbonMesh(
      group,
      frames.map((f) => [
        [f.x - f.nx * f.outerHW, f.deckTopY, f.z - f.nz * f.outerHW],
        [f.x - f.nx * (f.outerHW - 0.35), f.soffitY, f.z - f.nz * (f.outerHW - 0.35)],
      ]),
      concreteMat,
      `${group.name}:fascia:outer`,
    );
    const ox = (f, inset = 0.14) => f.x - f.nx * (f.outerHW - inset);
    const oz = (f, inset = 0.14) => f.z - f.nz * (f.outerHW - inset);
    addRibbonMesh(group, frames.map((f) => [[ox(f), f.deckTopY, oz(f)], [ox(f), f.deckTopY + 0.55, oz(f)]]), concreteMat, `${group.name}:plinth:outer`);
    addRibbonMesh(group, frames.map((f) => [[ox(f), f.deckTopY + 0.55, oz(f)], [ox(f), f.deckTopY + 1.25, oz(f)]]), beigePanelMat, `${group.name}:panelLow:outer`);
    addRibbonMesh(group, frames.map((f) => [[ox(f), f.deckTopY + 1.25, oz(f)], [ox(f), f.deckTopY + 1.65, oz(f)]]), blueStripeMat, `${group.name}:stripe:outer`);
    addRibbonMesh(group, frames.map((f) => [[ox(f), f.deckTopY + 1.65, oz(f)], [ox(f), f.deckTopY + 2.30, oz(f)]]), beigePanelMat, `${group.name}:panelHigh:outer`);
    addRibbonMesh(group, frames.map((f) => [[ox(f, 0.14), f.deckTopY + 2.30, oz(f, 0.14)], [ox(f, 0.84), f.deckTopY + barrierHeight, oz(f, 0.84)]]), hoodMat, `${group.name}:hood:outer`);
    addRibbonMesh(group, frames.map((f) => [[ox(f, 0.84), f.deckTopY + barrierHeight, oz(f, 0.84)], [ox(f, 0.84), f.deckTopY + barrierHeight + 0.13, oz(f, 0.84)]]), copingMat, `${group.name}:coping:outer`);

    // Inner median (right of travel, side = +1) fascia + low concrete guard wall
    addRibbonMesh(
      group,
      frames.map((f) => [
        [f.x + f.nx * f.innerHW, f.deckTopY, f.z + f.nz * f.innerHW],
        [f.x + f.nx * (f.innerHW - 0.35), f.soffitY, f.z + f.nz * (f.innerHW - 0.35)],
      ]),
      concreteMat,
      `${group.name}:fascia:inner`,
    );
    const ix = (f) => f.x + f.nx * (f.innerHW - 0.14);
    const iz = (f) => f.z + f.nz * (f.innerHW - 0.14);
    addRibbonMesh(group, frames.map((f) => [[ix(f), f.deckTopY, iz(f)], [ix(f), f.deckTopY + medianWallHeight, iz(f)]]), concreteMat, `${group.name}:wall:inner`);
    addRibbonMesh(group, frames.map((f) => [[ix(f), f.deckTopY + medianWallHeight, iz(f)], [ix(f), f.deckTopY + medianWallHeight + 0.13, iz(f)]]), medianCopingMat, `${group.name}:coping:inner`);

    // Highway lane markings (dashed lane dividers + solid edge lines)
    for (let i = 0; i < frames.length - 1; i += 2) {
      const a = frames[i];
      const b = frames[i + 1];
      const segLen = Math.hypot(b.x - a.x, b.z - a.z);
      if (segLen < 1) continue;
      const usableLeft = -a.outerHW + 1.0;
      const usableRight = a.innerHW - 1.0;
      const usableSpan = usableRight - usableLeft;
      const yaw = Math.atan2(b.x - a.x, b.z - a.z);
      const midX = (a.x + b.x) / 2;
      const midY = (a.deckTopY + b.deckTopY) / 2 + 0.04;
      const midZ = (a.z + b.z) / 2;
      for (let li = 1; li < a.lanes; li++) {
        const off = usableLeft + (usableSpan * li) / a.lanes;
        const dash = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.03, segLen * 0.62), lineMat);
        dash.position.set(midX + a.nx * off, midY, midZ + a.nz * off);
        dash.rotation.y = yaw;
        dash.userData.driveSurface = true;
        group.add(dash);
      }
    }

    // Partition chain into contiguous embankment (!isBridge) and viaduct/culvert (isBridge) runs.
    let runStart = 0;
    while (runStart < frames.length) {
      const isBridgeRun = frames[runStart].isBridge;
      let runEnd = runStart;
      while (runEnd + 1 < frames.length && frames[runEnd + 1].isBridge === isBridgeRun) {
        runEnd++;
      }
      const run = frames.slice(runStart, runEnd + 1);

      if (!isBridgeRun && run.length >= 2) {
        // Sloped green vegetated embankment on the outer shoulder + retaining closure on the median edge.
        const flareFor = (f) => {
          const maxFlare = f.wayId === 984099315 ? 2.5 : embankmentFlareM;
          const toeX = f.x - f.nx * (f.outerHW + maxFlare);
          const toeZ = f.z - f.nz * (f.outerHW + maxFlare);
          return roadClearCheck(toeX, toeZ, 2.2) ? 0.35 : maxFlare;
        };
        addRibbonMesh(
          group,
          run.map((f) => {
            const flare = flareFor(f);
            const tx = f.x - f.nx * (f.outerHW + flare);
            const tz = f.z - f.nz * (f.outerHW + flare);
            const toeY = terrainHeightAtWorld(tx, tz) - 0.15;
            return [
              [f.x - f.nx * (f.outerHW - 0.15), f.soffitY + 0.15, f.z - f.nz * (f.outerHW - 0.15)],
              [tx, toeY, tz],
            ];
          }),
          slopeGrassMat,
          `${group.name}:embankment-slope:${runStart}`,
          true,
        );
        addRibbonMesh(
          group,
          run.map((f) => {
            const wx = f.x + f.nx * (f.innerHW - 0.15);
            const wz = f.z + f.nz * (f.innerHW - 0.15);
            return [
              [wx, f.soffitY, wz],
              [wx, terrainHeightAtWorld(wx, wz) - 0.15, wz],
            ];
          }),
          retainingMat,
          `${group.name}:embankment-inner-wall:${runStart}`,
        );

        // Concrete culvert headwalls where embankment transitions to a bridge/culvert opening.
        for (const [endFrame, isStart] of [[run[0], true], [run[run.length - 1], false]]) {
          if (isStart && runStart === 0) continue;
          if (!isStart && runEnd === frames.length - 1) continue;
          const flare = flareFor(endFrame);
          const pOut = [endFrame.x - endFrame.nx * (endFrame.outerHW + flare), endFrame.z - endFrame.nz * (endFrame.outerHW + flare)];
          const pIn = [endFrame.x + endFrame.nx * (endFrame.innerHW - 0.15), endFrame.z + endFrame.nz * (endFrame.innerHW - 0.15)];
          if (roadClearCheck(pOut[0], pOut[1], 1.8) || roadClearCheck(pIn[0], pIn[1], 1.8)) continue;
          const gyOut = terrainHeightAtWorld(pOut[0], pOut[1]) - 0.15;
          const gyIn = terrainHeightAtWorld(pIn[0], pIn[1]) - 0.15;
          addRibbonMesh(
            group,
            [
              [[pOut[0], endFrame.soffitY, pOut[1]], [pOut[0], gyOut, pOut[1]]],
              [[pIn[0], endFrame.soffitY, pIn[1]], [pIn[0], gyIn, pIn[1]]],
            ],
            retainingMat,
            `${group.name}:headwall:${runStart}:${isStart ? "start" : "end"}`,
          );
        }
      } else if (isBridgeRun && run.length >= 2) {
        const isShortCulvert = run.every((f) => f.wayLen < 25);
        if (isShortCulvert) {
          // Short residential box-culvert bridge: unobstructed opening + yellow/black portal lintel bar.
          const firstF = run[0];
          const lastF = run[run.length - 1];
          addStripedClearanceBeam(
            group,
            [firstF.x - firstF.nx * (firstF.outerHW + 0.05), firstF.z - firstF.nz * (firstF.outerHW + 0.05)],
            [lastF.x - lastF.nx * (lastF.outerHW + 0.05), lastF.z - lastF.nz * (lastF.outerHW + 0.05)],
            (firstF.soffitY + lastF.soffitY) / 2 + 0.05,
            0.35,
            0.22,
            `${group.name}:culvert-lintel:${runStart}`,
          );
        } else {
          // Elevated concrete viaduct bays with portal piers strictly clearing roads & rivers.
          let distSincePier = 14;
          for (let i = 0; i < run.length; i++) {
            if (i > 0) distSincePier += Math.hypot(run[i].x - run[i - 1].x, run[i].z - run[i - 1].z);
            if (distSincePier < 26 && i !== 0 && i !== run.length - 1) continue;
            const f = run[i];
            if (f.wayLen < 25) continue;
            let placed = false;
            for (const lat of [-(f.outerHW - 1.5), f.innerHW - 1.5]) {
              const px = f.x + f.nx * lat;
              const pz = f.z + f.nz * lat;
              if (roadClearCheck(px, pz, 3.5)) continue;
              if (riverZones.some((rz) => (px - rz.x) ** 2 + (pz - rz.z) ** 2 < rz.r * rz.r)) continue;
              const localGy = terrainHeightAtWorld(px, pz);
              const pierH = Math.max(1.2, f.soffitY + 0.1 - localGy);
              const pier = new THREE.Mesh(new THREE.BoxGeometry(1.6, pierH, 2.2), pierMat);
              pier.position.set(px, localGy + pierH / 2, pz);
              pier.rotation.y = Math.atan2(f.tx, f.tz);
              pier.name = `osm-expressway-pier:${ci}`;
              group.add(pier);
              placed = true;
            }
            if (placed) distSincePier = 0;
          }
        }
      }

      runStart = runEnd + 1;
    }

    // Detect all intersections with Route 18 (each chain crosses twice) and mount
    // yellow/black clearance beams at the closest approach on the outer girder fascia.
    const chainCrossings = new Map();
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      const pr = routePath?.closestS?.([f.x, f.z]);
      if (!pr || pr.dist > 8) continue;
      const crossingKey = Math.round(pr.s / 200);
      const prev = chainCrossings.get(crossingKey);
      if (!prev || pr.dist < prev.dist) {
        chainCrossings.set(crossingKey, { dist: pr.dist, s: pr.s, frame: f, idx: i });
      }
    }
    for (const [crossingKey, best] of chainCrossings) {
      const existing = crossingsSeen.get(crossingKey);
      if (!existing) {
        crossingsSeen.set(crossingKey, { s: best.s, frames: [{ chainIdx: ci, frame: best.frame, idx: best.idx }] });
      } else {
        existing.frames.push({ chainIdx: ci, frame: best.frame, idx: best.idx });
      }
      const i0 = Math.max(0, best.idx - 3);
      const i1 = Math.min(frames.length - 1, best.idx + 3);
      const a = frames[i0];
      const b = frames[i1];
      addStripedClearanceBeam(
        group,
        [a.x - a.nx * (a.outerHW + 0.16), a.z - a.nz * (a.outerHW + 0.16)],
        [b.x - b.nx * (b.outerHW + 0.16), b.z - b.nz * (b.outerHW + 0.16)],
        best.frame.soffitY + 0.04,
        0.45,
        0.28,
        `${group.name}:crossing-clearance-beam:${crossingKey}`,
      );
    }

    scene.add(group);
    tracksOut.push(
      frames.map((f) => [
        f.x,
        f.deckTopY + 0.04,
        f.z,
        f.nx,
        f.nz,
        (f.innerHW - f.outerHW) / 2,
        (f.innerHW + f.outerHW) / 2,
      ]),
    );
  }

  // Add Street-View-accurate concrete portal abutments at Route 18 crossings.
  const portalGroup = new THREE.Group();
  portalGroup.name = "osm-expressway:crossings";
  for (const [crossingKey, info] of crossingsSeen) {
    const sCross = info.s;
    const isHishizuma = sCross > 9000;
    const [rx, rz] = routePath.getPoint(sCross);
    const [rtx, rtz] = routePath.getTangent(sCross);
    const rnx = -rtz;
    const rnz = rtx;
    const yaw = Math.atan2(rtx, rtz);

    // Project both carriageways' edges onto a unified expressway normal so skewed
    // abutment walls match the exact overhead viaduct shadow with zero protrusion.
    const refFrame = info.frames[0].frame;
    const enx = refFrame.nx;
    const enz = refFrame.nz;
    let nMin = Infinity;
    let nMax = -Infinity;
    for (const { frame: ef } of info.frames) {
      for (const edge of [
        [ef.x - ef.nx * (ef.outerHW - 1.0), ef.z - ef.nz * (ef.outerHW - 1.0)],
        [ef.x + ef.nx * (ef.innerHW - 0.5), ef.z + ef.nz * (ef.innerHW - 0.5)],
      ]) {
        const proj = edge[0] * enx + edge[1] * enz;
        if (proj < nMin) nMin = proj;
        if (proj > nMax) nMax = proj;
      }
    }
    const denom = rtx * enx + rtz * enz;

    // Compute strict lateral clearance covering BOTH surfacePath and drivePath across the crossing span.
    let clearL = halfWidthAt(sCross);
    let clearR = halfWidthAt(sCross);
    for (let ds = -28; ds <= 28; ds += 4) {
      const sSample = Math.max(0, Math.min(routePath.length, sCross + ds));
      const db = driveBoundsAt(sSample);
      clearL = Math.max(clearL, halfWidthAt(sSample), db.left);
      clearR = Math.max(clearR, halfWidthAt(sSample), db.right);
      if (drivePath) {
        const [sx, sz] = routePath.getPoint(sSample);
        const dp = drivePath.closestS([sx, sz], sSample, 35);
        if (dp.lateral < 0) clearL = Math.max(clearL, Math.abs(dp.lateral) + db.left);
        else clearR = Math.max(clearR, Math.abs(dp.lateral) + db.right);
      }
    }
    const avgSoffit = info.frames.reduce((acc, e) => acc + e.frame.soffitY, 0) / info.frames.length;

    // Crossing 1 (Koeda): concrete retaining abutment wall on East (left, side = -1) only; West stays open piers.
    // Crossing 2 (Hishizuma): concrete abutment walls + bearing seats on BOTH sides of the diagonal underpass.
    const abutmentSides = isHishizuma ? [-1, 1] : [-1];
    for (const side of abutmentSides) {
      const latOffset = side * ((side < 0 ? clearL : clearR) + 2.6);
      const baseX = rx + rnx * latOffset;
      const baseZ = rz + rnz * latOffset;
      let dsCenter = 0;
      let wallSpan = isHishizuma ? 36 : 30;
      if (Math.abs(denom) > 0.08 && Number.isFinite(nMin) && Number.isFinite(nMax)) {
        const baseDot = baseX * enx + baseZ * enz;
        const dsA = (nMin - baseDot) / denom;
        const dsB = (nMax - baseDot) / denom;
        const dsStart = Math.min(dsA, dsB);
        const dsEnd = Math.max(dsA, dsB);
        dsCenter = (dsStart + dsEnd) / 2;
        wallSpan = Math.min(48, Math.max(8, dsEnd - dsStart));
      }
      const wx = baseX + rtx * dsCenter;
      const wz = baseZ + rtz * dsCenter;
      const localGy = terrainHeightAtWorld(wx, wz);
      const wallH = Math.max(2.0, avgSoffit - localGy);
      const wall = new THREE.Mesh(new THREE.BoxGeometry(0.9, wallH, wallSpan), abutmentMat);
      wall.position.set(wx, localGy + wallH / 2, wz);
      wall.rotation.y = yaw;
      wall.name = `osm-expressway:abutment:${crossingKey}:${side < 0 ? "L" : "R"}`;
      portalGroup.add(wall);

      const cap = new THREE.Mesh(new THREE.BoxGeometry(1.35, 0.55, wallSpan + 0.4), abutmentCapMat);
      cap.position.set(wx, avgSoffit - 0.25, wz);
      cap.rotation.y = yaw;
      cap.name = `osm-expressway:abutment-cap:${crossingKey}:${side < 0 ? "L" : "R"}`;
      portalGroup.add(cap);
    }
  }
  if (portalGroup.children.length) scene.add(portalGroup);

  return tracksOut;
}

function createExpresswayTraffic(scene, trackPolylines, collisions, vehicles) {
  const tracks = [];
  for (const pts of trackPolylines) {
    const cum = [0];
    for (let i = 1; i < pts.length; i++) {
      cum.push(cum.at(-1) + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][2] - pts[i - 1][2]));
    }
    const total = cum.at(-1);
    if (total >= 35) tracks.push({ pts, cum, total });
  }
  if (!tracks.length) return () => {};

  const runners = [];
  const palette = [0xdedfe3, 0x3a4856, 0xc94238, 0xd8a832, 0x5c6873];
  for (let ti = 0; ti < tracks.length; ti++) {
    const tr = tracks[ti];
    const count = Math.max(1, Math.min(18, Math.floor(tr.total / 140)));
    for (let k = 0; k < count; k++) {
      const isTruck = (ti + k) % 3 === 0;
      const color = palette[(ti + k) % palette.length];
      const mesh = isTruck ? makeTruck(color) : makeCar(color);
      mesh.name = `expressway-npc:${ti}:${k}`;
      scene.add(mesh);
      const vehicle = vehicles?.find(v => v.kind === (isTruck ? "truck" : "car"));
      if (vehicle) collisions?.addMovingBox(mesh, {
        halfLength: vehicle.length / 2, halfWidth: vehicle.width / 2, height: vehicle.height,
      });
      runners.push({
        track: tr,
        mesh,
        s: (tr.total * (k + 0.25)) / count,
        speed: isTruck ? 19 + (k % 3) : 23 + (k % 4) * 1.2,
        laneFrac: k % 2 === 0 ? -0.45 : 0.45,
      });
    }
  }

  const update = (dt) => {
    for (const r of runners) {
      r.s = (r.s + r.speed * dt) % r.track.total;
      const { pts, cum } = r.track;
      let i = 0;
      while (i < cum.length - 2 && cum[i + 1] < r.s) i++;
      const span = cum[i + 1] - cum[i] || 1;
      const t = (r.s - cum[i]) / span;
      const a = pts[i], b = pts[i + 1];
      const nx = a[3] + (b[3] - a[3]) * t;
      const nz = a[4] + (b[4] - a[4]) * t;
      const center = (a[5] ?? 0) + ((b[5] ?? 0) - (a[5] ?? 0)) * t;
      const halfSpan = (a[6] ?? 6) + ((b[6] ?? 6) - (a[6] ?? 6)) * t;
      const lat = center + r.laneFrac * Math.max(2.0, halfSpan - 2.0);
      r.mesh.position.set(
        a[0] + (b[0] - a[0]) * t + nx * lat,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t + nz * lat,
      );
      r.mesh.rotation.y = Math.atan2(b[0] - a[0], b[2] - a[2]);
      r.mesh.userData.updateWheels?.(r.speed, dt, 0);
    }
  };
  update(0);
  return update;
}

function resampleProfile(points, maxStep = 6) {
  const out = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    const dist = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const steps = Math.max(1, Math.ceil(dist / maxStep));
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      out.push([
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
        a[3] + (b[3] - a[3]) * t,
      ]);
    }
  }
  return out;
}

/** Variable-width double-track JR concrete viaduct with acoustic barriers, tracks, catenary portals, and road-clearing portal piers. */
function buildElevatedRailwayViaduct(scene, spec, routePath, halfWidthAt, defaults, elevationAt = null) {
  const rawPts = spec.points ?? [];
  if (rawPts.length < 2) return false;
  const anchor = spec.corridorAnchor ?? [rawPts[0][0], rawPts[0][1]];
  if (!isNearRouteCorridor(routePath, anchor[0], anchor[1], spec.corridorRadiusM ?? 450)) {
    return false;
  }

  const soffitOffset = Number(spec.soffitOffset ?? defaults.soffitOffset ?? 6.8);
  const deckTopOffset = Number(spec.deckTopOffset ?? defaults.deckTopOffset ?? 8.1);
  const parapetHeight = Number(spec.parapetHeight ?? defaults.parapetHeight ?? 1.35);
  const pierStepM = Number(spec.pierStepM ?? defaults.pierStepM ?? 24);
  const catenaryStepM = Number(spec.catenaryStepM ?? defaults.catenaryStepM ?? 36);
  const clearZones = spec.pierClearZones ?? [];
  const gaugeHalf = Number(spec.gaugeM ?? 1.067) / 2;
  const isShinkansen = spec.style === "shinkansen";

  const points = resampleProfile(rawPts, 6);
  const frames = [];
  let sAccum = 0;
  for (let i = 0; i < points.length; i++) {
    const prev = points[Math.max(0, i - 1)];
    const next = points[Math.min(points.length - 1, i + 1)];
    const dx = next[0] - prev[0], dz = next[1] - prev[1];
    const len = Math.hypot(dx, dz) || 1;
    if (i > 0) sAccum += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
    frames.push({
      x: points[i][0],
      z: points[i][1],
      hw: points[i][2],
      trackHalfSep: points[i][3],
      tx: dx / len,
      tz: dz / len,
      nx: -dz / len,
      nz: dx / len,
      s: sAccum,
      rawGy: terrainHeightAtWorld(points[i][0], points[i][1]),
    });
  }
  const totalLen = sAccum;
  const deckThickness = deckTopOffset - soffitOffset;
  for (let i = 0; i < frames.length; i++) {
    let sum = 0, count = 0;
    for (let j = Math.max(0, i - 2); j <= Math.min(frames.length - 1, i + 2); j++) {
      sum += frames[j].rawGy;
      count++;
    }
    const baseGy = Math.max(frames[i].rawGy, sum / count);
    let soffitY = baseGy + soffitOffset;
    if (elevationAt && routePath?.closestS) {
      const pr = routePath.closestS([frames[i].x, frames[i].z]);
      if (pr && pr.dist < halfWidthAt(pr.s) + 12) {
        soffitY = Math.max(soffitY, elevationAt(pr.s) + 3.9);
      }
    }
    frames[i].soffitY = soffitY;
    frames[i].deckTopY = soffitY + deckThickness;
  }

  const group = new THREE.Group();
  group.name = `elevated-railway:${spec.id ?? spec.name ?? "viaduct"}`;

  // Box girder deck top, concrete soffit, fascia webs, acoustic barriers, and coping
  const ballastMat = mat(isShinkansen ? 0x7c7a74 : 0x5b5852, { side: THREE.DoubleSide });
  const soffitMat = mat(isShinkansen ? 0xc6c9c5 : 0xb0b4b0, { side: THREE.DoubleSide });
  const concreteMat = mat(isShinkansen ? 0xd4d7d3 : 0xc2c6c2, { side: THREE.DoubleSide });
  const barrierMat = mat(isShinkansen ? 0xdcded9 : 0xc9cdc8, { side: THREE.DoubleSide });
  const copingMat = mat(isShinkansen ? 0xa2a6a3 : 0x8e9390, { side: THREE.DoubleSide });

  addRibbonMesh(
    group,
    frames.map((f) => [
      [f.x + f.nx * (f.hw - 0.15), f.deckTopY, f.z + f.nz * (f.hw - 0.15)],
      [f.x - f.nx * (f.hw - 0.15), f.deckTopY, f.z - f.nz * (f.hw - 0.15)],
    ]),
    ballastMat,
    `${group.name}:deck`,
  );
  addRibbonMesh(
    group,
    frames.map((f) => [
      [f.x - f.nx * (f.hw - 0.45), f.soffitY, f.z - f.nz * (f.hw - 0.45)],
      [f.x + f.nx * (f.hw - 0.45), f.soffitY, f.z + f.nz * (f.hw - 0.45)],
    ]),
    soffitMat,
    `${group.name}:soffit`,
  );

  for (const side of [-1, 1]) {
    addRibbonMesh(
      group,
      frames.map((f) => [
        [f.x + f.nx * side * f.hw, f.deckTopY, f.z + f.nz * side * f.hw],
        [f.x + f.nx * side * (f.hw - 0.45), f.soffitY, f.z + f.nz * side * (f.hw - 0.45)],
      ]),
      concreteMat,
      `${group.name}:fascia:${side}`,
    );
    const wx = (f) => f.x + f.nx * side * (f.hw - 0.14);
    const wz = (f) => f.z + f.nz * side * (f.hw - 0.14);
    addRibbonMesh(
      group,
      frames.map((f) => [
        [wx(f), f.deckTopY, wz(f)],
        [wx(f), f.deckTopY + parapetHeight, wz(f)],
      ]),
      barrierMat,
      `${group.name}:barrier:${side}`,
    );
    addRibbonMesh(
      group,
      frames.map((f) => [
        [wx(f), f.deckTopY + parapetHeight, wz(f)],
        [wx(f), f.deckTopY + parapetHeight + 0.16, wz(f)],
      ]),
      copingMat,
      `${group.name}:coping:${side}`,
    );
  }

  // Dual tracks (sleeper/slab beds, steel rails, and overhead catenary wires)
  const addCenteredRibbon = (offsetFn, halfSpan, yDelta, material, suffix) => {
    addRibbonMesh(
      group,
      frames.map((f) => {
        const off = offsetFn(f);
        return [
          [f.x + f.nx * (off + halfSpan), f.deckTopY + yDelta, f.z + f.nz * (off + halfSpan)],
          [f.x + f.nx * (off - halfSpan), f.deckTopY + yDelta, f.z + f.nz * (off - halfSpan)],
        ];
      }),
      material,
      `${group.name}:${suffix}`,
    );
  };
  const sleeperMat = mat(isShinkansen ? 0x9c9a92 : 0x4e4840, { side: THREE.DoubleSide });
  const railMat = mat(0xcbd0d5, { side: THREE.DoubleSide });
  const wireMat = mat(0x3e4347, { side: THREE.DoubleSide });
  for (const trackSide of [-1, 1]) {
    const label = trackSide < 0 ? "R" : "L";
    addCenteredRibbon((f) => trackSide * f.trackHalfSep, isShinkansen ? 1.25 : 1.05, 0.05, sleeperMat, `sleeper:${label}`);
    addCenteredRibbon((f) => trackSide * f.trackHalfSep - gaugeHalf, 0.06, 0.12, railMat, `railA:${label}`);
    addCenteredRibbon((f) => trackSide * f.trackHalfSep + gaugeHalf, 0.06, 0.12, railMat, `railB:${label}`);
    addCenteredRibbon((f) => trackSide * f.trackHalfSep, 0.03, 5.1, wireMat, `contactWire:${label}`);
    addCenteredRibbon((f) => trackSide * f.trackHalfSep, 0.03, 5.8, wireMat, `messengerWire:${label}`);
  }

  // Overhead steel catenary portals
  const mastMat = mat(0x6f767c);
  const mastGeo = new THREE.BoxGeometry(0.26, 5.9, 0.26);
  let lastCatenaryS = -catenaryStepM;
  for (const f of frames) {
    if (f.s < 10 || totalLen - f.s < 10) continue;
    if (f.s - lastCatenaryS < catenaryStepM) continue;
    lastCatenaryS = f.s;
    const portal = new THREE.Group();
    portal.position.set(f.x, f.deckTopY, f.z);
    portal.rotation.y = Math.atan2(f.tx, f.tz);
    const mastX = f.hw - 0.35;
    for (const side of [-1, 1]) {
      const mast = new THREE.Mesh(mastGeo, mastMat);
      mast.position.set(side * mastX, 5.9 / 2, 0);
      portal.add(mast);
    }
    const topBeam = new THREE.Mesh(new THREE.BoxGeometry(2 * (f.hw - 0.25), 0.28, 0.26), mastMat);
    topBeam.position.set(0, 5.75, 0);
    const lowerArm = new THREE.Mesh(new THREE.BoxGeometry(2 * mastX, 0.14, 0.14), mastMat);
    lowerArm.position.set(0, 5.15, 0);
    portal.add(topBeam, lowerArm);
    group.add(portal);
  }

  // Concrete portal piers (clearing pierClearZones and route carriageway)
  const pierMat = mat(0x9fa39f);
  const capMat = mat(0xa8aca8);
  let lastPierS = -pierStepM;
  for (const f of frames) {
    if (f.s < 8 || totalLen - f.s < 8) continue;
    if (f.s - lastPierS < pierStepM) continue;
    const inClearZone = clearZones.some(
      (zone) =>
        (zone.zMin != null && zone.zMax != null && f.z >= zone.zMin && f.z <= zone.zMax) ||
        (zone.xMin != null && zone.xMax != null && f.x >= zone.xMin && f.x <= zone.xMax),
    );
    if (inClearZone) continue;
    const colOffset = Math.max(2.6, f.hw - 1.55);
    const checkPoints = [
      [f.x, f.z],
      [f.x + f.nx * colOffset, f.z + f.nz * colOffset],
      [f.x - f.nx * colOffset, f.z - f.nz * colOffset],
    ];
    const blocksRoad = checkPoints.some(([px, pz]) => {
      const pr = routePath?.closestS?.([px, pz]);
      if (!pr) return false;
      const minClear = halfWidthAt(pr.s) + 6.0;
      return pr.dist < minClear;
    });
    if (blocksRoad) continue;

    lastPierS = f.s;
    const yaw = Math.atan2(f.tx, f.tz);
    for (const side of [-1, 1]) {
      const px = f.x + f.nx * side * colOffset;
      const pz = f.z + f.nz * side * colOffset;
      const localGy = terrainHeightAtWorld(px, pz);
      const pierH = Math.max(1.2, f.soffitY - localGy);
      const col = new THREE.Mesh(new THREE.BoxGeometry(1.15, pierH, 1.5), pierMat);
      col.position.set(px, localGy + pierH / 2, pz);
      col.rotation.y = yaw;
      group.add(col);
    }
    const cap = new THREE.Mesh(new THREE.BoxGeometry(2 * colOffset + 1.4, 0.95, 1.55), capMat);
    cap.position.set(f.x, f.soffitY - 0.95 / 2, f.z);
    cap.rotation.y = yaw;
    group.add(cap);
  }

  scene.add(group);
  return true;
}

export function buildRailways(scene, path, structures = [], osmExpressways = [], options = {}) {
  const world = options?.world ?? {};
  const firstStatic = scene.children.length;
  const defs = {
    CONVENTIONAL_UNDERPASS: { ...DEFAULT_RAILWAY_DEFS.CONVENTIONAL_UNDERPASS, ...(options?.defs?.CONVENTIONAL_UNDERPASS ?? {}) },
    SHINKANSEN_VIADUCT: { ...DEFAULT_RAILWAY_DEFS.SHINKANSEN_VIADUCT, ...(options?.defs?.SHINKANSEN_VIADUCT ?? {}) },
    EXPRESSWAY_VIADUCT: { ...DEFAULT_RAILWAY_DEFS.EXPRESSWAY_VIADUCT, ...(options?.defs?.EXPRESSWAY_VIADUCT ?? {}) },
    OSM_EXPRESSWAY_DEFAULTS: { ...DEFAULT_RAILWAY_DEFS.OSM_EXPRESSWAY_DEFAULTS, ...(options?.defs?.OSM_EXPRESSWAY_DEFAULTS ?? {}) },
    ELEVATED_RAILWAY_DEFAULTS: { ...DEFAULT_RAILWAY_DEFS.ELEVATED_RAILWAY_DEFAULTS, ...(options?.defs?.ELEVATED_RAILWAY_DEFAULTS ?? {}) },
  };
  const ctx = {
    defs,
    drivePath: options.drivePath,
    driveBoundsAt: world.driveBoundsAt,
    elevationAt: world.elevationAt ?? (() => 0),
    gradeAt: world.gradeAt ?? (() => 0),
    halfWidthAt: world.halfWidthAt ?? (() => 4),
    bridges: world.bridges ?? [],
  };

  const replacedKinds = new Set();
  let surfaceYardCount = 0;
  for (const spec of options?.defs?.SURFACE_RAIL_YARDS ?? []) {
    if (buildSurfaceRailYard(scene, spec, path)) {
      surfaceYardCount++;
      if (spec.replacesKind) replacedKinds.add(spec.replacesKind);
    }
  }

  let elevatedRailCount = 0;
  for (const spec of options?.defs?.ELEVATED_RAILWAYS ?? []) {
    if (buildElevatedRailwayViaduct(scene, spec, path, ctx.halfWidthAt, defs.ELEVATED_RAILWAY_DEFAULTS, ctx.elevationAt)) {
      elevatedRailCount++;
      if (spec.replacesKind) replacedKinds.add(spec.replacesKind);
    }
  }

  for (const spec of structures) {
    if (spec.kind === "conventional-underpass")
      buildConventionalUnderpass(scene, path, spec, ctx, replacedKinds.has("conventional-underpass"));
    else if (spec.kind === "shinkansen-viaduct" && !replacedKinds.has("shinkansen-viaduct"))
      buildShinkansenViaduct(scene, path, spec, ctx);
    else if (spec.kind === "expressway-viaduct" && !osmExpressways.length)
      buildExpresswayViaduct(scene, path, spec, ctx);
  }

  const elevatedTracks = osmExpressways.length ? buildOsmExpressways(scene, osmExpressways, path, ctx) : [];

  for (const child of scene.children.slice(firstStatic)) options.collisions?.addStaticObject(child);
  const update = createExpresswayTraffic(scene, elevatedTracks, options.collisions, world.definitions?.npcVehicles?.VEHICLES);
  return { count: structures.length + osmExpressways.length + elevatedRailCount + surfaceYardCount, update };
}
