// 京都市バス実在系統の路線グラフコンパイラ・時刻表スケジューラ。
// Region定義(bus-routes.json)をWorld走行ネットワーク(trafficGraph)へ解決し、
// 世界時刻(clockSec)に同期した運行便の出現位置を算出する。

const LOCAL_HIGHWAYS = new Set([
  "residential",
  "unclassified",
  "service",
  "living_street",
  "track",
]);

const LOCAL_ROAD_PENALTY = 12.0;
const TURN_PENALTY_M = 12.0;
const UTURN_PENALTY_M = 10000.0;
const NON_LEFTMOST_LANE_PENALTY_M = 80.0;
const NON_LEFTMOST_DIST_FACTOR = 0.45;
const LANE_CHANGE_COST_M = 15.0;
const DEFAULT_SCHEDULED_SPEED_KMH = 16;

class MinHeap {
  constructor() {
    this.items = [];
  }

  get size() {
    return this.items.length;
  }

  push(item) {
    const items = this.items;
    items.push(item);
    let idx = items.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (items[parent].cost <= items[idx].cost) break;
      const tmp = items[parent];
      items[parent] = items[idx];
      items[idx] = tmp;
      idx = parent;
    }
  }

  pop() {
    const items = this.items;
    if (items.length === 0) return null;
    const top = items[0];
    const last = items.pop();
    if (items.length > 0) {
      items[0] = last;
      let idx = 0;
      const len = items.length;
      while (true) {
        const left = idx * 2 + 1;
        const right = left + 1;
        let smallest = idx;
        if (left < len && items[left].cost < items[smallest].cost) smallest = left;
        if (right < len && items[right].cost < items[smallest].cost) smallest = right;
        if (smallest === idx) break;
        const tmp = items[idx];
        items[idx] = items[smallest];
        items[smallest] = tmp;
        idx = smallest;
      }
    }
    return top;
  }
}

function isLocalRoad(edge, corridorRoadNames = null) {
  if (!edge) return false;
  if (edge.name && corridorRoadNames?.has(edge.name)) return false;
  return LOCAL_HIGHWAYS.has(edge.highway);
}

function roadCostMultiplier(edge, corridorRoadNames = null) {
  return isLocalRoad(edge, corridorRoadNames) ? LOCAL_ROAD_PENALTY : 1.0;
}

function normalizeWaypoint(wp) {
  if (Array.isArray(wp)) {
    return {
      x: Number(wp[0]),
      z: Number(wp[1]),
      dx: Number(wp[2] ?? 0),
      dz: Number(wp[3] ?? 0),
    };
  }
  return {
    x: Number(wp?.x),
    z: Number(wp?.z),
    dx: Number(wp?.dx ?? 0),
    dz: Number(wp?.dz ?? 0),
    roadName: wp?.roadName,
    wayId: wp?.wayId == null ? null : Number(wp.wayId),
  };
}

function matchesWaypointRoad(edge, waypoint) {
  return (waypoint.roadName == null || edge.name === waypoint.roadName)
    && (waypoint.wayId == null || Number(edge.wayId) === waypoint.wayId);
}

/** `"HH:MM"` または `"HH:MM:SS"` 形式の日時文字列を0時基準の秒へ変換する。 */
export function parseClockSec(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3] ?? 0);
  if (hours < 0 || hours > 36 || minutes < 0 || minutes > 59 || seconds < 0 || seconds > 59) {
    return null;
  }
  return hours * 3600 + minutes * 60 + seconds;
}

