import { CFG } from "../../config.js";
import { clamp } from "./dynamics.js";
import { fitRightTurnPaths } from "./rightTurnPaths.js";

/**
 * コンパイル済み交通グラフのランタイム表現。
 * 車両は edge と turn connector を一つの経路列として先読みする。
 */
export function createGraphRuntime(trafficGraph) {
  const graph = trafficGraph ?? {};
  const edgeById = new Map((graph.edges ?? []).map((edge) => [edge.id, edge]));
  const nodeById = new Map((graph.nodes ?? []).map((node) => [node.id, node]));
  const connectorsByEdge = new Map();
  for (const connector of graph.connectors ?? []) {
    if (!connectorsByEdge.has(connector.from)) connectorsByEdge.set(connector.from, []);
    connectorsByEdge.get(connector.from).push(connector);
  }
  const uturnWindowMeters = 30;
  const angleDelta = (toHeading, fromHeading) => {
    let d = toHeading - fromHeading;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    return d;
  };
  const isUturnHeadingChange = (fromHeading, toHeading) => (
    Number.isFinite(fromHeading)
    && Number.isFinite(toHeading)
    && Math.abs(angleDelta(toHeading, fromHeading)) >= Math.PI * 0.72
  );
  const edgeHeadingMap = new Map();
  const edgeEndHeadingMap = new Map();
  for (const edge of graph.edges ?? []) {
    const pts = edge.points ?? [];
    if (pts.length < 2) continue;
    edgeHeadingMap.set(edge.id, Math.atan2(pts[1][0] - pts[0][0], pts[1][2] - pts[0][2]));
    const a = pts.at(-2), b = pts.at(-1);
    edgeEndHeadingMap.set(edge.id, Math.atan2(b[0] - a[0], b[2] - a[2]));
  }
  const connectorIsTurn = (connector) => {
    if (!connector) return false;
    if (typeof connector.turn === "boolean") return connector.turn;
    const points = connector.points ?? [];
    if (points.length < 4) return false;
    const h = (a, b) => Math.atan2(b[0] - a[0], b[2] - a[2]);
    return Math.abs(angleDelta(h(points.at(-2), points.at(-1)), h(points[0], points[1]))) > Math.PI / 5;
  };
  const edgeLength = (edge) => {
    const pts = edge?.points ?? [];
    let len = 0;
    for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][2] - pts[i - 1][2]);
    return len;
  };
  const edgeLengthMap = new Map((graph.edges ?? []).map((e) => [e.id, edgeLength(e)]));

  // Greatest fixed point of edges that always have a valid non-U-turn route into
  // another edge in the same set.  Spawning and routing inside this directed core
  // prevents agents from entering visible graph boundaries or U-turn-only stubs.
  const continuingEdgeIds = new Set((graph.edges ?? []).filter((edge) => !edge.busOnly).map((edge) => edge.id));
  let removedContinuingEdge = true;
  while (removedContinuingEdge) {
    removedContinuingEdge = false;
    for (const edgeId of [...continuingEdgeIds]) {
      const fromHeading = edgeEndHeadingMap.get(edgeId);
      const hasContinuation = (connectorsByEdge.get(edgeId) ?? []).some((connector) => {
        if (!continuingEdgeIds.has(connector.to)) return false;
        if (!connectorIsTurn(connector)) return true;
        const midLen = edgeLengthMap.get(connector.to) ?? Infinity;
        if (midLen >= uturnWindowMeters || !Number.isFinite(fromHeading)) return true;
        return (connectorsByEdge.get(connector.to) ?? []).some((c2) =>
          continuingEdgeIds.has(c2.to) && !isUturnHeadingChange(fromHeading, edgeHeadingMap.get(c2.to)),
        );
      });
      if (hasContinuation) continue;
      continuingEdgeIds.delete(edgeId);
      removedContinuingEdge = true;
    }
  }

  const paths = new Map();
  const tessellateBezier = (points, divisions = 24) => {
    if (!Array.isArray(points) || points.length !== 4) return points;
    const [a, ctrlA, ctrlB, b] = points;
    const result = [];
    for (let index = 0; index <= divisions; index++) {
      const t = index / divisions;
      const inv = 1 - t;
      const w0 = inv ** 3;
      const w1 = 3 * inv ** 2 * t;
      const w2 = 3 * inv * t ** 2;
      const w3 = t ** 3;
      result.push([
        w0 * a[0] + w1 * ctrlA[0] + w2 * ctrlB[0] + w3 * b[0],
        w0 * a[1] + w1 * ctrlA[1] + w2 * ctrlB[1] + w3 * b[1],
        w0 * a[2] + w1 * ctrlA[2] + w2 * ctrlB[2] + w3 * b[2],
      ]);
    }
    return result;
  };
  const locateSegment = (cumulative, target) => {
    const maxSeg = cumulative.length - 2;
    if (maxSeg <= 0) return 0;
    let lo = 0;
    let hi = maxSeg;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cumulative[mid + 1] < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const makePath = (id, points, extra = {}) => {
    if (!points || points.length < 2) return;
    const segCount = points.length - 1;
    const cumulative = [0];
    const segDx = new Float64Array(segCount);
    const segDz = new Float64Array(segCount);
    const segLen = new Float64Array(segCount);
    const segLenSq = new Float64Array(segCount);
    const segHeading = new Float64Array(segCount);
    const segPitch = new Float64Array(segCount);
    let isStraight = true;
    let firstHeading = 0;
    for (let i = 0; i < segCount; i++) {
      const a = points[i];
      const b = points[i + 1];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const dz = b[2] - a[2];
      const horiz = Math.hypot(dx, dz);
      cumulative.push(cumulative[i] + horiz);
      segDx[i] = dx;
      segDz[i] = dz;
      segLen[i] = horiz;
      segLenSq[i] = dx * dx + dz * dz;
      const h = Math.atan2(dx, dz);
      segHeading[i] = h;
      segPitch[i] = -Math.atan2(dy, horiz || 1);
      if (i === 0) firstHeading = h;
      else if (isStraight) {
        let dh = h - firstHeading;
        while (dh > Math.PI) dh -= Math.PI * 2;
        while (dh < -Math.PI) dh += Math.PI * 2;
        if (Math.abs(dh) > 1e-4) isStraight = false;
      }
    }
    return {
      id,
      points,
      cumulative,
      length: cumulative[segCount],
      segDx,
      segDz,
      segLen,
      segLenSq,
      segHeading,
      segPitch,
      isStraight,
      ...extra,
    };
  };
  for (const edge of graph.edges ?? []) {
    const item = makePath(edge.id, edge.points, { edge });
    if (item) paths.set(item.id, item);
  }
  for (const connector of graph.connectors ?? []) {
    const points = connector.zeroLength
      ? [connector.points[0], connector.points.at(-1)]
      : tessellateBezier(connector.points);
    const item = makePath(connector.id, points, { connector });
    if (item) paths.set(item.id, item);
  }
  const edgeStartHeading = new Map();
  const edgeEndHeading = new Map();
  for (const edge of graph.edges ?? []) {
    const path = paths.get(edge.id);
    if (!path || path.points.length < 2) continue;
    const p0 = path.points[0];
    const p1 = path.points[1];
    edgeStartHeading.set(edge.id, Math.atan2(p1[0] - p0[0], p1[2] - p0[2]));
    const a = path.points.at(-2);
    const b = path.points.at(-1);
    edgeEndHeading.set(edge.id, Math.atan2(b[0] - a[0], b[2] - a[2]));
  }
  const dividedTurns = fitRightTurnPaths({ paths, connectorsByEdge, edgeStartHeading, edgeEndHeading, nodeById,
    makePath, bezier: tessellateBezier });

  const pointInPolygon = (x, z, polygon) => {
    if (!Array.isArray(polygon) || polygon.length < 3) return false;
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      const a = polygon[i], b = polygon[j];
      if (!Array.isArray(a) || !Array.isArray(b)) continue;
      const ax = Number(a[0]), az = Number(a[1]);
      const bx = Number(b[0]), bz = Number(b[1]);
      if (![ax, az, bx, bz].every(Number.isFinite)) continue;
      if ((az > z) !== (bz > z) && x < ((bx - ax) * (z - az)) / (bz - az) + ax) {
        inside = !inside;
      }
    }
    return inside;
  };

  // 地域倍率はエッジの中央点で一度だけ判定し、経路選択から参照する。
  const regions = Array.isArray(CFG.traffic.regions) ? CFG.traffic.regions : [];
  const configuredDefaultMultiplier = Number(CFG.traffic.defaultRegionMultiplier);
  const defaultRegionMultiplier = Number.isFinite(configuredDefaultMultiplier)
    ? configuredDefaultMultiplier
    : 1;
  const regionMultipliers = new Map();
  for (const edge of graph.edges ?? []) {
    const points = edge.points ?? [];
    const midpoint = points[Math.floor(points.length / 2)];
    let multiplier = defaultRegionMultiplier;
    if (midpoint) {
      for (const region of regions) {
        if (!pointInPolygon(midpoint[0], midpoint[2], region?.polygon)) continue;
        const candidate = Number(region.multiplier);
        if (Number.isFinite(candidate)) multiplier = candidate;
        break;
      }
    }
    regionMultipliers.set(edge.id, multiplier);
  }
  const regionMultiplier = (edgeId) => regionMultipliers.get(edgeId) ?? defaultRegionMultiplier;

  const spawnEdges = [];
  const spawnEdgeIds = new Set();
  const addSpawnEdge = (edge) => {
    if (!edge || spawnEdgeIds.has(edge.id) || !paths.has(edge.id) || !continuingEdgeIds.has(edge.id)) return;
    spawnEdgeIds.add(edge.id);
    spawnEdges.push(edge);
  };
  const sinkNodeIds = new Set();
  const isDeadEndNode = (node) => {
    const incoming = node.incoming ?? [];
    const outgoing = node.outgoing ?? [];
    const connectedIds = [...incoming, ...outgoing];
    if (connectedIds.length > 2) return false;
    const wayIds = new Set();
    for (const edgeId of connectedIds) {
      const edge = edgeById.get(edgeId);
      if (!edge || edge.wayId == null) return false;
      wayIds.add(String(edge.wayId));
    }
    return wayIds.size === 1;
  };
  for (const node of graph.nodes ?? []) {
    const incoming = node.incoming ?? [];
    const outgoing = node.outgoing ?? [];
    const deadEnd = isDeadEndNode(node);
    if (outgoing.length > 0 && (incoming.length === 0 || deadEnd)) {
      for (const edgeId of outgoing) {
        addSpawnEdge(edgeById.get(edgeId));
      }
    }
    if (incoming.length > 0 && (outgoing.length === 0 || deadEnd)) sinkNodeIds.add(node.id);
  }
  // Include any continuing-core edge that receives zero continuing incoming connectors
  // (e.g. a boundary lane of a multi-lane carriageway whose start node also touches
  // a non-continuing edge or side street), preventing single-lane starvation.
  const hasRegularContinuingOut = new Set();
  for (const connector of graph.connectors ?? []) {
    if (connector.laneChange) continue;
    if (!continuingEdgeIds.has(connector.from) || !continuingEdgeIds.has(connector.to)) continue;
    hasRegularContinuingOut.add(connector.from);
  }
  const continuingInDegree = new Map();
  for (const connector of graph.connectors ?? []) {
    if (!continuingEdgeIds.has(connector.from) || !continuingEdgeIds.has(connector.to)) continue;
    if (connector.laneChange && hasRegularContinuingOut.has(connector.from)) continue;
    continuingInDegree.set(connector.to, (continuingInDegree.get(connector.to) ?? 0) + 1);
  }
  for (const edgeId of continuingEdgeIds) {
    if ((continuingInDegree.get(edgeId) ?? 0) === 0) {
      addSpawnEdge(edgeById.get(edgeId));
    }
  }

  const sample = (item, distance) => {
    if (!item) return null;
    const target = clamp(distance, 0, item.length);
    const i = locateSegment(item.cumulative, target);
    const span = item.cumulative[i + 1] - item.cumulative[i] || 1;
    const t = (target - item.cumulative[i]) / span;
    const a = item.points[i], b = item.points[i + 1];
    return {
      x: a[0] + (b[0] - a[0]) * t,
      y: a[1] + (b[1] - a[1]) * t,
      z: a[2] + (b[2] - a[2]) * t,
      heading: item.segHeading ? item.segHeading[i] : Math.atan2(b[0] - a[0], b[2] - a[2]),
      pitch: item.segPitch ? item.segPitch[i] : -Math.atan2(b[1] - a[1], Math.hypot(b[0] - a[0], b[2] - a[2]) || 1),
    };
  };

  const headingAt = (item, distance) => {
    if (!item) return 0;
    const target = clamp(distance, 0, item.length);
    const i = locateSegment(item.cumulative, target);
    if (item.segHeading) return item.segHeading[i];
    const a = item.points[i], b = item.points[i + 1];
    return Math.atan2(b[0] - a[0], b[2] - a[2]);
  };

  const isTurnConnector = (connector) => {
    if (!connector) return false;
    if (typeof connector.turn === "boolean") return connector.turn;
    // 明示的な turn フラグがない旧生成データとの互換性。
    const points = connector.points ?? [];
    if (points.length < 4) return false;
    const heading = (a, b) => Math.atan2(b[0] - a[0], b[2] - a[2]);
    let delta = heading(points.at(-2), points.at(-1)) - heading(points[0], points[1]);
    while (delta > Math.PI) delta -= Math.PI * 2;
    while (delta < -Math.PI) delta += Math.PI * 2;
    return Math.abs(delta) > Math.PI / 5 && Math.abs(delta) < Math.PI * 0.8;
  };

  /** 次エッジの highway と旋回可否から、Uターンを除いてコネクタを重み付きで選ぶ。 */
  const chooseNextConnector = (edge, canTurn, turnContext = null, rng = Math.random) => {
    if (typeof turnContext === "function") {
      rng = turnContext;
      turnContext = null;
    }
    const options = (connectorsByEdge.get(edge?.id) ?? [])
      .filter((connector) => continuingEdgeIds.has(connector.to));
    const safeOptions = options.filter((connector) => {
      const toStartHeading = edgeStartHeading.get(connector.to);
      if (
        turnContext?.lastTurnFromHeading != null
        && turnContext.distanceSinceTurn < uturnWindowMeters
        && isUturnHeadingChange(turnContext.lastTurnFromHeading, toStartHeading)
      ) {
        return false;
      }
      if (isTurnConnector(connector)) {
        const mid = edgeById.get(connector.to);
        const fromHeading = edgeEndHeading.get(edge?.id);
        if (mid && mid.length < uturnWindowMeters && Number.isFinite(fromHeading)) {
          const midContinuations = (connectorsByEdge.get(mid.id) ?? [])
            .filter((c2) => continuingEdgeIds.has(c2.to));
          const hasNonUturnExit = midContinuations.some((c2) =>
            !isUturnHeadingChange(fromHeading, edgeStartHeading.get(c2.to)),
          );
          if (!hasNonUturnExit) return false;
        }
      }
      return true;
    });
    const viableOptions = safeOptions.length ? safeOptions : options;
    const straightCandidates = viableOptions.filter((connector) => !isTurnConnector(connector));
    // minStraightAfterTurn is a preference.  If obeying it would terminate
    // the route, take the available non-U-turn turn and keep the vehicle alive.
    const candidates = canTurn || !straightCandidates.length
      ? viableOptions
      : straightCandidates;
    if (!candidates.length) return null;
    const regularCandidates = candidates.filter((connector) => !connector.laneChange);
    const basePool = regularCandidates.length ? regularCandidates : candidates;
    let pool = basePool;
    if (turnContext?.avoidNarrow) {
      const blocked = CFG.traffic.spawn?.truckBlockedHighways ?? [];
      const widePool = basePool.filter((connector) => !blocked.includes(edgeById.get(connector.to)?.highway));
      if (widePool.length) pool = widePool;
    }

    const weights = pool.map((connector) => {
      const toEdge = edgeById.get(connector.to);
      const highwayWeight = CFG.traffic.routeWeights[toEdge?.highway] ?? 1;
      return highwayWeight
        * (isTurnConnector(connector) ? CFG.traffic.driver.turnWeightFactor : 1)
        * regionMultiplier(connector.to);
    });
    const total = weights.reduce((sum, weight) => sum + Math.max(0, weight), 0);
    if (!(total > 0)) return pool[Math.floor(rng() * pool.length)] ?? null;
    let cursor = Math.max(0, Math.min(0.999999999, rng())) * total;
    for (let i = 0; i < pool.length; i++) {
      cursor -= Math.max(0, weights[i]);
      if (cursor < 0) return pool[i];
    }
    return pool.at(-1) ?? null;
  };

  return {
    paths,
    edgeById,
    nodeById,
    connectorsByEdge,
    continuingEdgeIds,
    edgeStartHeading,
    edgeEndHeading,
    dividedTurns,
    rightTurnPaths: (entryId, exitId) => dividedTurns.get(entryId)?.get(exitId) ?? null,
    uturnWindowMeters,
    isUturnHeadingChange,
    spawnEdges,
    sinkNodeIds,
    regionMultiplier,
    sample,
    headingAt,
    isTurnConnector,
    chooseNextConnector,
  };
}

