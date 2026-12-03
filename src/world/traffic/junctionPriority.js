import { createDividedTurnPriority } from "./dividedTurnPriority.js";
import { createTurnConflict } from "./turnConflict.js";
import { CFG } from "../../config.js";
import { laneCenterPoint } from "../../bus/autoSteering.js";
import { BUS_FRONT_OFFSET } from "./dynamics.js";
import { playerBusObstacle } from "./npcDriver.js";

const horizon = 55;
const crawlSpeed = 2.5; // m/s on entry to a priority or clearly wider road
const yieldSetback = 3.2; // leave room for a crossing vehicle's swept corners
const headingDot = (a, b) => Math.cos(a - b);
const signedControl = edge => edge.junctionControl === "stop" || edge.junctionControl === "give_way";

// Article 36 specifies an obviously wider road, without prescribing a ratio.
// Compare the whole carriageways and require both a substantial ratio and difference.
function roadPrecedence(a, b) {
  if (signedControl(a) !== signedControl(b)) return signedControl(a) ? -1 : 1;
  if (Boolean(a.priorityRoad) !== Boolean(b.priorityRoad)) return a.priorityRoad ? 1 : -1;
  if (!(a.roadWidth > 0 && b.roadWidth > 0)) return 0;
  if (a.roadWidth >= b.roadWidth * 1.5 && a.roadWidth - b.roadWidth >= 2) return 1;
  if (b.roadWidth >= a.roadWidth * 1.5 && b.roadWidth - a.roadWidth >= 2) return -1;
  return 0;
}

// The graph's headings increase toward +x from +z. A crossing vehicle
// travelling to our right approaches from our left (Article 36).
export function yieldsTo(own, other) {
  const alignment = headingDot(own.heading, other.heading);
  if (alignment > 0.75) return false;
  if (alignment < -0.7) return own.right && !other.right;
  if (own.signal) return false;
  const order = roadPrecedence(own.edge, other.edge);
  return order < 0 || (order === 0 && Math.sin(other.heading - own.heading) < 0);
}

function busRouteMovement(runtime, path, elevationAt, node, movements, near, start, end) {
  const project = (point, hint, range) => {
    const lo = Math.max(start, hint - range), hi = Math.min(end, hint + range);
    return path.closestS(point, (lo + hi) / 2, (hi - lo) / 2);
  };
  // Match both the approach lane and exit lane. A parallel road, side street
  // or a road crossing on another level must not impose a stop on the bus.
  const match = (id, entering) => {
    const item = runtime.paths.get(id);
    if (!item) return null;
    const spot = runtime.sample(item, entering ? Math.max(0, item.length - 7) : Math.min(7, item.length));
    const proj = project([spot.x, spot.z], near.s, 45);
    const [tx, tz] = path.getTangent(proj.s);
    const alignment = tx * Math.sin(spot.heading) + tz * Math.cos(spot.heading);
    if (proj.dist > 4.5 || alignment < 0.78 ||
        (elevationAt && Math.abs(elevationAt(proj.s) - spot.y) > 3)) return null;
    return proj.dist + 6 * (1 - alignment);
  };
  const inScores = new Map(node.incoming.map(id => [id, match(id, true)]));
  const outScores = new Map(node.outgoing.map(id => [id, match(id, false)]));
  let best = null, bestScore = Infinity;
  for (const movement of movements) {
    const a = inScores.get(movement.edge.id), b = outScores.get(movement.connector.to);
    if (a == null || b == null || a + b >= bestScore) continue;
    const item = runtime.paths.get(movement.edge.id);
    const end = item.points.at(-1);
    const entry = project([end[0], end[2]], near.s, 45).s;
    const stop = runtime.sample(item, movement.edge.junctionStopDistance ?? item.length);
    const line = project([stop.x, stop.z], entry, Math.max(45, item.length)).s;
    const exit = runtime.paths.get(movement.connector.to).points[0];
    const exitS = project([exit[0], exit[2]], near.s, 45).s;
    if (exitS + 1 < entry) continue;
    best = { movement, line, entry, exit: Math.max(entry + 1, exitS) };
    bestScore = a + b;
  }
  return best;
}