/** ウェイポイント座標・進行方向に適合するグラフエッジ候補をスコア順で返す。 */
function findCandidateEdges(
  runtime,
  waypoint,
  corridorRoadNames,
  allowTerminalEdge,
  maxRadiusM = 45,
  limit = 8,
) {
  const { x: wx, z: wz, dx: dirX, dz: dirZ } = waypoint;
  const dirLen = Math.hypot(dirX, dirZ);
  const ndx = dirLen > 1e-6 ? dirX / dirLen : 0;
  const ndz = dirLen > 1e-6 ? dirZ / dirLen : 0;
  const hasDir = dirLen > 1e-6;
  const candidates = [];

  for (const edge of runtime.edgeById?.values() ?? []) {
    if (!matchesWaypointRoad(edge, waypoint)) continue;
    if (!edge.busOnly && !allowTerminalEdge && !runtime.continuingEdgeIds?.has(edge.id)) continue;
    const path = runtime.paths?.get(edge.id);
    const pts = path?.points ?? edge.points;
    if (!pts || pts.length < 2) continue;

    let bestDist = Infinity;
    let bestAlign = 1;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const sx = b[0] - a[0];
      const sz = b[2] - a[2];
      const segLenSq = sx * sx + sz * sz;
      if (!(segLenSq > 1e-9)) continue;
      const t = Math.max(0, Math.min(1, ((wx - a[0]) * sx + (wz - a[2]) * sz) / segLenSq));
      const px = a[0] + sx * t;
      const pz = a[2] + sz * t;
      const dist = Math.hypot(wx - px, wz - pz);
      if (dist > maxRadiusM) continue;

      let align = 1;
      if (hasDir) {
        const segLen = Math.sqrt(segLenSq);
        align = (sx * ndx + sz * ndz) / segLen;
        if (align < -0.2) continue;
      }

      if (dist < bestDist || (Math.abs(dist - bestDist) <= 0.5 && align > bestAlign)) {
        bestDist = dist;
        bestAlign = align;
      }
    }

    if (bestDist <= maxRadiusM) {
      const fromLeft = Math.max(0, (edge.laneCount ?? 1) - 1 - (edge.lane ?? 0));
      const score =
        bestDist +
        (hasDir ? (1 - bestAlign) * 28 : 0) +
        fromLeft * 35 +
        (isLocalRoad(edge, corridorRoadNames) ? 45 : 0);
      candidates.push({ edgeId: edge.id, dist: bestDist, align: bestAlign, score });
    }
  }

  candidates.sort((a, b) => a.score - b.score);
  return candidates.slice(0, limit);
}

/**
 * ウェイポイント層 `(wpIndex, edgeId)` 上の多層ダイクストラ探索。
 * 各ウェイポイント近傍の短い交差道路への誤進入(局所最小)を防ぎ、
 * 全ウェイポイントを通過する大域的最小コスト経路を求める。
 */