export class RouteCursor {
  constructor(
    runtime,
    startItem,
    startDistance = 0,
    plannedSequence = null,
    plannedIndex = 0,
    strictPlanned = false,
  ) {
    this.runtime = runtime;
    this.plannedSequence = Array.isArray(plannedSequence) ? plannedSequence : null;
    this.plannedIndex = Number.isInteger(plannedIndex) ? plannedIndex : 0;
    this.currentPlannedIndex = this.plannedIndex;
    this.entries = startItem
      ? [{ item: startItem, plannedEdgeIndex: startItem?.edge ? this.plannedIndex : null }]
      : [];
    this.distance = startItem
      ? clamp(startDistance, 0, startItem.length)
      : 0;
    this.strictPlanned = Boolean(strictPlanned);
    // スポーン直後は旋回可能。旋回後は advance() が 0 に戻す。
    this.distanceSinceTurn = CFG.traffic.driver.minStraightAfterTurn;
    this.lastTurnFromHeading = null;
    this.avoidNarrow = false;
  }

  get current() {
    return this.entries[0]?.item ?? null;
  }

  remainingOnCurrent() {
    return Math.max(0, (this.current?.length ?? 0) - this.distance);
  }

  remainingDistance() {
    return this.remainingOnCurrent()
      + this.entries.slice(1).reduce((sum, entry) => sum + entry.item.length, 0);
  }

