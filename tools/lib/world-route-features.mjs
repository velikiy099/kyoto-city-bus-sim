import { minDistanceToXZPathMeters } from "./corridor-filter.mjs";

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const dist2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;

const parsePositive = (v) => {
  const n = Number(String(v ?? "").match(/\d+(\.\d+)?/)?.[0]);
  return Number.isFinite(n) && n > 0 ? n : null;
};

const laneCount = (tags = {}) => {
  const lanes = parsePositive(tags.lanes);
  if (lanes) return lanes;
  const forward = parsePositive(tags["lanes:forward"]);
  const backward = parsePositive(tags["lanes:backward"]);
  if (forward || backward) return (forward ?? 1) + (backward ?? 1);
  if (tags.oneway === "yes") return 1;
  return 2;
};

const roadWidth = (tags = {}) =>
  parsePositive(tags.width) ?? laneCount(tags) * 3.2 + 1.6;

function isMajorRoad(tags = {}, roadTypes = []) {
  if (!roadTypes.includes(tags.highway ?? "")) return false;
  return !["driveway", "parking_aisle", "drive-through", "alley"].includes(
    tags.service ?? "",
  );
}

function projectLatLon(latlon, origin, scale = 1) {
  const [lat0, lon0] = origin;
  const kLat = 111320;
  const kLon = 111320 * Math.cos((lat0 * Math.PI) / 180);
  return [
    (latlon[1] - lon0) * kLon * scale,
    -(latlon[0] - lat0) * kLat * scale,
  ];
}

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

function pointSegDistance(pt, a, b) {
  const abx = b[0] - a[0];
  const abz = b[1] - a[1];
  const ab2 = abx * abx + abz * abz || 1e-12;
  const t = clamp(((pt[0] - a[0]) * abx + (pt[1] - a[1]) * abz) / ab2, 0, 1);
  const q = [a[0] + abx * t, a[1] + abz * t];
  return { d: Math.hypot(pt[0] - q[0], pt[1] - q[1]), q, t };
}

function angleDiff(a, b) {
  let d = Math.abs(a - b) % (Math.PI * 2);
  if (d > Math.PI) d = Math.PI * 2 - d;
  return d;
}