function compileServiceSequence(runtime, waypoints, corridorRoadNames = null) {
  if (!Array.isArray(waypoints) || waypoints.length < 2) return null;

  const normalizedWaypoints = waypoints.map(normalizeWaypoint);
  const terminal = normalizedWaypoints.at(-1);
  const hasTerminalRoad = terminal.roadName != null || terminal.wayId != null;
  const hasTerminalDirection = terminal.dx !== 0 || terminal.dz !== 0;
  const candidateLists = normalizedWaypoints.map((norm, index) => {
    const allowTerminalEdge = index === waypoints.length - 1 && hasTerminalRoad;
    const tight = findCandidateEdges(runtime, norm, corridorRoadNames, allowTerminalEdge);
    return tight.length > 0
      ? tight
      : findCandidateEdges(runtime, norm, corridorRoadNames, allowTerminalEdge, 110);
  });
  if (candidateLists.some((list) => list.length === 0)) return null;

  const targetLayer = candidateLists.length - 1;
  const candMaps = candidateLists.map(
    (list) => new Map(list.map((c) => [c.edgeId, c])),
  );

  const dist = new Map();
  const prev = new Map();
  const visited = new Set();
  const heap = new MinHeap();

  for (const startCand of candidateLists[0]) {
    const key = `0:${startCand.edgeId}`;
    dist.set(key, startCand.score);
    heap.push({ key, wpIndex: 0, edgeId: startCand.edgeId, cost: startCand.score });
  }

  while (heap.size > 0) {
    const cur = heap.pop();
    if (!cur || visited.has(cur.key)) continue;
    visited.add(cur.key);

    if (cur.wpIndex === targetLayer) {
      const sequence = [];
      let traceKey = cur.key;
      while (traceKey != null) {
        const colon = traceKey.indexOf(":");
        const edgeId = traceKey.slice(colon + 1);
        if (sequence.at(-1) !== edgeId) sequence.push(edgeId);
        traceKey = prev.get(traceKey) ?? null;
      }
      sequence.reverse();
      return { sequence, cost: cur.cost };
    }

    const fromHeading = runtime.edgeEndHeading?.get(cur.edgeId);
    const connectors = runtime.connectorsByEdge?.get(cur.edgeId) ?? [];

    for (const connector of connectors) {
      const nextId = connector.to;
      const toEdge = runtime.edgeById?.get(nextId);
      const toPath = runtime.paths?.get(nextId);
      if (!toEdge || !toPath) continue;
      const nextCand = candMaps[cur.wpIndex + 1].get(nextId);
      if (!toEdge.busOnly && !runtime.continuingEdgeIds?.has(nextId)) {
        // A clipped road can end in several one-way segments outside the through-traffic core.
        if (cur.wpIndex + 1 !== targetLayer || !hasTerminalRoad || !matchesWaypointRoad(toEdge, terminal)) continue;
        const first = toPath.points[0], last = toPath.points.at(-1);
        const forward = (last[0] - first[0]) * terminal.dx + (last[2] - first[2]) * terminal.dz;
        if (hasTerminalDirection ? !(forward > 0) : !nextCand) continue;
      }

      let stepCost = (toPath.length || 10) * roadCostMultiplier(toEdge, corridorRoadNames);
      const fromLeft = Math.max(0, (toEdge.laneCount ?? 1) - 1 - (toEdge.lane ?? 0));
      stepCost += fromLeft * (NON_LEFTMOST_LANE_PENALTY_M + (toPath.length || 10) * NON_LEFTMOST_DIST_FACTOR);
      if (connector.laneChange) stepCost += LANE_CHANGE_COST_M;
      if (runtime.isTurnConnector?.(connector)) stepCost += TURN_PENALTY_M;

      const toHeading = runtime.edgeStartHeading?.get(nextId);
      if (
        Number.isFinite(fromHeading) &&
        Number.isFinite(toHeading) &&
        runtime.isUturnHeadingChange?.(fromHeading, toHeading)
      ) {
        stepCost += UTURN_PENALTY_M;
      }

      const nextWpIndex = nextCand ? cur.wpIndex + 1 : cur.wpIndex;
      const nextCost = cur.cost + stepCost + (nextCand ? nextCand.score : 0);
      const nextKey = `${nextWpIndex}:${nextId}`;

      if (!visited.has(nextKey) && nextCost < (dist.get(nextKey) ?? Infinity)) {
        dist.set(nextKey, nextCost);
        prev.set(nextKey, cur.key);
        heap.push({ key: nextKey, wpIndex: nextWpIndex, edgeId: nextId, cost: nextCost });
      }
    }
  }

  return null;
}

function expandSchedule(schedule, durationSec, serviceId) {
  if (!schedule || typeof schedule !== "object") return [];
  const departSecs = new Set();

  if (Array.isArray(schedule.departures)) {
    for (const raw of schedule.departures) {
      const sec = parseClockSec(raw);
      if (sec != null) departSecs.add(sec);
    }
  }

  const firstSec = parseClockSec(schedule.first);
  const lastSec = parseClockSec(schedule.last);
  const headwayMin = Number(schedule.headwayMin ?? schedule.intervalMin);
  if (firstSec != null && lastSec != null && Number.isFinite(headwayMin) && headwayMin > 0) {
    const stepSec = Math.round(headwayMin * 60);
    for (let t = firstSec; t <= lastSec; t += stepSec) {
      departSecs.add(t);
    }
  }

  const sorted = [...departSecs].sort((a, b) => a - b);
  return sorted.map((departSec) => ({
    tripId: `${serviceId}@${departSec}`,
    serviceId,
    departSec,
    endSec: departSec + durationSec,
  }));
}

function sampleAlongSequence(runtime, service, distM) {
  const segments = service.segments ?? service.edgeSlots;
  if (!segments?.length) return null;
  const clamped = Math.max(0, Math.min(service.totalLength, distM));
  let seg = segments[segments.length - 1];
  for (let i = 0; i < segments.length; i++) {
    if (clamped <= segments[i].cumEnd || i === segments.length - 1) {
      seg = segments[i];
      break;
    }
  }
  const localDist = Math.max(0, Math.min(seg.path.length, clamped - seg.cumStart));
  const pose = runtime.sample(seg.path, localDist);
  if (!pose) return null;
  const sequenceIndex = seg.edgeIndex ?? seg.index ?? 0;
  return {
    startPath: seg.path,
    startDistance: localDist,
    sequenceIndex,
    x: pose.x,
    z: pose.z,
    heading: pose.heading,
  };
}