  tailTurnContext() {
    let distanceSinceTurn = this.distanceSinceTurn;
    let lastTurnFromHeading = this.lastTurnFromHeading;
    for (let index = 0; index < this.entries.length; index++) {
      const item = this.entries[index].item;
      const distance = index === 0 ? this.remainingOnCurrent() : item.length;
      if (item.connector && this.runtime.isTurnConnector(item.connector)) {
        distanceSinceTurn = 0;
        lastTurnFromHeading = this.runtime.edgeEndHeading.get(item.connector.from) ?? lastTurnFromHeading;
      } else {
        distanceSinceTurn = Math.min(
          CFG.traffic.driver.minStraightAfterTurn,
          distanceSinceTurn + distance,
        );
        if (distanceSinceTurn >= this.runtime.uturnWindowMeters) {
          lastTurnFromHeading = null;
        }
      }
    }
    return {
      canTurn: distanceSinceTurn >= CFG.traffic.driver.minStraightAfterTurn,
      distanceSinceTurn,
      lastTurnFromHeading,
    };
  }

  /**
   * 現在位置から末尾までの距離も旋回後距離に加えて、先読み先での
   * 連続旋回を避けながら必要な経路長を確保する。
   */
  canTurnAtTail() {
    return this.tailTurnContext().canTurn;
  }