function pointAtPath(path, cumLen, s) {
  const ss = clamp(s, 0, cumLen.at(-1));
  let i = 0;
  while (i < cumLen.length - 2 && cumLen[i + 1] < ss) i++;
  const a = path[i];
  const b = path[Math.min(path.length - 1, i + 1)];
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1e-12;
  const t = (ss - cumLen[i]) / len;
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

function routeHeadingAt(path, cumLen, s) {
  let i = 0;
  while (i < cumLen.length - 2 && cumLen[i + 1] < s) i++;
  const a = path[i];
  const b = path[Math.min(path.length - 1, i + 1)];
  return Math.atan2(b[0] - a[0], b[1] - a[1]);
}

function closestRoadSample(path, cumLen, roadPts, fromS = 0) {
  let best = null;
  for (let i = 0; i < roadPts.length - 1; i++) {
    const a = roadPts[i];
    const b = roadPts[i + 1];
    const segHeading = Math.atan2(b[0] - a[0], b[1] - a[1]);
    for (let k = 0; k <= 2; k++) {
      const t = k / 2;
      const p = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      const hit = projectToPath(path, cumLen, p, fromS);
      if (!best || hit.dist < best.dist) best = { ...hit, heading: segHeading };
    }
  }
  return best;
}

function closestRoadNearS(path, cumLen, road, s) {
  const [px, pz] = pointAtPath(path, cumLen, s);
  let best = null;
  for (let i = 0; i < road.pts.length - 1; i++) {
    const a = road.pts[i];
    const b = road.pts[i + 1];
    const segH = Math.atan2(b[0] - a[0], b[1] - a[1]);
    const hit = pointSegDistance([px, pz], a, b);
    const qHit = projectToPath(path, cumLen, hit.q, Math.max(0, s - 140));
    const ds = Math.abs(qHit.s - s);
    const score = hit.d + ds * 0.45;
    if (!best || score < best.score)
      best = { ...qHit, heading: segH, distToRoad: hit.d, ds, score };
  }
  return best;
}

function sectionWidths(sec, laneWidth) {
  if (!sec.lanesB) {
    const w = (sec.lanesF * laneWidth + 2.8) / 2;
    return { wL: +w.toFixed(2), wR: +w.toFixed(2) };
  }
  return {
    wL: +(sec.lanesF * laneWidth + 0.8).toFixed(2),
    wR: +(sec.lanesB * laneWidth + 0.8).toFixed(2),
  };
}

function overlayLanes(sections, from, to, mut) {
  if (to - from < 4) return sections;
  const out = [];
  for (const sec of sections) {
    const a = Math.max(sec.from, from);
    const b = Math.min(sec.to, to);
    if (b - a < 0.5) {
      out.push(sec);
      continue;
    }
    if (sec.from < a - 0.01) out.push({ ...sec, to: a });
    out.push(mut({ ...sec, from: a, to: b }));
    if (b < sec.to - 0.01) out.push({ ...sec, from: b, to: sec.to });
  }
  return out;
}

function buildLaneSections(
  path,
  cumLen,
  projectedRoads,
  turnSpans,
  intersections,
  elevations = [],
  laneWidth = 3.2,
) {
  const profileAt = (s) => {
    const point = pointAtPath(path, cumLen, s);
    const routeHeading = routeHeadingAt(path, cumLen, s);
    let best = null;
    for (const road of projectedRoads) {
      for (let index = 1; index < road.pts.length; index++) {
        const a = road.pts[index - 1];
        const b = road.pts[index];
        const hit = pointSegDistance(point, a, b);
        const roadHeading = Math.atan2(b[0] - a[0], b[1] - a[1]);
        const alignment = Math.min(
          angleDiff(roadHeading, routeHeading),
          angleDiff(roadHeading, routeHeading + Math.PI),
        );
        if (hit.d > 22 || alignment > 0.65) continue;
        const score = hit.d + alignment * 9;
        if (!best || score < best.score) best = { road, score, roadHeading };
      }
    }
    const tags = best?.road.tags ?? {};
    const oneway = ["yes", "1", "true", "-1"].includes(String(tags.oneway));
    const wayLanes = laneCount(tags);
    const sameDirection = best
      ? angleDiff(best.roadHeading, routeHeading) < Math.PI / 2
      : true;
    let lanesF;
    let lanesB;
    if (oneway) {
      lanesF = Math.max(1, wayLanes);
      lanesB = 0;
    } else {
      const forward = parsePositive(tags["lanes:forward"]);
      const backward = parsePositive(tags["lanes:backward"]);
      const total = Math.max(2, wayLanes);
      const f = forward ?? Math.ceil(total / 2);
      const b = backward ?? Math.floor(total / 2);
      lanesF = Math.max(1, Math.round(sameDirection ? f : b));
      lanesB = Math.max(0, Math.round(sameDirection ? b : f));
    }
    return {
      lanesF,
      lanesB,
      center: lanesB ? "line" : "none",
      sidewalk: tags.sidewalk === "no" || tags["sidewalk:both"] === "no" ? "none" : "line",
      sourceWay: best?.road.id ?? null,
    };
  };

  const total = cumLen.at(-1);
  const samplePositions = new Set();
  for (let s = 0; s <= total; s += 8) samplePositions.add(Math.min(total, s));
  for (const s of [
    ...turnSpans.flatMap((span) => [span.sIn, span.sOut]),
    ...(intersections ?? []).map((intersection) => intersection.s),
  ]) if (s > 0 && s < total) samplePositions.add(s);

  const samples = [...samplePositions]
    .sort((a, b) => a - b)
    .map((s) => ({ s, profile: profileAt(s) }));

  const sameProfile = (a, b) => a.lanesF === b.lanesF
    && a.lanesB === b.lanesB
    && a.center === b.center
    && a.sidewalk === b.sidewalk;

  const sections = [];
  let from = samples[0]?.s ?? 0;
  let current = samples[0]?.profile ?? { lanesF: 1, lanesB: 1, center: "line", sidewalk: "line" };
  for (let index = 1; index < samples.length; index++) {
    const next = samples[index];
    if (sameProfile(current, next.profile)) continue;
    sections.push({ from, to: next.s, ...current });
    from = next.s;
    current = next.profile;
  }
  sections.push({ from, to: total, ...current });

  let normalized = sections;
  for (const e of elevations) {
    if (!e.laneOverride) continue;
    if (e.autoEntryFrom != null && e.autoEntryFrom < e.from) {
      normalized = overlayLanes(
        normalized,
        e.autoEntryFrom,
        e.from,
        (sec) => ({
          ...sec,
          lanesF: Math.max(sec.lanesF, 2 + Number(e.laneOverride)),
          lanesB: Math.max(sec.lanesB, 2 + Number(e.laneOverride)),
          center: "line",
        }),
      );
    }
    normalized = overlayLanes(
      normalized,
      e.from - (e.approachIn ?? 50),
      e.to + (e.approachOut ?? 50),
      (sec) => ({
        ...sec,
        lanesF: 2,
        lanesB: 2,
        bridge: 1,
        sidewalk: "none",
      }),
    );
  }
  return normalized
    .filter((sec) => sec.to - sec.from > 0.5)
    .map((sec) => ({
      from: +sec.from.toFixed(1),
      to: +sec.to.toFixed(1),
      lanes: sec.lanesF + sec.lanesB,
      lanesF: sec.lanesF,
      lanesB: sec.lanesB,
      center: sec.center,
      ...(sec.sidewalk === "none" ? { sidewalk: "none" } : {}),
      ...(sec.bridge ? { bridge: 1 } : {}),
      ...sectionWidths(sec, laneWidth),
    }));
}

function armExtent(roads, crossPt, heading) {
  const dx = Math.sin(heading);
  const dz = Math.cos(heading);
  const nx = Math.cos(heading);
  const nz = -Math.sin(heading);
  const LAT_TOL = 7;
  const MAX_REACH = 160;
  const PARALLEL_TOL = (22 * Math.PI) / 180;
  let pos = 0;
  let neg = 0;
  for (const road of roads) {
    for (let i = 0; i < road.pts.length - 1; i++) {
      const a = road.pts[i];
      const b = road.pts[i + 1];
      const segH = Math.atan2(b[0] - a[0], b[1] - a[1]);
      const parallel =
        Math.min(angleDiff(segH, heading), angleDiff(segH, heading + Math.PI)) <
        PARALLEL_TOL;
      if (!parallel) continue;
      for (const p of [a, b]) {
        const rx = p[0] - crossPt[0];
        const rz = p[1] - crossPt[1];
        const along = rx * dx + rz * dz;
        const lat = rx * nx + rz * nz;
        if (Math.abs(lat) > LAT_TOL || Math.abs(along) > MAX_REACH) continue;
        if (along > pos) pos = along;
        if (-along > neg) neg = -along;
      }
    }
  }
  return { pos, neg };
}

function buildArms(roads, crossPt, heading, lanes, crossStreetArmMin, crossStreetArmLen) {
  const { pos, neg } = armExtent(roads, crossPt, heading);
  const lanesF = Math.max(1, Math.ceil(lanes / 2));
  const lanesB = Math.max(0, Math.floor(lanes / 2));
  const mk = (side, extent) => ({
    side,
    exists: extent >= crossStreetArmMin,
    length: extent >= crossStreetArmMin ? crossStreetArmLen : 0,
    lanesF,
    lanesB,
  });
  return [mk(1, pos), mk(-1, neg)];
}

function extractRoadsAndSignals(
  path,
  cumLen,
  projectedRoads,
  signalNodes,
  intersectionOverrides,
  { crossStreetArmMin, crossStreetArmLen },
) {
  const intersectionCandidates = [];
  for (const road of projectedRoads) {
    const hit = closestRoadSample(path, cumLen, road.pts, 0);
    if (!hit || hit.dist > 14) continue;
    const routeH = routeHeadingAt(path, cumLen, hit.s);
    const crossing = Math.min(
      angleDiff(routeH, hit.heading),
      angleDiff(routeH, hit.heading + Math.PI),
    );
    if (crossing < 0.42) continue;
    const lanes0 = laneCount(road.tags);
    intersectionCandidates.push({
      s: +hit.s.toFixed(1),
      heading: +hit.heading.toFixed(4),
      width: +roadWidth(road.tags).toFixed(1),
      length: +Math.max(34, roadWidth(road.tags) * 7).toFixed(1),
      lanes: lanes0,
      highway: road.tags.highway,
      name: road.tags.name ?? "",
      dist: hit.dist,
      arms: buildArms(
        projectedRoads,
        pointAtPath(path, cumLen, hit.s),
        hit.heading,
        lanes0,
        crossStreetArmMin,
        crossStreetArmLen,
      ),
    });
  }
  intersectionCandidates.sort((a, b) => a.s - b.s || a.dist - b.dist);
  const intersections = [];
  for (const ix of intersectionCandidates) {
    const prev = intersections.at(-1);
    if (prev && Math.abs(ix.s - prev.s) < 24) {
      if (ix.width > prev.width) Object.assign(prev, ix);
    } else {
      intersections.push(ix);
    }
  }

  const signals = (signalNodes ?? [])
    .map((node) => {
      const pt = node.point;
      if (!Array.isArray(pt) || pt.length < 2) return null;
      const { s, dist } = projectToPath(path, cumLen, pt, 0);
      return {
        s: +s.toFixed(1),
        name: node.tags?.name ?? "traffic_signal",
        dist,
      };
    })
    .filter((sig) => sig && sig.dist < 35)
    .sort((a, b) => a.s - b.s)
    .reduce((acc, sig) => {
      if (!acc.length || Math.abs(sig.s - acc.at(-1).s) > 42)
        acc.push({ s: sig.s, name: sig.name });
      return acc;
    }, []);

  for (const sig of signals) {
    if (intersections.some((ix) => Math.abs(ix.s - sig.s) < 28)) continue;
    const routeH = routeHeadingAt(path, cumLen, sig.s);
    let best = null;
    for (const road of projectedRoads) {
      const hit = closestRoadNearS(path, cumLen, road, sig.s);
      if (!hit || hit.dist > 45 || hit.ds > 55) continue;
      const crossing = Math.min(
        angleDiff(routeH, hit.heading),
        angleDiff(routeH, hit.heading + Math.PI),
      );
      if (crossing < 0.35) continue;
      if (!best || hit.score < best.hit.score) best = { road, hit };
    }
    if (best) {
      const tags = best.road.tags;
      const lanes0 = laneCount(tags);
      intersections.push({
        s: sig.s,
        heading: +best.hit.heading.toFixed(4),
        width: +roadWidth(tags).toFixed(1),
        length: +Math.max(38, roadWidth(tags) * 7).toFixed(1),
        lanes: lanes0,
        highway: tags.highway,
        name: tags.name ?? sig.name,
        dist: best.hit.dist,
        arms: buildArms(
          projectedRoads,
          pointAtPath(path, cumLen, sig.s),
          best.hit.heading,
          lanes0,
          crossStreetArmMin,
          crossStreetArmLen,
        ),
      });
    }
  }
  intersections.sort((a, b) => a.s - b.s || a.dist - b.dist);

  for (const ov of intersectionOverrides) {
    for (const ix of intersections) {
      if (ix.name !== ov.name) continue;
      if (ov.width != null) ix.width = ov.width;
      if (ov.lanes != null) ix.lanes = ov.lanes;
      if (ov.width != null) ix.length = +Math.max(34, ov.width * 7).toFixed(1);
      if (ov.median) ix.median = 1;
      if (ov.label) ix.name = ov.label;
      if (ov.arms) {
        ix.arms = (
          ix.arms ?? [
            { side: 1, exists: true, length: crossStreetArmLen },
            { side: -1, exists: true, length: crossStreetArmLen },
          ]
        ).map((a) => {
          const o = ov.arms.find((x) => x.side === a.side);
          return o ? { ...a, ...o } : a;
        });
      }
    }
  }

  return { intersections, signals };
}

function railwayMetadata(path, cumLen, railWays, sFrom, sTo, classification) {
  if (!classification?.shinkansen || !classification?.conventional) return [];
  const groups = { conventional: [], shinkansen: [] };
  for (const way of railWays ?? []) {
    const tags = way.tags ?? {};
    if (tags.railway !== "rail" || tags.railway === "platform") continue;
    if (
      tags.railway === "platform" ||
      tags.usage === "tourism" ||
      tags["railway:preserved"]
    )
      continue;
    const pts = way.points ?? [];
    if (pts.length < 2) continue;
    const hit = closestRoadSample(path, cumLen, pts, Math.max(0, sFrom - 80));
    if (!hit || hit.dist > 45 || hit.s < sFrom || hit.s > sTo) continue;
    const routeH = routeHeadingAt(path, cumLen, hit.s);
    const crossing = Math.min(
      angleDiff(routeH, hit.heading),
      angleDiff(routeH, hit.heading + Math.PI),
    );
    if (crossing < 0.75) continue;
    const name = tags["name:ja"] ?? tags.name ?? "";
    const isShinkansen =
      tags.highspeed === "yes" ||
      classification.shinkansen.gauges.includes(tags.gauge) ||
      classification.shinkansen.nameIncludes.some((kw) => name.includes(kw));
    const isConventional =
      classification.conventional.gauges.includes(tags.gauge) ||
      classification.conventional.nameIncludes.some((kw) => name.includes(kw));
    if (!isShinkansen && !isConventional) continue;
    groups[isShinkansen ? "shinkansen" : "conventional"].push({
      s: hit.s,
      heading: hit.heading,
      service: tags.service ?? "",
      name,
    });
  }

  const buildGroup = (kind, list) => {
    if (!list.length) return null;
    const sorted = [...list].sort((a, b) => a.s - b.s);
    const sMin = sorted[0].s;
    const sMax = sorted.at(-1).s;
    const main = sorted.filter(
      (r) => !["crossover", "siding", "yard", "spur"].includes(r.service),
    );
    const src = main.length ? main : sorted;
    const mainTracks = main.length;
    const s = src.reduce((a, r) => a + r.s, 0) / src.length;
    const heading =
      0.5 *
      Math.atan2(
        src.reduce((a, r) => a + Math.sin(2 * r.heading), 0),
        src.reduce((a, r) => a + Math.cos(2 * r.heading), 0),
      );
    if (kind === "shinkansen") {
      return {
        kind: "shinkansen-viaduct",
        name: classification.shinkansen.displayName,
        s: +s.toFixed(1),
        heading: +heading.toFixed(4),
        length: classification.shinkansen.length,
        width: classification.shinkansen.width,
        trackCount: classification.shinkansen.trackCount,
        layer: classification.shinkansen.layer,
      };
    }
    const trackCount = clamp(
      Math.round(mainTracks || sorted.length),
      classification.conventional.trackCountMin,
      classification.conventional.trackCountMax,
    );
    return {
      kind: "conventional-underpass",
      name: classification.conventional.displayName,
      s: +s.toFixed(1),
      fromS: +Math.max(sFrom, sMin - classification.conventional.endMarginM).toFixed(1),
      toS: +Math.min(sTo, sMax + classification.conventional.endMarginM).toFixed(1),
      heading: +heading.toFixed(4),
      length: classification.conventional.length,
      width: +(
        trackCount * classification.conventional.trackWidthPerTrack +
        classification.conventional.widthPadding
      ).toFixed(1),
      trackCount,
      layer: classification.conventional.layer,
      roadLayer: classification.conventional.roadLayer,
    };
  };

  return [
    buildGroup("conventional", groups.conventional),
    buildGroup("shinkansen", groups.shinkansen),
  ]
    .filter(Boolean)
    .sort((a, b) => a.s - b.s);
}

const RIVER_STITCH_TOL_M = 33; // ~0.0003度(約33m)。橋部分などの短い断絶を許容

function stitchRiverWaysXZ(ways) {
  const segs = ways.map((w) => w.points);
  const used = new Array(segs.length).fill(false);
  const chains = [];
  const tol2 = RIVER_STITCH_TOL_M * RIVER_STITCH_TOL_M;
  for (let start = 0; start < segs.length; start++) {
    if (used[start]) continue;
    used[start] = true;
    let chain = [...segs[start]];
    let extended = true;
    while (extended) {
      extended = false;
      for (let i = 0; i < segs.length; i++) {
        if (used[i]) continue;
        const s = segs[i];
        if (dist2(chain.at(-1), s[0]) < tol2) {
          chain = chain.concat(s.slice(1));
        } else if (dist2(chain.at(-1), s.at(-1)) < tol2) {
          chain = chain.concat([...s].reverse().slice(1));
        } else if (dist2(chain[0], s.at(-1)) < tol2) {
          chain = s.slice(0, -1).concat(chain);
        } else if (dist2(chain[0], s[0]) < tol2) {
          chain = [...s].reverse().slice(0, -1).concat(chain);
        } else continue;
        used[i] = true;
        extended = true;
        break;
      }
    }
    chains.push(chain);
  }
  return chains;
}

function extractRiverLineXZ(riverWays, riverName, anchorXZ, scale = 1, halfWindowM = 220) {
  const ways = (riverWays ?? []).filter((w) => w.tags?.name === riverName && w.points?.length > 1);
  if (!ways.length) return null;
  const chains = stitchRiverWaysXZ(ways);
  let best = null;
  for (const chain of chains) {
    for (let i = 0; i < chain.length; i++) {
      const d = dist2(chain[i], anchorXZ);
      if (!best || d < best.d) best = { d, chain, idx: i };
    }
  }
  if (!best) return null;
  const { chain, idx } = best;
  const distFrom = (i) => Math.hypot(chain[i][0] - anchorXZ[0], chain[i][1] - anchorXZ[1]);
  let lo = idx;
  let hi = idx;
  while (lo > 0 && distFrom(lo - 1) < halfWindowM) lo--;
  while (hi < chain.length - 1 && distFrom(hi + 1) < halfWindowM) hi++;
  const clipped = chain.slice(lo, hi + 1);
  if (clipped.length < 2) return null;
  const simplified = rdp(clipped, 1.5 * scale).map(([x, z]) => [
    +x.toFixed(2),
    +z.toFixed(2),
  ]);
  const taggedWidths = ways
    .map((way) => parsePositive(way.tags?.width))
    .filter((width) => width != null)
    .sort((a, b) => a - b);
  const widthMeters = taggedWidths.length
    ? taggedWidths[Math.floor(taggedWidths.length / 2)]
    : null;
  const HEADING_WINDOW_M = 60;
  const anchorIdx = idx - lo;
  const distAlong = (i) =>
    Math.hypot(
      clipped[i][0] - clipped[anchorIdx][0],
      clipped[i][1] - clipped[anchorIdx][1],
    );
  let ai = anchorIdx;
  let bi = anchorIdx;
  while (ai > 0 && distAlong(ai - 1) < HEADING_WINDOW_M) ai--;
  while (bi < clipped.length - 1 && distAlong(bi + 1) < HEADING_WINDOW_M)
    bi++;
  if (ai === anchorIdx && ai > 0) ai--;
  if (bi === anchorIdx && bi < clipped.length - 1) bi++;
  const a = clipped[ai];
  const b = clipped[bi];
  const headingDeg = +(
    (Math.atan2(b[0] - a[0], b[1] - a[1]) * 180) /
    Math.PI
  ).toFixed(1);
  return { points: simplified, headingDeg, ...(widthMeters ? { widthMeters } : {}) };
}

/**
 * Extract World/map features along a route path from the shared OSM corridor
 * and Region patch catalogs in a single consistent stage:
 * - intersections, turnIntersections, signals (with overpass exclusions applied once)
 * - roadSections, elevations (overpasses + flat-deck bridges), bridges, rivers, railStructures
 * - extraRoads projected onto the route path
 */
export function extractWorldRouteFeatures({
  route = {},
  osmSource = {},
  region = {},
  patches = {},
} = {}) {
  const path = route.path ?? [];
  if (path.length < 2) {
    return {
      roadSections: [],
      elevations: [],
      intersections: [],
      turnIntersections: [],
      signals: [],
      bridges: [],
      rivers: [],
      railStructures: [],
      extraRoads: [],
    };
  }

  const tuning = region.pipelineDefaults ?? {};
  const scale = Number(route.scale ?? osmSource.scale ?? tuning.SCALE ?? 1);
  const origin = route.projOrigin ?? osmSource.projOrigin ?? region.projOrigin ?? [34.9746902, 135.7422893];
  const roadTypes = tuning.ROAD_TYPES ?? [
    "primary", "secondary", "tertiary", "unclassified", "residential", "service",
  ];
  const laneWidth = Number(tuning.LANE_W ?? 3.2);
  const crossStreetArmLen = Number(tuning.CROSS_STREET_ARM_LEN ?? 100);
  const crossStreetArmMin = Number(tuning.CROSS_STREET_ARM_MIN ?? 15);

  const structPatches = patches.structures ?? {};
  const ixPatches = patches.intersections ?? {};
  const allBridges = structPatches.BRIDGES ?? [];
  const allHighwayCrossings = structPatches.HIGHWAY_CROSSINGS ?? [];
  const allOverpasses = structPatches.OVERPASSES ?? [];
  const railwayClassification = structPatches.RAILWAY_CLASSIFICATION ?? {};
  const expresswayDefaults = structPatches.EXPRESSWAY_VIADUCT_DEFAULTS ?? {};

  const intersectionOverrides = (ixPatches.INTERSECTION_OVERRIDES ?? []).map((entry) => ({
    ...entry,
    ...(entry.arms
      ? {
          arms: entry.arms.map((arm) => ({
            ...arm,
            length: arm.length ?? crossStreetArmLen,
          })),
        }
      : {}),
  }));
  const allTurnOverrides = ixPatches.TURN_OVERRIDES ?? [];
  const allForcePlainCurves = ixPatches.FORCE_PLAIN_CURVE_ANCHORS ?? [];

  const cumLen = [0];
  for (let i = 1; i < path.length; i++) {
    cumLen.push(
      cumLen[i - 1] +
        Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]),
    );
  }
  const totalLength = cumLen.at(-1);

  const projectedRoads = (osmSource.roads ?? [])
    .filter((road) => !road.nonMajorService && isMajorRoad(road.tags ?? {}, roadTypes) && (road.points?.length ?? 0) > 1)
    .map((road) => ({
      id: road.id,
      tags: road.tags ?? {},
      pts: road.points,
    }));

  // 1. Corridor-filter region catalogs against the route's XZ path
  const bridgesCatalog = allBridges.filter((b) => {
    if (!b?.anchor) return false;
    const pt = projectLatLon(b.anchor, origin, scale);
    return minDistanceToXZPathMeters(pt[0], pt[1], path) <= 60;
  });
  const highwayCrossings = allHighwayCrossings.filter((hc) => {
    if (!hc?.anchor) return false;
    const pt = projectLatLon(hc.anchor, origin, scale);
    return minDistanceToXZPathMeters(pt[0], pt[1], path) <= (expresswayDefaults.maxProjectionErrorM ?? 60);
  });
  const turnOverrides = allTurnOverrides.filter((ov) => {
    if (!ov?.anchor) return false;
    const pt = projectLatLon(ov.anchor, origin, scale);
    return minDistanceToXZPathMeters(pt[0], pt[1], path) <= 80;
  });
  const forcePlainCurveAnchors = allForcePlainCurves.filter((anchor) => {
    if (!anchor) return false;
    const pt = projectLatLon(anchor, origin, scale);
    return minDistanceToXZPathMeters(pt[0], pt[1], path) <= 80;
  });

  // 2. Railways & highway viaducts
  const railStructures = railwayMetadata(
    path,
    cumLen,
    osmSource.railways ?? [],
    0,
    totalLength,
    railwayClassification,
  );
  for (const hc of highwayCrossings) {
    const pt = projectLatLon(hc.anchor, origin, scale);
    const { s, dist } = projectToPath(path, cumLen, pt, 0);
    if (dist > (expresswayDefaults.maxProjectionErrorM ?? 60)) {
      console.warn(
        `  警告: 名神高速クロッシングの射影誤差 ${dist.toFixed(0)}m @ ${hc.name}`,
      );
      continue;
    }
    railStructures.push({
      kind: "expressway-viaduct",
      name: hc.name,
      s: +s.toFixed(1),
      heading: +(routeHeadingAt(path, cumLen, s) + Math.PI / 2).toFixed(4),
      length: hc.length ?? expresswayDefaults.length,
      width: expresswayDefaults.width,
      lanesEachWay: expresswayDefaults.lanesEachWay,
      layer: expresswayDefaults.layer,
    });
  }
  railStructures.sort((a, b) => a.s - b.s);

  // 3. Raw intersections & traffic signal candidates
  const { intersections: rawIntersections, signals: signalsRaw } = extractRoadsAndSignals(
    path,
    cumLen,
    projectedRoads,
    osmSource.trafficSignals ?? [],
    intersectionOverrides,
    { crossStreetArmMin, crossStreetArmLen },
  );

  // 4. Overpass elevations & single-stage overpass exclusion
  const elevations = [];
  const overpassSpans = [];
  const railJR = railStructures.find((r) => r.kind === "conventional-underpass");
  if (railJR) {
    for (const overpass of allOverpasses) {
      const startIx = rawIntersections.find(
        (ix) => ix.name === overpass.startIntersection && ix.s < railJR.s,
      );
      if (!startIx) continue;
      const endIx = rawIntersections.find(
        (ix) => ix.name === overpass.endIntersection && ix.s > railJR.s,
      );
      const from = +(startIx.s + overpass.fromOffsetM).toFixed(1);
      const peak = +railJR.s.toFixed(1);
      const to = endIx
        ? +(endIx.s + overpass.toOffsetM).toFixed(1)
        : +(railJR.toS + overpass.fallbackToOffsetM).toFixed(1);
      Object.assign(railJR, {
        bridgeFromS: from,
        bridgeToS: to,
        approachIn: 0,
        approachOut: 0,
        deckHalf: overpass.deckHalf,
      });
      elevations.push({
        name: overpass.name,
        profile: "single-crest",
        from,
        peak,
        to,
        height: overpass.height,
        riseStartGrade: overpass.riseStartGrade,
        fallPower: overpass.fallPower,
        approachIn: 0,
        approachOut: 0,
        laneOverride: overpass.laneOverride,
        autoEntryFrom: +startIx.s.toFixed(1),
      });
      overpassSpans.push({ from, to });
    }
  }

  const withinOverpass = (s) =>
    Number.isFinite(Number(s))
    && overpassSpans.some((ov) => Number(s) >= ov.from - 1e-6 && Number(s) <= ov.to + 1e-6);

  const crossesOverpass = (span) =>
    withinOverpass(span.s)
    || withinOverpass(span.sIn)
    || withinOverpass(span.sOut)
    || overpassSpans.some((ov) => Number(span.sIn) < ov.to && Number(span.sOut) > ov.from);

  // Exclude grade-separated overpass crossings once and consistently here.
  const intersections = rawIntersections
    .filter((ix) => !withinOverpass(ix.s))
    .map(({ dist, ...ix }) => ix);

  // 5. Bridges, rivers, and flat-deck structural spans
  const riverLines = new Map(
    bridgesCatalog.map((b) => [
      b.name,
      extractRiverLineXZ(
        osmSource.riverWays ?? [],
        b.river,
        projectLatLon(b.anchor, origin, scale),
        scale,
        b.riverHalfWindowM ?? 220,
      ),
    ]),
  );
  const bridges = bridgesCatalog.map(({ name, anchor, realLength, river }) => {
    const pt = projectLatLon(anchor, origin, scale);
    const { s } = projectToPath(path, cumLen, pt, 0);
    return {
      name,
      s: +s.toFixed(1),
      length: +(realLength * scale).toFixed(1),
      river,
      riverHeadingDeg: riverLines.get(name)?.headingDeg ?? null,
    };
  });
  const rivers = bridgesCatalog
    .map(({ name, river }) => {
      const line = riverLines.get(name);
      return line && { bridgeName: name, river, ...line };
    })
    .filter(Boolean);

  for (const b of bridges) {
    const halfLength = b.length / 2;
    elevations.push({
      name: `${b.name}(flat deck)`,
      profile: "flat-deck",
      from: +(b.s - halfLength).toFixed(2),
      to: +(b.s + halfLength).toFixed(2),
      approachIn: 0,
      approachOut: 0,
    });
  }

  // 6. Signals (exclude overpass spans and structure decks)
  const signals = signalsRaw.filter(
    (sig) =>
      !withinOverpass(sig.s) &&
      !elevations.some(
        (e) =>
          sig.s > e.from - e.approachIn + 5 && sig.s < e.to + e.approachOut - 5,
      ),
  );

  // 7. Turn spans & lane sections
  const turnSpans = (route.turnCorners ?? [])
    .map((c) => {
      const sIn = projectToPath(path, cumLen, c.t1, 0).s;
      return { sIn, sOut: projectToPath(path, cumLen, c.t2, sIn).s, corner: c };
    })
    .filter((span) => !crossesOverpass(span));

  const roadSections = buildLaneSections(
    path,
    cumLen,
    projectedRoads,
    turnSpans,
    intersections,
    elevations,
    laneWidth,
  );

  const secAt = (s) =>
    roadSections.find((x) => s >= x.from && s < x.to) ??
    roadSections.at(-1) ??
    { wL: 4, wR: 4 };
  const hwAtS = (s) => Math.max(secAt(s).wL, secAt(s).wR);

  // 8. Turn intersections (matched against intersections, overrides, plain curves)
  const turnIntersectionsAll = turnSpans.map(({ sIn, sOut, corner: c }) => {
    const sMid = projectToPath(path, cumLen, c.vertex, sIn).s;
    let cross = null;
    for (const ix of intersections) {
      if (
        Math.abs(ix.s - sMid) < 30 &&
        (!cross || Math.abs(ix.s - sMid) < Math.abs(cross.s - sMid))
      )
        cross = ix;
    }
    if (cross) intersections.splice(intersections.indexOf(cross), 1);
    return {
      s: +sMid.toFixed(1),
      sIn: +sIn.toFixed(1),
      sOut: +sOut.toFixed(1),
      x: +c.vertex[0].toFixed(2),
      z: +c.vertex[1].toFixed(2),
      headingIn: +Math.atan2(c.u1[0], c.u1[1]).toFixed(4),
      headingOut: +Math.atan2(c.u2[0], c.u2[1]).toFixed(4),
      angleDeg: +((c.angle * 180) / Math.PI).toFixed(1),
      d: +c.d.toFixed(1),
      hwIn: +hwAtS(Math.max(0, sIn - 1)).toFixed(1),
      hwOut: +hwAtS(sOut + 1).toFixed(1),
      crossName: cross?.name ?? "",
      crossWidth: cross?.width ?? 8,
      crossLanes: cross?.lanes ?? 2,
    };
  });

  for (const ov of turnOverrides) {
    const pt = projectLatLon(ov.anchor, origin, scale);
    let best = null;
    for (const t of turnIntersectionsAll) {
      const d = Math.hypot(t.x - pt[0], t.z - pt[1]);
      if (d < 45 && (!best || d < best.d)) best = { t, d };
    }
    if (!best) {
      console.warn(
        `  警告: TURN_OVERRIDES のアンカーに一致する右左折交差点がない: [${ov.anchor}]`,
      );
      continue;
    }
    if (ov.stubInHw != null) best.t.stubInHw = ov.stubInHw;
    if (ov.stubInLen != null) best.t.stubInLen = ov.stubInLen;
    if (ov.crossWidth != null) best.t.crossWidth = ov.crossWidth;
    if (ov.crossLanes != null) best.t.crossLanes = ov.crossLanes;
    if (ov.crossName != null && !best.t.crossName)
      best.t.crossName = ov.crossName;
    if (ov.stubInHeadingDeg != null)
      best.t.stubInHeadingDeg = ov.stubInHeadingDeg;
    if (ov.stubBackLen != null) best.t.stubBackLen = ov.stubBackLen;
  }

  const forcePlainCurve = forcePlainCurveAnchors.map((a) =>
    projectLatLon(a, origin, scale),
  );
  const turnIntersections = turnIntersectionsAll.filter((t) => {
    const isForced = forcePlainCurve.some(
      (pt) => Math.hypot(t.x - pt[0], t.z - pt[1]) < 25,
    );
    if (isForced)
      console.log(
        `  実交差道路なしのため交差点描画を省略(道なりカーブとして扱う): s=${t.s}`,
      );
    return !isForced;
  });

  // 9. Extra roads projected onto this route's path
  const extraRoads = (osmSource.extraRoads ?? [])
    .filter((road) => (road.points?.length ?? 0) >= 2)
    .map((road) => {
      const merge = projectToPath(path, cumLen, road.points.at(-1), 0);
      if (merge.dist > 50) return null;
      return {
        ...road,
        mergeS: +merge.s.toFixed(1),
      };
    })
    .filter(Boolean);

  return {
    roadSections,
    elevations,
    intersections,
    turnIntersections,
    signals,
    bridges,
    rivers,
    railStructures,
    extraRoads,
  };
}