function isPlayerOwnTrip(service, trip, playerService) {
  if (!playerService?.routeId) return false;
  if (service.serviceRouteId !== playerService.routeId) return false;
  if (!Number.isFinite(playerService.departureTimeSec)) return false;
  return Math.abs(trip.departSec - playerService.departureTimeSec) <= 90;
}

function compileServiceStops(def, edgeSlots, totalLength, scheduledSpeedMs, stopCatalog) {
  if (!Array.isArray(stopCatalog) || !stopCatalog.length || !edgeSlots.length) return [];
  const offsetsMin = def.stopOffsetsMin && typeof def.stopOffsetsMin === "object" ? def.stopOffsetsMin : null;
  const allowedNames = Array.isArray(def.stopNames)
    ? new Set(def.stopNames)
    : offsetsMin
      ? new Set(Object.keys(offsetsMin))
      : null;
  const excludedNames = Array.isArray(def.excludedStops) ? new Set(def.excludedStops) : null;
  const dwellSec = Number(def.dwellSec) > 0 ? Number(def.dwellSec) : 8;
  const bestByName = new Map();
  const platformOverrides = new Set(stopCatalog
    .filter((stop) => stop?.services?.includes(def.id))
    .map((stop) => stop.name));

  for (const stop of stopCatalog) {
    if (!stop?.name) continue;
    if (Array.isArray(stop.services) && !stop.services.includes(def.id)) continue;
    if (!stop.services && platformOverrides.has(stop.name)) continue;
    if (allowedNames && !allowedNames.has(stop.name)) continue;
    if (excludedNames?.has(stop.name)) continue;
    const sx = Number(stop.x ?? stop.platform?.[0]);
    const sz = Number(stop.z ?? stop.platform?.[1]);
    if (!Number.isFinite(sx) || !Number.isFinite(sz)) continue;

    let best = null;
    for (const slot of edgeSlots) {
      const pts = slot.path.points;
      const cum = slot.path.cumulative;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const dx = b[0] - a[0];
        const dz = b[2] - a[2];
        const lenSq = dx * dx + dz * dz;
        if (!(lenSq > 1e-9)) continue;
        const t = Math.max(0, Math.min(1, ((sx - a[0]) * dx + (sz - a[2]) * dz) / lenSq));
        const px = a[0] + dx * t;
        const pz = a[2] + dz * t;
        const dist = Math.hypot(sx - px, sz - pz);
        if (dist > 32) continue;
        const localDist = cum[i] + Math.sqrt(lenSq) * t;
        const cumDist = slot.cumStart + localDist;
        if (cumDist < 20 && stop.name !== def.originStop) continue;
        if (cumDist > totalLength - 20 && stop.name !== def.terminalStop) continue;
        if (!best || dist < best.dist) {
          best = {
            name: stop.name,
            edgeId: slot.edgeId,
            edgeIndex: slot.index,
            localDist,
            cumDist,
            dist,
          };
        }
      }
    }
    if (!best) continue;
    const prev = bestByName.get(best.name);
    if (!prev || best.dist < prev.dist) {
      bestByName.set(best.name, best);
    }
  }

  const matched = [...bestByName.values()].map((best) => {
    const offsetMin = offsetsMin && offsetsMin[best.name] != null ? Number(offsetsMin[best.name]) : NaN;
    const hasExplicitOffset = Number.isFinite(offsetMin);
    const offsetSec = hasExplicitOffset
      ? Math.round(offsetMin * 60)
      : Math.round(best.cumDist / scheduledSpeedMs);
    return {
      name: best.name,
      edgeId: best.edgeId,
      edgeIndex: best.edgeIndex,
      localDist: best.localDist,
      cumDist: best.cumDist,
      offsetSec,
      dwellSec,
      hasExplicitOffset,
    };
  });

  matched.sort((a, b) => a.cumDist - b.cumDist);
  const deduped = [];
  for (const s of matched) {
    if (deduped.length && Math.abs(s.cumDist - deduped.at(-1).cumDist) < 55) {
      if (!deduped.at(-1).hasExplicitOffset && s.hasExplicitOffset) {
        deduped[deduped.length - 1] = s;
      }
      continue;
    }
    deduped.push(s);
  }
  return deduped.map(({ hasExplicitOffset, ...stop }) => stop);
}