  ensureHorizon(meters) {
    const horizon = Math.max(0, meters);
    let blocked = false;
    let guard = 0;
    let choosingTurnExit = false;
    while (this.entries.length && (this.remainingDistance() < horizon || choosingTurnExit) && guard++ < 512) {
      const tail = this.entries.at(-1).item;
      if (tail.edge) {
        let connectorPath = null;
        if (this.plannedSequence && this.plannedIndex + 1 < this.plannedSequence.length) {
          const nextId = this.plannedSequence[this.plannedIndex + 1];
          const directConn = this.runtime.paths.get(nextId);
          if (directConn?.connector?.from === tail.edge.id) {
            connectorPath = directConn;
            this.plannedIndex += 1;
          } else {
            const edgeConn = (this.runtime.connectorsByEdge.get(tail.edge.id) ?? [])
              .find((c) => c.to === nextId);
            if (edgeConn) {
              connectorPath = this.runtime.paths.get(edgeConn.id) ?? null;
            }
          }
          if (!connectorPath) {
            if (this.strictPlanned) {
              blocked = true;
              break;
            }
            this.plannedSequence = null;
          }
        }
        if (!connectorPath && !this.strictPlanned) {
          const turnCtx = this.tailTurnContext();
          const connector = this.runtime.chooseNextConnector(
            tail,
            turnCtx.canTurn,
            this.avoidNarrow ? { ...turnCtx, avoidNarrow: true } : turnCtx,
          );
          connectorPath = connector && this.runtime.paths.get(connector.id);
        }
        if (!connectorPath) {
          blocked = true;
          break;
        }
        this.entries.push({ item: connectorPath });
        // Choose the far-side exit before reaching the first half of a
        // divided junction. All three pieces depend on that choice.
        if (choosingTurnExit) {
          const entry = this.entries.at(-3).item;
          const pieces = this.runtime.rightTurnPaths(entry.id, connectorPath.id);
          if (pieces) {
            for (let i = 0; i < 3; i++) this.entries.at(i - 3).item = pieces[i];
            choosingTurnExit = false;
            continue;
          }
        }
        choosingTurnExit = this.runtime.dividedTurns?.has(connectorPath.id) ?? false;
      } else if (tail.connector) {
        const edgePath = this.runtime.paths.get(tail.connector.to);
        if (!edgePath) {
          blocked = true;
          break;
        }
        let matchedPlannedEdge = false;
        if (
          this.plannedSequence
          && this.plannedIndex + 1 < this.plannedSequence.length
          && this.plannedSequence[this.plannedIndex + 1] === edgePath.id
        ) {
          this.plannedIndex += 1;
          matchedPlannedEdge = true;
        }
        this.entries.push({
          item: edgePath,
          plannedEdgeIndex: matchedPlannedEdge ? this.plannedIndex : null,
        });
      } else {
        blocked = true;
        break;
      }
    }
    if (guard >= 512) blocked = true;
    return !blocked && this.remainingDistance() >= horizon;
  }