export function createJunctionPriority(runtime, path, signals, elevationAt) {
  const turnConflict = createTurnConflict(runtime);
  const movements = new Map(), route = [], conflictCache = new Map();
  for (const node of runtime.nodeById.values()) {
    const incoming = (node.incoming ?? []).map(id => runtime.edgeById.get(id)).filter(Boolean);
    const angles = incoming.map(edge => runtime.edgeEndHeading.get(edge.id));
    const crosses = angles.some(a => angles.some(b => Math.abs(headingDot(a, b)) < 0.85));
    if (!crosses && !incoming.some(signedControl) && !node.signal) continue;
    const atNode = [];
    for (const edge of incoming) {
      const heading = runtime.edgeEndHeading.get(edge.id);
      const slow = !node.signal && incoming.some(other => !signedControl(other) &&
        Math.abs(headingDot(heading, runtime.edgeEndHeading.get(other.id))) < 0.85 && roadPrecedence(edge, other) < 0);
      for (const connector of runtime.connectorsByEdge.get(edge.id) ?? []) {
        const movement = { id: connector.id, node: node.id, signal: node.signal, edge,
          connector, heading, right: connector.turnDirection === "right" || connector.right === true, slow };
        movements.set(movement.id, movement);
        atNode.push(movement);
      }
    }
    if (node.point && atNode.length && path.closestS) {
      const passes = path.nearbyPasses(node.point, 15);
      for (const [i, near] of passes.entries()) {
        const start = i ? (passes[i - 1].s + near.s) / 2 : 0;
        const end = i + 1 < passes.length ? (near.s + passes[i + 1].s) / 2 : path.length;
        const approach = busRouteMovement(runtime, path, elevationAt, node, atNode, near, start, end);
        if (approach) route.push(approach);
      }
    }
  }
  route.sort((a, b) => a.line - b.line);
  const dividedTurnPriority = createDividedTurnPriority(runtime, signals, turnConflict, route, path);

  // Sample both chosen connectors, including the lane ends at a zero-length
  // seam. Parallel left turns that actually clear each other can proceed.
  const tracks = new Map();
  function track(m) {
    if (!tracks.has(m.id)) {
      const item = runtime.paths.get(m.id), from = runtime.paths.get(m.edge.id), to = runtime.paths.get(m.connector.to);
      const points = [];
      // At a skew crossing part of the inbound edge is already past its
      // stop bar and occupies the other road before the connector begins.
      for (let s = from.junctionEntryDistance ?? Infinity; s < from.length - 2; s += 1.5) {
        points.push({ ...runtime.sample(from, s), d: s - from.length });
      }
      points.push({ ...runtime.sample(from, Math.max(0, from.length - 2)), d: -2 });
      for (let d = 0; d < item.length; d += 1.5) points.push({ ...runtime.sample(item, d), d });
      points.push({ ...runtime.sample(to, 0), d: item.length },
        { ...runtime.sample(to, Math.min(2, to.length)), d: item.length + 2 });
      tracks.set(m.id, points);
    }
    return tracks.get(m.id);
  }
  function conflictRange(a, b) {
    if (a.id === b.id || a.edge.id === b.edge.id) return null;
    const key = a.id + "|" + b.id;
    if (!conflictCache.has(key)) {
      const tb = track(b);
      const shared = track(a).filter(p => tb.some(q =>
        Math.abs(p.y - q.y) < 3 && (p.x - q.x) ** 2 + (p.z - q.z) ** 2 < 2.5 ** 2));
      conflictCache.set(key, shared.length ? { first: shared[0].d, last: shared.at(-1).d } : null);
    }
    return conflictCache.get(key);
  }

  function stillConflicts(a, b) {
    if ((a.m.right || b.m.right) && headingDot(a.m.heading, b.m.heading) < -0.7) {
      const shared = turnConflict(b.m.connector, b.actor, a.m.connector, a.actor);
      return shared && (!b.inside || -b.distance - b.actor.length / 2 <= shared.last + 0.65);
    }
    if (!conflictRange(a.m, b.m)) return false;
    if (!b.inside) return true;
    // A vehicle partway through a long connector no longer occupies all of
    // it. Keep one track sample as clearance after its rear clears our turn.
    const rear = -b.distance - (b.actor.length ?? CFG.bus.length);
    return rear <= conflictRange(b.m, a.m).last + 1.5;
  }

  // A divided junction can have two graph nodes controlled by one signal.
  // Use the free length of the median to straighten the vehicle. Waiting
  // at both entrances can leave two trucks facing diagonally across it.
  function medianStopDistance(a, b) {
    const agent = a.actor, other = b.actor, edge = a.m.edge;
    const current = agent.cursor?.current;
    if (!b.inside || b.speed > 0.05 || a.speed > crawlSpeed || !other.outer || !current ||
        (current.id !== edge.id && current.connector?.node !== edge.from) ||
        !signals.sameSignal?.(edge.from, a.m.node) ||
        runtime.paths.get(edge.id).length >= agent.length + 2 * yieldSetback) return null;
    const { x, y, z } = other.outer.position;
    // The swept moving vehicle already carries a corner clearance. Enlarging
    // the stationary body as well can close a physically clear median.
    const stopped = { x, z, y: y + other.height / 2, heading: other.outer.rotation.y, speed: 0,
      halfLength: other.length / 2, halfWidth: other.width / 2, height: other.height };
    const obstacle = playerBusObstacle(agent, stopped, a.speed, path);
    return obstacle ? Math.max(0, obstacle.gap - 0.8) : Infinity;
  }

  function npcEntries(agent) {
    const cursor = agent.cursor;
    const entries = [];
    let distance = -cursor.distance;
    // A mapped sign may be well upstream of the trimmed junction. Choose
    // the turn in time to obey that sign even on a long approach edge.
    const edge = cursor.current?.edge;
    if (edge?.junctionControl === "stop" && Number.isFinite(edge.junctionStopDistance) &&
        edge.junctionStopDistance - cursor.distance - agent.length / 2 <= horizon && !cursor.entries[1]) {
      cursor.ensureHorizon(cursor.remainingOnCurrent() + 1);
    }
    for (const { item } of cursor.entries) {
      const m = movements.get(item.id);
      if (m) {
        const incoming = runtime.paths.get(m.edge.id);
        const setback = incoming.length - (m.edge.junctionStopDistance ?? incoming.length);
        const front = distance - agent.length / 2;
        const entry = front - (incoming.length - (incoming.junctionEntryDistance ?? incoming.length));
        const connectorStop = item === cursor.current
          ? item.signalStops?.find(stop => stop.node === m.node && stop.distance > 0)
          : null;
        const beforeConnectorStop = Boolean(connectorStop && cursor.distance + agent.length / 2 <= connectorStop.distance + 0.1);
        const inside = (entry < -0.1 || item === cursor.current) && !beforeConnectorStop;
        entries.push({ m, distance: front, entry, toSign: front - setback, inside, speed: agent.v, waiting: agent.dwellingAtStop, actor: agent });
        if (!inside) break;
      }
      const signInRange = item.edge?.junctionControl === "stop" && Number.isFinite(item.edge.junctionStopDistance)
        && distance + item.edge.junctionStopDistance - agent.length / 2 <= horizon;
      distance += item.length;
      if (distance - agent.length / 2 > horizon && !signInRange) break;
    }
    return entries;
  }

  let currentBus;
  function busPoseAt(distance) {
    const s = currentBus.s + distance + CFG.bus.length / 2 - CFG.bus.rearOverhang;
    const [x, z] = laneCenterPoint(path, s, currentBus.lat);
    const [tx, tz] = path.getTangent(s);
    return { x, z, y: elevationAt?.(s) ?? currentBus.y - CFG.bus.height / 2, heading: Math.atan2(tx, tz) };
  }
  const busId = { id: "player", length: CFG.bus.length, width: CFG.bus.width, height: CFG.bus.height, poseAt: busPoseAt };
  let stopVisits = new WeakMap();
  const limits = new Map();
  function busEntries(bus) {
    const entries = [];
    for (const visit of route) {
      const { movement: m, line, entry, exit } = visit;
      const toLine = line - (bus.s + BUS_FRONT_OFFSET);
      if (toLine > horizon) break;
      if (bus.s - CFG.bus.rearOverhang >= exit) continue;
      const [x, z] = path.getPoint(bus.s);
      if (Math.hypot(bus.x - x, bus.z - z) > 9 || (toLine > 0 && headingDot(bus.heading, m.heading) < 0.55)) continue;
      const toEntry = entry - (bus.s + BUS_FRONT_OFFSET);
      const inside = toEntry < -0.1;
      entries.push({ m, visit, distance: toEntry, toSign: toLine, inside, speed: bus.speed, actor: busId });
      if (!inside) break;
    }
    return entries;
  }

  function arrivesTogether(a, b) {
    if (b.inside) return true;
    const theirETA = Math.max(0, b.distance) / Math.max(1, b.speed);
    const ourETA = Math.max(0, a.distance) / Math.max(2, a.speed);
    return theirETA < 5 && theirETA <= ourETA + 3;
  }

  // An approaching priority car may accelerate out of a bend before its
  // constant-speed arrival enters the mandatory yield window. Pace the
  // bus while their bodies could share the crossing, without ordering a stop.
  function crossingApproachSpeed(a, b) {
    if (a.actor !== busId || b.speed < 1 || a.speed < crawlSpeed ||
        !yieldsTo(a.m, b.m) || !stillConflicts(a, b)) return Infinity;
    const ours = conflictRange(a.m, b.m), theirs = conflictRange(b.m, a.m);
    if (!ours || !theirs) return Infinity;
    const headway = CFG.traffic.driver.headway;
    const enter = (a.distance + ours.first) / a.speed;
    const clear = (a.distance + ours.last + a.actor.length + yieldSetback) / a.speed + headway;
    if ((b.distance + theirs.last + b.actor.length) / b.speed + headway < enter) return Infinity;

    // Integrate the NPC's free-flow acceleration along its chosen path.
    // Each bend limits the speed it can carry into the next section.
    const cursor = b.actor.cursor;
    const distance = Math.max(0, b.distance + theirs.first);
    const topSpeed = Math.min(b.actor.vMax ?? Infinity, b.m.edge.speed ?? 8.5);
    let elapsed = 0, speed = b.speed, pose = cursor.poseAt(0);
    for (let d = 0; d < distance; d += 3) {
      const step = Math.min(3, distance - d);
      const next = cursor.poseAt(d + step);
      const angle = Math.acos(Math.max(-1, Math.min(1, headingDot(next.heading, pose.heading))));
      const curveLimit = Math.max(2.2, Math.sqrt(CFG.traffic.driver.maxLatAccel * step / Math.max(0.001, angle)));
      const endSpeed = Math.min(topSpeed, curveLimit, Math.sqrt(speed * speed + 2 * 1.25 * step));
      elapsed += 2 * step / (speed + endSpeed);
      if (elapsed > clear) return Infinity;
      speed = endSpeed;
      pose = next;
    }
    const available = Math.max(0, a.distance - yieldSetback);
    return Math.max(crawlSpeed, Math.sqrt(2 * CFG.bus.demoServiceDecel * available) - CFG.bus.demoServiceDecel * headway);
  }

  // If opposite right turns share space, admit the committed / nearer driver
  // first. This is an admission decision only for physically overlapping paths.
  function otherRightFirst(a, b) {
    if (!a.m.right || !b.m.right || headingDot(a.m.heading, b.m.heading) >= -0.7) return false;
    if (a.inside !== b.inside) return b.inside;
    return b.distance < a.distance - 0.05 || (Math.abs(a.distance - b.distance) <= 0.05 &&
      (b.actor.id ?? b.m.id) < (a.actor.id ?? a.m.id));
  }

  function rightTurnWait(a, b) {
    if (!a.m.right || headingDot(a.m.heading, b.m.heading) >= -0.7 ||
        (b.m.right && !otherRightFirst(a, b)) || !stillConflicts(a, b)) return Infinity;
    const overlap = turnConflict(a.m.connector, a.actor, b.m.connector, b.actor);
    // Wait straight, with the front upstream of the turn and the whole body
    // clear of the opposing lane. A vehicle already turning may only stop
    // short of the shared space when it still has room to brake.
    const available = a.distance + a.actor.length / 2 + overlap.first - 0.75;
    const stage = Math.min(a.distance - 0.75, available);
    const stop = a.distance >= -0.1 ? Math.max(0, stage) :
      (available >= a.speed ** 2 / 6 - 0.1 ? Math.max(0, available) : Infinity);
    return runtime.crosswalkWait?.(a.actor, stop, a.actor.poseAt) ?? stop;
  }

  // A stopped group can take turns only where the usual rule is left-side
  // priority between equal roads. A driver entering an occupied junction,
  // turning across oncoming traffic or owing road priority must still yield.
  function canTakeTurns(a, b) {
    return !b.inside && headingDot(a.m.heading, b.m.heading) >= -0.7 && roadPrecedence(a.m.edge, b.m.edge) === 0;
  }

  function resolveStandstill(group, waits) {
    if (group.length < 3 || group[0].m.signal) return;
    const release = a => { a.limit.stopDistance = Infinity; };
    for (const a of group) {
      const visit = stopVisits.get(a.actor);
      if (!visit?.releasedAmong || !waits.has(a)) continue;
      if (waits.get(a).every(b => visit.releasedAmong.has(b.actor) && !b.inside && b.speed < 0.25 &&
          (visit.releasedFallback || canTakeTurns(a, b)))) {
        release(a);
        return;
      }
      delete visit.releasedAmong;
      delete visit.releasedFallback;
    }
    const waiting = group.filter(a => waits.has(a) && a.speed < 0.15 && a.distance < yieldSetback + 1 &&
      (a.m.edge.junctionControl !== "stop" || stopVisits.get(a.actor).served));
    if (waiting.length < 3) return;
    const closedCycle = (start, edgeOk) => {
      if (!waits.get(start).every(b => edgeOk(start, b))) return null;
      const stack = [start], seen = new Set();
      let returnsToStart = false;
      while (stack.length) {
        const a = stack.pop();
        if (seen.has(a)) continue;
        seen.add(a);
        for (const b of waits.get(a)) {
          if (!waiting.includes(b) || !edgeOk(a, b)) return null;
          if (b === start) returnsToStart = true;
          stack.push(b);
        }
      }
      return returnsToStart ? seen : null;
    };
    const priorityHolders = new Set();
    for (const a of waiting) {
      for (const b of waits.get(a)) if (!canTakeTurns(a, b)) priorityHolders.add(b);
    }
    waiting.sort((a, b) => Number(priorityHolders.has(b)) - Number(priorityHolders.has(a)) ||
      stopVisits.get(a.actor).arrived - stopVisits.get(b.actor).arrived);
    for (const start of waiting) {
      const seen = closedCycle(start, canTakeTurns);
      if (seen) {
        const visit = stopVisits.get(start.actor);
        visit.releasedAmong = new Set([...seen].map(e => e.actor));
        delete visit.releasedFallback;
        release(start);
        return;
      }
    }
    // Fallback when non-transitive priorities or opposing turns lock every member of a cycle.
    const fallbackOrder = [...waiting].sort((a, b) =>
      ((b.m.edge.roadWidth ?? 0) - (a.m.edge.roadWidth ?? 0)) ||
      stopVisits.get(a.actor).arrived - stopVisits.get(b.actor).arrived);
    for (const start of fallbackOrder) {
      if (start.m.right && waits.get(start).some(b => headingDot(start.m.heading, b.m.heading) < -0.7 && !b.m.right)) {
        continue;
      }
      const seen = closedCycle(start, (_, b) => !b.inside);
      if (seen) {
        const visit = stopVisits.get(start.actor);
        visit.releasedAmong = new Set([...seen].map(e => e.actor));
        visit.releasedFallback = true;
        release(start);
        return;
      }
    }
  }

  // If a vehicle is already too far forward and pins a turning vehicle, both
  // drivers can end up waiting on each other. Allow the bus to clear only
  // when every priority holder is stopped for it, directly or via that queue.
  function clearBlockedTurn(group, waits, stoppedForBus, time) {
    const self = group.find(a => a.actor === busId && waits.has(a));
    if (!self) return;
    if (self.m.signal) {
      if (signals.shouldNpcStop(self.m.node, self.m.heading, time)) return;
      if (self.distance >= yieldSetback + 0.5) return;
    } else if (self.distance >= yieldSetback - 1) {
      return;
    }
    const visit = stopVisits.get(busId);
    if (!self.m.signal && self.m.edge.junctionControl === "stop" && !visit.served) return;
    const blockers = waits.get(self);
    if (visit.clearing && blockers.every(b => visit.clearing.has(b.actor) && b.speed < 0.4)) {
      self.limit.stopDistance = Infinity;
      return;
    }
    const stopped = group.filter(b => b.inside && b.speed < 0.15 && stoppedForBus?.has(b.actor));
    if (self.speed > 0.2 || !stopped.length) return;
    const queue = new Set(stopped);
    for (const b of queue) {
      for (const other of group) {
        const deps = waits.get(other);
        if (other !== self && other.speed < 0.15 && deps?.includes(b) && deps.every(dep => queue.has(dep))) queue.add(other);
      }
    }
    if (blockers.every(b => queue.has(b))) {
      visit.clearing = new Set([...queue].map(b => b.actor));
      self.limit.stopDistance = Infinity;
    }
  }

  function update(agents, bus, time, stoppedForBus) {
    currentBus = bus;
    limits.clear();
    const groups = new Map();
    function add(entries, actor) {
      const pending = entries.find(e => !e.inside);
      if (!pending) stopVisits.delete(actor);
      else if (stopVisits.get(actor)?.movement !== (pending.visit ?? pending.m.id)) {
        stopVisits.set(actor, { movement: pending.visit ?? pending.m.id, arrived: time, served: false });
      }
      for (const entry of entries) {
        if (!groups.has(entry.m.node)) groups.set(entry.m.node, []);
        groups.get(entry.m.node).push(entry);
      }
    }
    for (const a of agents) {
      if (a.active && a.cursor) add(npcEntries(a), a);
      else stopVisits.delete(a);
    }
    add(busEntries(bus), busId);
    for (const group of groups.values()) {
      const waits = new Map();
      for (const a of group) {
        if (a.inside) {
          let stopDistance = Infinity;
          for (const b of group) {
            if (b === a || b.waiting || !arrivesTogether(a, b)) continue;
            if (!b.inside && b.m.signal && signals.shouldNpcStop(b.m.node, b.m.heading, time)) continue;
            const wait = rightTurnWait(a, b);
            if (Number.isFinite(wait)) stopDistance = Math.min(stopDistance, medianStopDistance(a, b) ?? wait);
          }
          if (Number.isFinite(stopDistance)) a.limit = { stopDistance, speed: Infinity };
          continue;
        }
        const m = a.m;
        const signedStop = !m.signal && m.edge.junctionControl === "stop";
        const visit = stopVisits.get(a.actor);
        const atSign = signedStop && a.toSign >= -0.1 && a.toSign < 1.6;
        if (atSign && a.speed === 0) visit.served = true;
        let stop = signedStop && !visit.served && a.toSign >= -0.1 ? a.toSign - 0.6 : Infinity;
        let approachSpeed = m.slow ? Math.sqrt(crawlSpeed ** 2 + 2 * 1.2 * Math.max(0, a.distance)) : Infinity;
        for (const b of group) {
          if (b === a || b.waiting) continue;
          // A red approach has no right of entry. Vehicles already in the
          // junction retain the space to clear irrespective of the light.
          if (!b.inside && b.m.signal && signals.shouldNpcStop(b.m.node, b.m.heading, time)) continue;
          if (!arrivesTogether(a, b)) {
            approachSpeed = Math.min(approachSpeed, crossingApproachSpeed(a, b));
            continue;
          }
          if (!stillConflicts(a, b)) continue;
          if ((b.inside && !Number.isFinite(rightTurnWait(b, a))) || yieldsTo(m, b.m) || otherRightFirst(a, b)) {
            const median = medianStopDistance(a, b);
            if (median === Infinity) continue;
            // At a signal, wait short of the opposing lane itself. Stopping
            // before a second graph node can block both halves of a wide junction.
            const staging = rightTurnWait(a, b);
            let line = !m.signal && signedControl(m.edge) && a.toSign >= 0 ? a.toSign - 0.6 : (a.entry ?? a.distance) - yieldSetback;
            if (median != null) line = median;
            else if (Number.isFinite(staging)) line = staging;
            stop = Math.min(stop, line);
            if (!waits.has(a)) waits.set(a, []);
            waits.get(a).push(b);
          }
        }
        if (Number.isFinite(stop) || Number.isFinite(approachSpeed)) a.limit = {
          stopDistance: Math.max(0, stop),
          finishStop: atSign && !visit.served && a.speed < 0.2,
          speed: approachSpeed,
        };
      }
      clearBlockedTurn(group, waits, stoppedForBus, time);
      resolveStandstill(group, waits);
      for (const a of group) {
        if (!a.limit) continue;
        const prior = limits.get(a.actor);
        if (!prior) limits.set(a.actor, a.limit);
        else {
          prior.stopDistance = Math.min(prior.stopDistance, a.limit.stopDistance);
          prior.speed = Math.min(prior.speed, a.limit.speed);
          prior.finishStop ||= a.limit.finishStop;
        }
      }
    }
    dividedTurnPriority(agents, bus, busId, time, limits, BUS_FRONT_OFFSET, busPoseAt);
  }
  return {
    update,
    npc: actor => limits.get(actor),
    turnConflict,
    pathsConflict(left, right) {
      const a = movements.get(left.id), b = movements.get(right.id);
      return Boolean(a && b && conflictRange(a, b));
    },
    busTarget: busS => {
      const distance = limits.get(busId)?.stopDistance;
      return Number.isFinite(distance) ? busS + distance : null;
    },
    busSpeed: () => limits.get(busId)?.speed ?? Infinity,
    reset() { stopVisits = new WeakMap(); limits.clear(); },
  };
}