function buildTimeDistanceProfile(def, stops, totalLength, scheduledSpeedMs) {
  const knots = [{ t: 0, d: 0 }];
  const offsetsMin = def.stopOffsetsMin && typeof def.stopOffsetsMin === "object"
    ? def.stopOffsetsMin
    : null;
  if (offsetsMin) {
    for (const stop of stops) {
      const rawMin = offsetsMin[stop.name];
      const offMin = rawMin != null ? Number(rawMin) : NaN;
      if (!Number.isFinite(offMin)) continue;
      const departT = Math.round(offMin * 60);
      const prev = knots.at(-1);
      if (stop.cumDist <= prev.d + 0.1 || departT <= prev.t + 0.1) continue;
      const dwell = Number(stop.dwellSec) > 0 ? Number(stop.dwellSec) : 0;
      const arriveT = Math.min(departT, Math.max(prev.t + 0.5, departT - dwell));
      knots.push({ t: arriveT, d: stop.cumDist });
      if (departT > arriveT) {
        knots.push({ t: departT, d: stop.cumDist });
      }
    }
    const offValues = Object.values(offsetsMin).map(Number).filter(Number.isFinite);
    const maxOffsetSec = offValues.length ? Math.round(Math.max(...offValues) * 60) : NaN;
    const prev = knots.at(-1);
    const endT = Number.isFinite(maxOffsetSec) && maxOffsetSec > prev.t
      ? maxOffsetSec
      : prev.t + Math.max(0, totalLength - prev.d) / scheduledSpeedMs;
    knots.push({ t: endT, d: totalLength });
  } else {
    for (const stop of stops) {
      const prev = knots.at(-1);
      if (stop.cumDist <= prev.d + 0.1) continue;
      const travelSec = (stop.cumDist - prev.d) / scheduledSpeedMs;
      const arriveT = prev.t + Math.max(0.5, travelSec);
      const dwell = Number(stop.dwellSec) > 0 ? Number(stop.dwellSec) : 0;
      const departT = arriveT + dwell;
      stop.offsetSec = Math.round(departT);
      knots.push({ t: arriveT, d: stop.cumDist });
      if (dwell > 0) {
        knots.push({ t: departT, d: stop.cumDist });
      }
    }
    const prev = knots.at(-1);
    const endT = prev.t + Math.max(0, totalLength - prev.d) / scheduledSpeedMs;
    knots.push({ t: endT, d: totalLength });
  }
  return {
    knots,
    durationSec: knots.at(-1).t,
  };
}

function sampleDistanceAtElapsed(profile, elapsedSec) {
  const knots = profile?.knots;
  if (!knots?.length) return 0;
  if (elapsedSec <= knots[0].t) return knots[0].d;
  const last = knots.at(-1);
  if (elapsedSec >= last.t) return last.d;
  for (let i = 0; i < knots.length - 1; i++) {
    const a = knots[i];
    const b = knots[i + 1];
    if (elapsedSec <= b.t) {
      const span = b.t - a.t;
      if (!(span > 1e-6)) return b.d;
      const frac = Math.max(0, Math.min(1, (elapsedSec - a.t) / span));
      return a.d + (b.d - a.d) * frac;
    }
  }
  return last.d;
}

function buildArterialExitTail(runtime, sequence, maxMeters = 300, maxEdges = 10) {
  if (!runtime || !sequence?.length) return [];
  let cur = sequence.at(-1);
  const visited = new Set(sequence);
  const tail = [];
  let addedLen = 0;

  for (let step = 0; step < maxEdges && addedLen < maxMeters; step++) {
    const curEdge = runtime.edgeById?.get(cur);
    if (!curEdge) break;
    const fromH = runtime.edgeEndHeading?.get(cur);
    const outs = (runtime.connectorsByEdge?.get(cur) ?? []).filter((c) => {
      if (visited.has(c.to)) return false;
      const toEdge = runtime.edgeById?.get(c.to);
      if (!toEdge || !runtime.paths?.has(c.to)) return false;
      if (LOCAL_HIGHWAYS.has(toEdge.highway)) return false;
      const sameName = Boolean(curEdge.name && toEdge.name === curEdge.name);
      if (runtime.isTurnConnector?.(c) && !sameName) return false;
      const toH = runtime.edgeStartHeading?.get(c.to);
      if (
        Number.isFinite(fromH) &&
        Number.isFinite(toH) &&
        runtime.isUturnHeadingChange?.(fromH, toH)
      ) {
        return false;
      }
      return true;
    });
    if (!outs.length) break;

    outs.sort((a, b) => {
      const ea = runtime.edgeById.get(a.to);
      const eb = runtime.edgeById.get(b.to);
      const sa =
        (ea?.name === curEdge.name ? 0 : 10) +
        (runtime.isTurnConnector?.(a) ? 5 : 0) +
        (a.laneChange ? 1 : 0);
      const sb =
        (eb?.name === curEdge.name ? 0 : 10) +
        (runtime.isTurnConnector?.(b) ? 5 : 0) +
        (b.laneChange ? 1 : 0);
      return sa - sb;
    });

    const chosen = outs[0];
    cur = chosen.to;
    visited.add(cur);
    addedLen += runtime.paths.get(cur)?.length ?? 0;
    tail.push(cur);
  }
  return tail;
}