  advance(delta) {
    let remaining = Number.isFinite(delta) ? Math.max(0, delta) : 0;
    let enteredConnector = null;
    let ended = false;
    const EPSILON = 1e-9;

    while (this.entries.length) {
      const item = this.entries[0].item;
      const available = Math.max(0, item.length - this.distance);
      if (remaining > EPSILON) {
        const moved = Math.min(remaining, available);
        this.distance += moved;
        remaining -= moved;
        if (!(item.connector && this.runtime.isTurnConnector(item.connector))) {
          this.distanceSinceTurn = Math.min(
            CFG.traffic.driver.minStraightAfterTurn,
            this.distanceSinceTurn + moved,
          );
          if (this.distanceSinceTurn >= this.runtime.uturnWindowMeters) {
            this.lastTurnFromHeading = null;
          }
        }
      }

      if (this.distance < item.length - EPSILON) break;
      if (this.entries.length === 1) {
        ended = true;
        break;
      }

      const finished = item;
      this.entries.shift();
      this.distance = 0;
      const nextEntry = this.entries[0];
      if (nextEntry?.plannedEdgeIndex != null) {
        this.currentPlannedIndex = nextEntry.plannedEdgeIndex;
      }
      const next = nextEntry.item;
      if (finished.connector && this.runtime.isTurnConnector(finished.connector)) {
        this.distanceSinceTurn = 0;
      }
      if (finished.edge && next.connector) {
        enteredConnector = next.connector;
        if (this.runtime.isTurnConnector(next.connector)) {
          this.lastTurnFromHeading = this.runtime.edgeEndHeading.get(finished.edge.id) ?? this.lastTurnFromHeading;
        }
      }
      // A zero-length straight connector is a graph transition, not a
      // physical metre of road.  Consume it atomically even when this update
      // landed exactly on the preceding edge endpoint, so pose() can never
      // expose its undefined heading for one frame.
      if (remaining <= EPSILON && next.length > EPSILON) break;
    }

    return { enteredConnector, ended };
  }

  pose() {
    const EPSILON = 1e-9;
    for (let index = 0; index < this.entries.length; index++) {
      const item = this.entries[index].item;
      if (item.length <= EPSILON) continue;
      return this.runtime.sample(item, index === 0 ? this.distance : 0);
    }
    return null;
  }

  poseAt(ahead) {
    if (!this.current) return null;
    let distance = Math.max(0, ahead);
    for (let index = 0; index < this.entries.length; index++) {
      const item = this.entries[index].item;
      const start = index === 0 ? this.distance : 0;
      const available = item.length - start;
      if (available <= 1e-9) continue;
      if (distance <= available) return this.runtime.sample(item, start + distance);
      distance -= available;
    }
    const last = this.entries.at(-1).item;
    return this.runtime.sample(last, last.length);
  }

  headingAt(ahead) {
    if (!this.current) return null;
    let distance = Math.max(0, ahead);
    for (let index = 0; index < this.entries.length; index++) {
      const item = this.entries[index].item;
      const start = index === 0 ? this.distance : 0;
      const available = item.length - start;
      if (available <= 1e-9) continue;
      if (distance <= available) return this.runtime.headingAt(item, start + distance);
      distance -= available;
    }
    const last = this.entries.at(-1).item;
    return this.runtime.headingAt(last, last.length);
  }