/**
 * 地域カタログ(`SERVICES[]`)を走行グラフへコンパイルし、
 * 現在時刻に応じた定時便の出現候補を返すコンパイラを構築する。
 */
export function compileBusRoutes(runtime, busRouteDefs) {
  const rawServices = busRouteDefs?.SERVICES ?? [];
  const corridorRoadNames = new Set(busRouteDefs?.CORRIDOR_ROADS ?? []);
  const stopCatalog = busRouteDefs?.STOPS ?? [];
  const services = [];
  const failedServiceIds = [];
  const missingScheduledStops = [];

  if (!runtime || !rawServices.length) {
    return {
      services,
      totalWeight: 0,
      failedServiceIds,
      missingScheduledStops,
      findDueBusSpawns: () => [],
    };
  }

  for (const def of rawServices) {
    const compiled = compileServiceSequence(runtime, def.waypoints, corridorRoadNames);
    if (!compiled || !compiled.sequence.length) {
      failedServiceIds.push(def.id);
      console.warn(
        `[busRoutes] 系統 "${def.id}" の経路コンパイルに失敗しました。`
        + ` driving-network.json が古い場合は "node tools/world/build-driving-network.mjs" で再生成してください。`,
      );
      continue;
    }

    const edgeSlots = [];
    const segments = [];
    let cum = 0;
    for (let i = 0; i < compiled.sequence.length; i++) {
      const edgeId = compiled.sequence[i];
      const edge = runtime.edgeById?.get(edgeId);
      const path = runtime.paths?.get(edgeId);
      if (!edge || !path) continue;
      const edgeIndex = edgeSlots.length;
      edgeSlots.push({
        index: edgeIndex,
        edgeId,
        edge,
        path,
        cumStart: cum,
        cumEnd: cum + path.length,
      });
      segments.push({
        kind: "edge",
        edgeIndex,
        id: edgeId,
        path,
        edge,
        cumStart: cum,
        cumEnd: cum + path.length,
      });
      cum += path.length;

      if (i + 1 < compiled.sequence.length) {
        const nextEdgeId = compiled.sequence[i + 1];
        const conn = (runtime.connectorsByEdge?.get(edgeId) ?? [])
          .find((c) => c.to === nextEdgeId);
        const connPath = conn ? runtime.paths?.get(conn.id) : null;
        if (conn && connPath && connPath.length > 0) {
          segments.push({
            kind: "connector",
            edgeIndex,
            nextEdgeIndex: edgeIndex + 1,
            id: conn.id,
            path: connPath,
            connector: conn,
            cumStart: cum,
            cumEnd: cum + connPath.length,
          });
          cum += connPath.length;
        }
      }
    }
    if (!edgeSlots.length || !(cum > 1)) {
      failedServiceIds.push(def.id);
      console.warn(
        `[busRoutes] 系統 "${def.id}" の走行セグメント構築に失敗しました。`
        + ` driving-network.json が古い場合は "node tools/world/build-driving-network.mjs" で再生成してください。`,
      );
      continue;
    }

    const speedKmh =
      Number(def.schedule?.scheduledSpeedKmh) > 0
        ? Number(def.schedule.scheduledSpeedKmh)
        : DEFAULT_SCHEDULED_SPEED_KMH;
    const scheduledSpeedMs = speedKmh / 3.6;
    const stops = compileServiceStops(def, edgeSlots, cum, scheduledSpeedMs, stopCatalog);
    if (def.stopOffsetsMin && typeof def.stopOffsetsMin === "object") {
      const entries = Object.entries(def.stopOffsetsMin)
        .map(([name, m]) => [name, Number(m)])
        .filter(([, m]) => Number.isFinite(m));
      if (entries.length >= 2) {
        const minOff = Math.min(...entries.map(([, m]) => m));
        const maxOff = Math.max(...entries.map(([, m]) => m));
        const compiledNames = new Set(stops.map((s) => s.name));
        for (const [name, off] of entries) {
          if (minOff < off && off < maxOff && !compiledNames.has(name)) {
            missingScheduledStops.push({ serviceId: def.id, stopName: name });
            console.warn(
              `[busRoutes] 系統 "${def.id}" の時刻表にある中間停留所 "${name}" が経路上で解決できませんでした。`,
            );
          }
        }
      }
    }

    const timeDistanceProfile = buildTimeDistanceProfile(def, stops, cum, scheduledSpeedMs);
    const durationSec = timeDistanceProfile.durationSec;
    const trips = expandSchedule(def.schedule, durationSec, def.id);
    const sequence = edgeSlots.map((slot) => slot.edgeId);
    const exitTail = def.terminalStop ? [] : buildArterialExitTail(runtime, sequence);

    services.push({
      id: def.id,
      serviceRouteId: def.serviceRouteId ?? null,
      routeNumber: String(def.routeNumber ?? def.route ?? ""),
      tariffKind: def.tariffKind ?? def.fareType ?? "uniform",
      headsign: def.headsign ?? null,
      weight: Number(def.weight ?? 1),
      sequence,
      exitSequence: [...sequence, ...exitTail],
      edgeSlots,
      edgeCumStarts: edgeSlots.map((slot) => slot.cumStart),
      segments,
      stops,
      totalLength: cum,
      compileCost: compiled.cost,
      scheduledSpeedMs,
      timeDistanceProfile,
      durationSec,
      trips,
    });
  }

  const totalWeight = services.reduce((sum, s) => sum + Math.max(0, s.weight), 0);

  /**
   * 世界時刻 `clockSec` 時点で運行中かつ自車周辺 `[minDist, maxDist]` m に存在する
   * 未スポーンの時刻表便を近い順に返す。
   */
  const findDueBusSpawns = (clockSec, busPoint, options = {}) => {
    if (!Number.isFinite(clockSec) || !Array.isArray(busPoint)) return [];
    const {
      spawnedTripIds = null,
      playerService = null,
      minDist = 70,
      maxDist = 920,
    } = options;
    const results = [];

    for (const service of services) {
      for (const trip of service.trips) {
        if (spawnedTripIds?.has(trip.tripId)) continue;
        if (isPlayerOwnTrip(service, trip, playerService)) continue;
        const elapsed = clockSec - trip.departSec;
        if (elapsed < 0 || elapsed > service.durationSec) continue;

        const progressDist = sampleDistanceAtElapsed(service.timeDistanceProfile, elapsed);
        if (service.totalLength - progressDist < 25) continue;

        const distM = Math.min(
          Math.max(0, service.totalLength - 25),
          progressDist,
        );
        const sampled = sampleAlongSequence(runtime, service, distM);
        if (!sampled) continue;

        const distanceToPlayer = Math.hypot(sampled.x - busPoint[0], sampled.z - busPoint[1]);
        if (distanceToPlayer < minDist || distanceToPlayer > maxDist) continue;

        let nextStopIndex = 0;
        while (
          nextStopIndex < service.stops.length &&
          service.stops[nextStopIndex].cumDist < distM - 1.0
        ) {
          nextStopIndex++;
        }

        results.push({
          tripId: trip.tripId,
          service,
          departSec: trip.departSec,
          elapsedSec: elapsed,
          distM,
          startPath: sampled.startPath,
          startDistance: sampled.startDistance,
          sequence: service.sequence,
          exitSequence: service.exitSequence,
          sequenceIndex: sampled.sequenceIndex,
          edgeCumStarts: service.edgeCumStarts,
          stops: service.stops,
          nextStopIndex,
          x: sampled.x,
          z: sampled.z,
          distanceToPlayer,
        });
      }
    }

    results.sort((a, b) => a.distanceToPlayer - b.distanceToPlayer);
    return results;
  };

  return {
    services,
    totalWeight,
    failedServiceIds,
    missingScheduledStops,
    findDueBusSpawns,
  };
}