  /** 現在位置近傍の経路へ、前方限定で平面位置を射影する。 */
  project(x, z, maxAhead = 6, heading = null) {
    if (!this.current || !Number.isFinite(x) || !Number.isFinite(z)) return null;
    const lookAhead = Math.max(6, Number.isFinite(maxAhead) ? maxAhead : 6);
    const referenceHeading = Number.isFinite(heading) ? heading : null;
    let offsetToStart = 0;
    let best = null;
    let bestLatSq = Infinity;

    for (let entryIndex = 0; entryIndex < this.entries.length; entryIndex++) {
      const item = this.entries[entryIndex].item;
      const localStart = entryIndex === 0 ? this.distance : 0;
      const localEnd = entryIndex === 0
        ? Math.min(item.length, this.distance + lookAhead)
        : Math.min(item.length, lookAhead - offsetToStart);
      if (localEnd < localStart) {
        if (entryIndex > 0) break;
        continue;
      }

      const segCount = item.points.length - 1;
      const segDx = item.segDx;
      const segDz = item.segDz;
      const segLen = item.segLen;
      const segLenSq = item.segLenSq;
      const segHeading = item.segHeading;
      for (let segmentIndex = 0; segmentIndex < segCount; segmentIndex++) {
        const segmentEnd = item.cumulative[segmentIndex + 1];
        if (segmentEnd < localStart) continue;
        const segmentStart = item.cumulative[segmentIndex];
        if (segmentStart > localEnd) break;

        const segmentLength = segLen ? segLen[segmentIndex] : Math.hypot(item.points[segmentIndex + 1][0] - item.points[segmentIndex][0], item.points[segmentIndex + 1][2] - item.points[segmentIndex][2]);
        if (!(segmentLength > 1e-9)) continue;

        const a = item.points[segmentIndex];
        const dx = segDx ? segDx[segmentIndex] : item.points[segmentIndex + 1][0] - a[0];
        const dz = segDz ? segDz[segmentIndex] : item.points[segmentIndex + 1][2] - a[2];
        const lenSq = segLenSq ? segLenSq[segmentIndex] : dx * dx + dz * dz;
        const rangeStart = segmentStart > localStart ? segmentStart : localStart;
        const rangeEnd = segmentEnd < localEnd ? segmentEnd : localEnd;

        const rawT = ((x - a[0]) * dx + (z - a[2]) * dz) / lenSq;
        const rangeT0 = (rangeStart - segmentStart) / segmentLength;
        const rangeT1 = (rangeEnd - segmentStart) / segmentLength;
        const t = rawT <= rangeT0 ? rangeT0 : rawT >= rangeT1 ? rangeT1 : rawT;
        const ldx = x - (a[0] + dx * t);
        const ldz = z - (a[2] + dz * t);
        const latSq = ldx * ldx + ldz * ldz;

        let headingErr = 0;
        if (referenceHeading != null) {
          const segH = segHeading ? segHeading[segmentIndex] : Math.atan2(dx, dz);
          let deltaHeading = segH - referenceHeading;
          while (deltaHeading > Math.PI) deltaHeading -= 2 * Math.PI;
          while (deltaHeading < -Math.PI) deltaHeading += 2 * Math.PI;
          headingErr = Math.abs(deltaHeading);
        }
        const headingCompatible = referenceHeading == null || headingErr <= Math.PI / 3;
        if (best && !headingCompatible && best.headingCompatible) continue;
        if (best && headingCompatible === best.headingCompatible && latSq > bestLatSq + 1e-6) continue;

        const lateral = Math.sqrt(latSq);
        const distanceOnItem = segmentStart + segmentLength * t;
        const deltaArc = entryIndex === 0
          ? Math.max(0, distanceOnItem - this.distance)
          : Math.max(0, offsetToStart + distanceOnItem);
        if (
          !best
          || (headingCompatible && !best.headingCompatible)
          || (
            headingCompatible === best.headingCompatible
            && (
              lateral < best.lateral - 1e-9
              || (Math.abs(lateral - best.lateral) <= 1e-9 && deltaArc > best.deltaArc)
            )
          )
        ) {
          best = { deltaArc, lateral, headingErr, headingCompatible };
          bestLatSq = latSq;
        }
      }

      offsetToStart += entryIndex === 0 ? item.length - this.distance : item.length;
      if (offsetToStart > lookAhead) break;
    }
    return best;
  }

  /** 任意の平面位置を、現在位置から前方の経路へ射影する。 */
  projectPoint(x, z, maxAhead = 6) {
    if (!this.current || !Number.isFinite(x) || !Number.isFinite(z)) return null;
    const lookAhead = Math.max(0, Number.isFinite(maxAhead) ? maxAhead : 6);
    let offsetToStart = 0;
    let best = null;
    let bestLatSq = Infinity;

    for (let entryIndex = 0; entryIndex < this.entries.length; entryIndex++) {
      const item = this.entries[entryIndex].item;
      const localStart = entryIndex === 0 ? this.distance : 0;
      const localEnd = entryIndex === 0
        ? Math.min(item.length, this.distance + lookAhead)
        : Math.min(item.length, lookAhead - offsetToStart);
      if (localEnd < localStart) {
        if (entryIndex > 0) break;
        continue;
      }

      const segCount = item.points.length - 1;
      const segDx = item.segDx;
      const segDz = item.segDz;
      const segLen = item.segLen;
      const segLenSq = item.segLenSq;
      const segHeading = item.segHeading;
      for (let segmentIndex = 0; segmentIndex < segCount; segmentIndex++) {
        const segmentEnd = item.cumulative[segmentIndex + 1];
        if (segmentEnd < localStart) continue;
        const segmentStart = item.cumulative[segmentIndex];
        if (segmentStart > localEnd) break;

        const segmentLength = segLen ? segLen[segmentIndex] : Math.hypot(item.points[segmentIndex + 1][0] - item.points[segmentIndex][0], item.points[segmentIndex + 1][2] - item.points[segmentIndex][2]);
        if (!(segmentLength > 1e-9)) continue;

        const a = item.points[segmentIndex];
        const dx = segDx ? segDx[segmentIndex] : item.points[segmentIndex + 1][0] - a[0];
        const dz = segDz ? segDz[segmentIndex] : item.points[segmentIndex + 1][2] - a[2];
        const lenSq = segLenSq ? segLenSq[segmentIndex] : dx * dx + dz * dz;
        const rangeStart = segmentStart > localStart ? segmentStart : localStart;
        const rangeEnd = segmentEnd < localEnd ? segmentEnd : localEnd;

        const rawT = ((x - a[0]) * dx + (z - a[2]) * dz) / lenSq;
        const rangeT0 = (rangeStart - segmentStart) / segmentLength;
        const rangeT1 = (rangeEnd - segmentStart) / segmentLength;
        const t = rawT <= rangeT0 ? rangeT0 : rawT >= rangeT1 ? rangeT1 : rawT;
        const ldx = x - (a[0] + dx * t);
        const ldz = z - (a[2] + dz * t);
        const latSq = ldx * ldx + ldz * ldz;
        if (best && latSq > bestLatSq + 1e-6) continue;

        const lateral = Math.sqrt(latSq);
        const distanceOnItem = segmentStart + segmentLength * t;
        const arcAhead = entryIndex === 0
          ? Math.max(0, distanceOnItem - this.distance)
          : Math.max(0, offsetToStart + distanceOnItem);
        if (
          !best
          || lateral < best.lateral - 1e-9
          || (Math.abs(lateral - best.lateral) <= 1e-9 && arcAhead > best.arcAhead)
        ) {
          best = {
            arcAhead,
            lateral,
            segmentHeading: segHeading ? segHeading[segmentIndex] : Math.atan2(dx, dz),
          };
          bestLatSq = latSq;
        }
      }

      offsetToStart += entryIndex === 0 ? item.length - this.distance : item.length;
      if (offsetToStart > lookAhead) break;
    }
    return best;
  }
}
