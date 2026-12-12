import * as THREE from "three";
import { CFG } from "../../config.js";
import { makeBus, makeCar, makeTruck } from "./vehicleModels.js";
import { compileBusRoutes } from "./busRoutes.js";
import {
  clamp,
  idmAcceleration,
  orientedBoxesOverlap,
  SIGNAL_STOP_GAP,
} from "./dynamics.js";
import { demoTrafficGap } from "./demoClearance.js";
import { RouteCursor } from "./graph.js";
import { NpcPhysics } from "./npcPhysics.js";
import { advanceNpcHeading, curveSpeedLimit, npcYawRate, pedalsForAccel, playerBusObstacle, steerInput, wrapAngle } from "./npcDriver.js";
import { createSpawner } from "./spawner.js";
import { createJunctionQueue } from "./junctionQueue.js";
import { narrowBendPriority } from "./narrowBends.js";
import { createJunctionPriority } from "./junctionPriority.js";
import { bindTrafficStopLines, npcRedStopGap } from "./stopLines.js";

const DEFAULT_NPC_VEHICLES = [
  { kind: "car", color: "#d8dde2", length: 4.5, width: 1.82, height: 1.8, vMax: 11, physics: "car" },
];

/**
 * コンパイル済みグラフ上を走る NPC エージェント群。
 * 遠方の車両はパスへスナップし、近傍の車両はキネマティック自転車で走行する。
 */
export function createTrafficAgents(scene, path, runtime, events = {}, signalsApi, spawner) {
  const world = events?.world ?? {};
  bindTrafficStopLines(runtime, world.drivingNetwork);
  const elevationAt = world.elevationAt ?? (() => 0);
  const laneCenterAt = world.laneCenterAt ?? (() => 0);
  const vehicleSpecs =
    events?.npcVehicleDefs?.VEHICLES ??
    world.definitions?.npcVehicles?.VEHICLES ??
    DEFAULT_NPC_VEHICLES;

  const PHYSICS_CONNECTOR_APPROACH = 6;
  const group = new THREE.Group();
  scene.add(group);

  const vehicleFactories = { car: makeCar, truck: makeTruck };
  const defs = vehicleSpecs.map(({ kind, color, ...spec }) => ({
    make: () => vehicleFactories[kind](parseInt(color.slice(1), 16)),
    ...spec,
  }));
  const trafficSpawner = spawner ?? createSpawner(runtime);
  const compiledBusRoutes = compileBusRoutes(
    runtime,
    events?.busRouteDefs ?? world.definitions?.busRoutes,
  );
  const agents = [];
  const stats = {
    active: 0,
    spawned: 0,
    despawned: { sink: 0, blocked: 0, radius: 0, stuck: 0 },
    spawnPointCount: trafficSpawner.spawnPoints.length,
    blockedTails: 0,
    physicsCount: 0,
    visibleCount: 0,
    snapBacks: 0,
    visibleDespawned: { sink: 0, blocked: 0, radius: 0, stuck: 0 },
    visibleTerminalHolds: 0,
  };
  const maxVehicles = Math.max(0, Math.floor(CFG.traffic.maxVehicles));
  const maxBuses = compiledBusRoutes.services.length > 0
    ? Math.max(0, Math.floor(CFG.traffic.maxBuses ?? 8))
    : 0;
  const playerService = events?.playerService ?? null;
  const spawnedTripIds = new Set();
  let serial = 0;
  let simulationTime = 0;
  let lastClockSec = null;
  let busRefillAccumulator = 0;
  let initialSeeded = false;
  let lastBusPoint = null;
  const junctionBusy = new Map();
  const junctionPriority = createJunctionPriority(runtime, path, signalsApi, world.elevationAt);
  const junctionQueue = createJunctionQueue(runtime, signalsApi, CFG.traffic.driver.minGap, junctionPriority.pathsConflict, junctionPriority.turnConflict);
  const stoppedForPlayer = new Set();

  const countActive = () => agents.reduce((count, agent) => count + (agent.active ? 1 : 0), 0);
  const countActiveGeneric = () =>
    agents.reduce((count, agent) => count + (agent.active && !agent.isRouteBus ? 1 : 0), 0);
  const countActiveBuses = () =>
    agents.reduce((count, agent) => count + (agent.active && agent.isRouteBus ? 1 : 0), 0);
  const effectiveCullRadius = () => {
    const configured = Number(CFG.traffic.lod?.cullRadius);
    return Number.isFinite(configured) ? Math.max(0, configured) : Infinity;
  };

  const makeAgent = (index) => {
    const def = defs[index % defs.length];
    const physParams = CFG.traffic.physics[def.physics] ?? CFG.traffic.physics.car;
    const inner = def.make();
    const outer = new THREE.Group();
    outer.visible = false;
    outer.add(inner);
    group.add(outer);
    return {
      id: `graph-${serial++}`,
      outer,
      inner,
      ...def,
      isRouteBus: false,
      wheelbase: physParams?.wheelbase ?? 2.7,
      maxSteerRad: ((physParams?.maxSteerDeg ?? 36) * Math.PI) / 180,
      steerSpeedFactor: physParams?.steerSpeedFactor ?? 7,
      active: false,
      cursor: null,
      v: 0,
      stuckTime: 0,
      terminalHolding: false,
      lod: "simple",
      phys: null,
      displayHeading: null,
      blendOffsetX: 0,
      blendOffsetZ: 0,
      yieldStuckTime: 0,
      yieldBypassUntil: 0,
      snapBackCount: 0,
      postRouteExit: false,
      plannedRouteLength: 0,
      routeEdgeCumStarts: null,
      routeServiceId: null,
      routeNumber: null,
      tripId: null,
      routeStops: null,
      nextStopIndex: 0,
      tripDepartSec: null,
      dwellingAtStop: false,
      stopDwellRemaining: 0,
      stopHoldElapsed: 0,
    };
  };

  const makeBusAgent = () => {
    const busParams = CFG.traffic.physics.bus ?? CFG.traffic.physics.truck;
    const inner = makeBus();
    const outer = new THREE.Group();
    outer.visible = false;
    outer.add(inner);
    group.add(outer);
    return {
      id: `bus-${serial++}`,
      outer,
      inner,
      kind: "bus",
      isRouteBus: true,
      length: CFG.bus.length,
      width: CFG.bus.width,
      height: CFG.bus.height,
      vMax: 10.0,
      physics: "bus",
      wheelbase: busParams?.wheelbase ?? 4.8,
      maxSteerRad: ((busParams?.maxSteerDeg ?? 42) * Math.PI) / 180,
      steerSpeedFactor: busParams?.steerSpeedFactor ?? 10,
      active: false,
      cursor: null,
      v: 0,
      stuckTime: 0,
      terminalHolding: false,
      lod: "simple",
      phys: null,
      displayHeading: null,
      blendOffsetX: 0,
      blendOffsetZ: 0,
      yieldStuckTime: 0,
      yieldBypassUntil: 0,
      snapBackCount: 0,
      postRouteExit: false,
      plannedRouteLength: 0,
      routeEdgeCumStarts: null,
      routeServiceId: null,
      routeNumber: null,
      tripId: null,
      routeStops: null,
      nextStopIndex: 0,
      tripDepartSec: null,
      dwellingAtStop: false,
      stopDwellRemaining: 0,
      stopHoldElapsed: 0,
    };
  };

  for (let i = 0; i < maxVehicles; i++) agents.push(makeAgent(i));
  for (let i = 0; i < maxBuses; i++) agents.push(makeBusAgent());

  const place = (agent, dt = 0) => {
    const pose = agent.cursor ? agent.cursor.pose() : null;
    if (!pose) return false;
    const decay = dt > 0 ? Math.exp(-dt * 8) : 0;
    agent.blendOffsetX *= decay;
    agent.blendOffsetZ *= decay;
    agent.outer.position.set(
      pose.x + agent.blendOffsetX,
      pose.y + 0.04,
      pose.z + agent.blendOffsetZ,
    );
    if (dt > 0 && agent.displayHeading != null) {
      if (agent.v > 0.05) {
        agent.displayHeading = advanceNpcHeading(
          agent.displayHeading, pose.heading, npcYawRate(agent, agent.v) * dt,
        );
      }
    } else {
      agent.displayHeading = pose.heading;
    }
    agent.outer.rotation.y = agent.displayHeading;
    agent.inner.rotation.x = pose.pitch;
    return true;
  };

  const placePhysics = (agent) => {
    const pose = agent.cursor ? agent.cursor.pose() : null;
    if (!pose || !agent.phys) return false;
    agent.outer.position.set(agent.phys.x, pose.y + 0.04, agent.phys.z);
    agent.displayHeading = agent.phys.heading;
    agent.blendOffsetX = 0;
    agent.blendOffsetZ = 0;
    agent.outer.rotation.y = agent.phys.heading;
    agent.inner.rotation.x = pose.pitch;
    return true;
  };

  const isSpawnSpotOccupied = (pose, startPathId, alignedClearance = 22) => {
    const spawnFwdX = Math.sin(pose.heading);
    const spawnFwdZ = Math.cos(pose.heading);
    const spawnY = pose.y + 0.04;
    return agents.some((other) => {
      if (!other.active) return false;
      if (Math.abs(other.outer.position.y - spawnY) >= 3.0) return false;
      const dist = Math.hypot(other.outer.position.x - pose.x, other.outer.position.z - pose.z);
      const sameEdge = other.cursor?.current?.id === startPathId;
      const otherHeading = other.outer.rotation.y;
      const align = spawnFwdX * Math.sin(otherHeading) + spawnFwdZ * Math.cos(otherHeading);
      const minClearance = (sameEdge || align > 0.7) ? alignedClearance : Math.max(12, alignedClearance * 0.55);
      return dist < minClearance;
    });
  };

  /** 空間距離・高さ層・道路種別(車種制限)・信号状態を考慮して流入させる。 */
  const tryActivate = (startPath, startDistance = 3, initialSpeed = 5) => {
    if (!startPath?.id || !runtime.paths.has(startPath.id)) return false;
    const pose = runtime.sample(startPath, startDistance);
    if (!pose) return false;

    // 防御チェック: 自車バスの至近距離には発生させない
    if (lastBusPoint && Math.hypot(pose.x - lastBusPoint[0], pose.z - lastBusPoint[1]) < 50) {
      return false;
    }

    if (isSpawnSpotOccupied(pose, startPath.id, 22)) return false;

    // 狭路(service/residential/unclassified等)にはトラックを割り当てない
    const truckBlocked = CFG.traffic.spawn.truckBlockedHighways ?? [];
    const disallowTruck = truckBlocked.includes(startPath.edge?.highway);
    const agent = agents.find(
      (candidate) => !candidate.active && !candidate.isRouteBus && (!disallowTruck || candidate.physics !== "truck"),
    );
    if (!agent) return false;

    const cursor = new RouteCursor(runtime, startPath, startDistance);
    cursor.avoidNarrow = agent.physics === "truck";
    const roadSpeed = Math.min(agent.vMax, startPath.edge?.speed ?? 8.5);
    let speed = Number.isFinite(initialSpeed)
      ? Math.min(roadSpeed * 0.85, Math.max(2, initialSpeed))
      : roadSpeed * 0.75;
    const signalGap = npcRedStopGap(cursor, agent.length, signalsApi, simulationTime, 30);
    if (Number.isFinite(signalGap)) {
      speed = Math.min(speed, Math.sqrt(2 * 1.5 * Math.max(0, signalGap - SIGNAL_STOP_GAP)));
    }

    agent.cursor = cursor;
    agent.v = Math.max(0, speed);
    agent.stuckTime = 0;
    agent.terminalHolding = false;
    agent.lod = "simple";
    agent.phys = null;
    agent.displayHeading = null;
    agent.blendOffsetX = 0;
    agent.blendOffsetZ = 0;
    agent.yieldStuckTime = 0;
    agent.yieldBypassUntil = 0;
    agent.snapBackCount = 0;
    agent.postRouteExit = false;
    agent.plannedRouteLength = 0;
    agent.routeEdgeCumStarts = null;
    agent.routeServiceId = null;
    agent.routeNumber = null;
    if (!place(agent, 0)) {
      agent.cursor = null;
      agent.v = 0;
      return false;
    }
    agent.active = true;
    const cullRadius = effectiveCullRadius();
    agent.outer.visible = lastBusPoint
      ? horizontalDistanceToBus(agent, lastBusPoint) <= cullRadius
      : true;
    stats.spawned++;
    stats.active++;
    return true;
  };

  const activateScheduledBus = (cand, busPoint) => {
    if (!cand || !Array.isArray(busPoint)) return false;
    const agent = agents.find((candidate) => !candidate.active && candidate.isRouteBus);
    if (!agent) return false;
    const pose = runtime.sample(cand.startPath, cand.startDistance);
    if (!pose) return false;
    if (Math.hypot(pose.x - busPoint[0], pose.z - busPoint[1]) < 60) return false;
    if (isSpawnSpotOccupied(pose, cand.startPath.id, 28)) return false;

    const { service, startPath, startDistance, sequenceIndex, tripId } = cand;
    agent.inner.userData.setHeadsign?.({
      routeNumber: service.routeNumber,
      tariffKind: service.tariffKind,
      copy: service.headsign,
    });
    agent.cursor = new RouteCursor(
      runtime,
      startPath,
      startDistance,
      cand.exitSequence ?? service.sequence,
      sequenceIndex,
      true,
    );
    agent.cursor.avoidNarrow = true;
    const roadSpeed = Math.min(agent.vMax, startPath.edge?.speed ?? service.scheduledSpeedMs ?? 8.5);
    let initialSpeed = Math.max(2, Math.min(roadSpeed, service.scheduledSpeedMs || 4.5));
    const firstTargetStop = cand.stops?.[cand.nextStopIndex];
    if (firstTargetStop && Number.isFinite(cand.distM)) {
      const distToFirstStop = Math.max(0, firstTargetStop.cumDist - cand.distM);
      if (distToFirstStop <= 25) {
        initialSpeed = Math.min(initialSpeed, Math.sqrt(2 * 1.4 * distToFirstStop));
      }
    }
    agent.v = initialSpeed;
    agent.stuckTime = 0;
    agent.terminalHolding = false;
    agent.lod = "simple";
    agent.phys = null;
    agent.displayHeading = null;
    agent.blendOffsetX = 0;
    agent.blendOffsetZ = 0;
    agent.yieldStuckTime = 0;
    agent.yieldBypassUntil = 0;
    agent.snapBackCount = 0;
    agent.postRouteExit = false;
    agent.plannedRouteLength = service.sequence.length;
    agent.routeEdgeCumStarts = cand.edgeCumStarts ?? null;
    agent.routeServiceId = service.id;
    agent.routeNumber = service.routeNumber;
    agent.tripId = tripId ?? null;
    agent.routeStops = cand.stops ?? null;
    agent.nextStopIndex = cand.nextStopIndex ?? 0;
    agent.tripDepartSec = cand.departSec ?? null;
    agent.dwellingAtStop = false;
    agent.stopDwellRemaining = 0;
    agent.stopHoldElapsed = 0;
    if (!place(agent, 0)) {
      agent.cursor = null;
      agent.v = 0;
      agent.snapBackCount = 0;
      agent.postRouteExit = false;
      agent.plannedRouteLength = 0;
      agent.routeEdgeCumStarts = null;
      agent.routeServiceId = null;
      agent.routeNumber = null;
      agent.tripId = null;
      agent.routeStops = null;
      agent.nextStopIndex = 0;
      agent.tripDepartSec = null;
      return false;
    }
    agent.active = true;
    const cullRadius = effectiveCullRadius();
    agent.outer.visible = horizontalDistanceToBus(agent, busPoint) <= cullRadius;
    if (tripId) spawnedTripIds.add(tripId);
    stats.spawned++;
    stats.active++;
    return true;
  };

  const spawnScheduledBuses = (clockSec, busPoint, isInitial = false, busHeading = null) => {
    if (!compiledBusRoutes.services.length || !Number.isFinite(clockSec) || !Array.isArray(busPoint)) {
      return 0;
    }
    const candidates = compiledBusRoutes.findDueBusSpawns(clockSec, busPoint, {
      spawnedTripIds,
      playerService,
      minDist: isInitial ? 70 : 120,
      maxDist: 920,
    });
    const cullRadius = effectiveCullRadius();
    const hasHeading = Number.isFinite(busHeading);
    const fwdX = hasHeading ? Math.sin(busHeading) : 0;
    const fwdZ = hasHeading ? Math.cos(busHeading) : 0;
    let spawned = 0;
    for (const cand of candidates) {
      if (countActiveBuses() >= maxBuses) break;
      if (!isInitial && hasHeading && cand.distanceToPlayer <= cullRadius) {
        const dx = cand.x - busPoint[0];
        const dz = cand.z - busPoint[1];
        const forwardDist = dx * fwdX + dz * fwdZ;
        const lateralDist = Math.abs(dx * fwdZ - dz * fwdX);
        const forwardCorridorHalfWidth = Math.max(30, forwardDist * 0.18);
        if (forwardDist > 0 && lateralDist <= forwardCorridorHalfWidth) {
          continue;
        }
      }
      if (activateScheduledBus(cand, busPoint)) spawned++;
    }
    return spawned;
  };

  const deactivate = (agent, reason) => {
    if (!agent.active) return;
    if (agent.outer.visible && stats.visibleDespawned[reason] != null) {
      stats.visibleDespawned[reason]++;
    }
    agent.active = false;
    agent.cursor = null;
    agent.v = 0;
    agent.stuckTime = 0;
    agent.terminalHolding = false;
    agent.lod = "simple";
    agent.phys = null;
    agent.displayHeading = null;
    agent.blendOffsetX = 0;
    agent.blendOffsetZ = 0;
    agent.yieldStuckTime = 0;
    agent.yieldBypassUntil = 0;
    agent.snapBackCount = 0;
    agent.postRouteExit = false;
    agent.plannedRouteLength = 0;
    agent.routeEdgeCumStarts = null;
    agent.routeServiceId = null;
    agent.routeNumber = null;
    agent.tripId = null;
    agent.routeStops = null;
    agent.nextStopIndex = 0;
    agent.tripDepartSec = null;
    agent.dwellingAtStop = false;
    agent.stopDwellRemaining = 0;
    agent.stopHoldElapsed = 0;
    agent.inner.userData.resetWheels?.();
    agent.outer.visible = false;
    if (stats.despawned[reason] != null) stats.despawned[reason]++;
    stats.active = countActive();
  };

  const busPose = (busS, busPos, busV, busHeading, busLat) => ({
    x: busPos[0],
    z: busPos[1],
    y: busPos[2] ?? elevationAt(busS) + CFG.bus.height / 2,
    heading: busHeading,
    halfLength: CFG.bus.length * 0.5,
    halfWidth: CFG.bus.width / 2,
    height: CFG.bus.height,
    speed: busV,
    s: busS,
    lat: busLat,
  });

  const agentPose = (agent) => ({
    x: agent.outer.position.x,
    z: agent.outer.position.z,
    y: agent.outer.position.y + agent.height / 2,
    heading: agent.outer.rotation.y,
    halfLength: agent.length / 2,
    halfWidth: agent.width / 2,
    height: agent.height,
  });

  const AGENT_CELL_SIZE = 32;
  const agentGrid = new Map();
  const activeAgentCells = [];
  const buildAgentGrid = () => {
    for (let i = 0; i < activeAgentCells.length; i++) {
      activeAgentCells[i].length = 0;
    }
    activeAgentCells.length = 0;
    for (const agent of agents) {
      if (!agent.active) continue;
      const cx = Math.floor(agent.outer.position.x / AGENT_CELL_SIZE) + 4096;
      const cz = Math.floor(agent.outer.position.z / AGENT_CELL_SIZE) + 4096;
      const key = cx * 8192 + cz;
      let cell = agentGrid.get(key);
      if (!cell) {
        cell = [];
        agentGrid.set(key, cell);
      }
      if (cell.length === 0) activeAgentCells.push(cell);
      cell.push(agent);
    }
  };

  const buildPathBuckets = () => {
    const buckets = new Map();
    for (const agent of agents) {
      if (!agent.active) continue;
      const item = agent.cursor?.current;
      if (!item) continue;
      if (!buckets.has(item.id)) buckets.set(item.id, []);
      buckets.get(item.id).push(agent);
    }
    for (const bucket of buckets.values()) {
      bucket.sort((a, b) => a.cursor.distance - b.cursor.distance);
    }
    return buckets;
  };

  const gapToLead = (agent, buckets) => {
    const current = agent.cursor.current;
    const bucket = buckets.get(current.id) ?? [];
    const ownDistance = agent.cursor.distance;
    for (const other of bucket) {
      if (other === agent || !other.active) continue;
      if (other.cursor.distance > ownDistance) {
        return {
          gap: other.cursor.distance - ownDistance - (agent.length + other.length) * 0.5,
          leadSpeed: other.v,
        };
      }
    }

    let distanceToEntry = agent.cursor.remainingOnCurrent();
    for (const entry of agent.cursor.entries.slice(1)) {
      const futureBucket = buckets.get(entry.item.id) ?? [];
      const lead = futureBucket.find((other) => other !== agent && other.active);
      if (lead) {
        return {
          gap: distanceToEntry
            + lead.cursor.distance
            - (agent.length + lead.length) * 0.5,
          leadSpeed: lead.v,
        };
      }
      distanceToEntry += entry.item.length;
    }
    return null;
  };

  const horizontalDistanceToBus = (agent, busPoint) => Math.hypot(
    agent.outer.position.x - busPoint[0],
    agent.outer.position.z - busPoint[1],
  );

  const physicsPathClear = (agent) => Boolean(agent.cursor?.current?.edge)
    && agent.cursor.current.edge.physicsSafe !== false
    && agent.cursor.remainingOnCurrent() > PHYSICS_CONNECTOR_APPROACH;

  const promoteToPhysics = (agent, distanceToBus, busHeading) => {
    if (!agent.active || agent.lod === "physics" || !physicsPathClear(agent)) return false;
    const pose = agent.cursor.pose();
    const params = CFG.traffic.physics[agent.physics] ?? CFG.traffic.physics.car;
    if (!pose || !params) return false;
    // A vehicle leaving a connector can still face its old lane. Before an
    // oncoming pass, let its front axle align to within 10 cm of the new
    // lane direction. Starting free steering sooner can cut the inside corner.
    const approachingBus = distanceToBus < CFG.traffic.driver.lookAheadMax + (CFG.bus.length + agent.length) / 2
      && Math.cos(pose.heading - busHeading) < -0.7;
    const headingTolerance = approachingBus ? Math.atan2(0.1, params.wheelbase) : 0.12;
    if (
      agent.displayHeading != null
      && Math.abs(wrapAngle(pose.heading - agent.displayHeading)) > headingTolerance
    ) {
      return false;
    }
    if (Math.hypot(agent.blendOffsetX, agent.blendOffsetZ) > 0.3) return false;
    agent.phys = new NpcPhysics(
      params,
      pose.x + agent.blendOffsetX,
      pose.z + agent.blendOffsetZ,
      agent.displayHeading ?? pose.heading,
    );
    agent.phys.v = agent.v;
    agent.lod = "physics";
    return true;
  };

  const demoteToSimple = (agent) => {
    if (agent.lod === "physics" && agent.phys) {
      agent.v = agent.phys.v;
      const pose = agent.cursor?.pose();
      if (pose) {
        agent.blendOffsetX = clamp(agent.phys.x - pose.x, -3.5, 3.5);
        agent.blendOffsetZ = clamp(agent.phys.z - pose.z, -3.5, 3.5);
      }
      agent.displayHeading = agent.phys.heading;
    }
    agent.phys = null;
    agent.lod = "simple";
  };

  /** 自車との距離に応じて、近い車だけを物理LODへ昇格する。 */
  const updateLod = (busPoint, busHeading) => {
    const physicsConfig = CFG.traffic.lod ?? {};
    const physicsRadius = Number(physicsConfig.physicsRadius);
    const simpleRadius = Number(physicsConfig.simpleRadius);
    const configuredCullRadius = Number(physicsConfig.cullRadius);
    const cullRadius = Number.isFinite(configuredCullRadius)
      ? Math.max(0, configuredCullRadius)
      : Infinity;
    const maxPhysics = Math.max(0, Math.floor(Number(physicsConfig.maxPhysicsVehicles) || 0));
    const ranked = agents
      .filter((agent) => agent.active && agent.cursor?.current)
      .map((agent) => ({ agent, distance: horizontalDistanceToBus(agent, busPoint) }))
      .sort((a, b) => a.distance - b.distance);

    for (const { agent, distance } of ranked) {
      agent.outer.visible = distance <= cullRadius;
      if (agent.lod === "physics" && !agent.phys) agent.lod = "simple";
      // Junction connectors are compiled path geometry.  Keep agents exactly
      // on that geometry, then create a fresh physics state after they reach
      // the next edge instead of carrying steering error through the turn.
      if (agent.lod === "physics" && agent.cursor.current?.connector) {
        demoteToSimple(agent);
      }
      if (agent.lod === "physics" && !physicsPathClear(agent)) {
        demoteToSimple(agent);
      }
      if (agent.lod === "physics" && agent.phys && distance > simpleRadius) {
        demoteToSimple(agent);
      }
    }

    const physicsAgents = ranked
      .filter(({ agent }) => agent.lod === "physics" && agent.phys)
      .sort((a, b) => b.distance - a.distance);
    while (physicsAgents.length > maxPhysics) {
      demoteToSimple(physicsAgents.shift().agent);
    }

    let physicsCount = ranked.reduce(
      (count, { agent }) => count + (agent.lod === "physics" && agent.phys ? 1 : 0),
      0,
    );
    for (const { agent, distance } of ranked) {
      if (physicsCount >= maxPhysics) break;
      if (agent.lod === "simple"
        && physicsPathClear(agent)
        && distance < physicsRadius
        && promoteToPhysics(agent, distance, busHeading)) {
        physicsCount++;
      }
    }
    stats.physicsCount = physicsCount;
    stats.visibleCount = ranked.reduce(
      (count, { agent }) => count + (agent.outer.visible ? 1 : 0),
      0,
    );
  };

  const terminalNodeId = (agent) => {
    const item = agent.cursor?.current;
    if (item?.edge) return item.edge.to;
    if (item?.connector) {
      return runtime.edgeById.get(item.connector.to)?.from ?? item.connector.node;
    }
    return null;
  };

  const endReason = (agent) => runtime.sinkNodeIds.has(terminalNodeId(agent)) ? "sink" : "blocked";

  /** 可視台数が不足した際、指定距離以遠の非表示車両のうち最遠方の1台を解放する。 */
  const recycleFarthest = (minDist = CFG.traffic.spawn.recycleMinDist ?? 850) => {
    if (!lastBusPoint) return false;
    let farthest = null;
    let farthestDist = minDist;
    for (const agent of agents) {
      if (!agent.active || agent.isRouteBus || agent.outer.visible) continue;
      const dist = horizontalDistanceToBus(agent, lastBusPoint);
      if (dist > farthestDist) {
        farthestDist = dist;
        farthest = agent;
      }
    }
    if (!farthest) return false;
    deactivate(farthest, "radius");
    return true;
  };

  const reset = () => {
    for (const agent of agents) {
      agent.active = false;
      agent.cursor = null;
      agent.v = 0;
      agent.stuckTime = 0;
      agent.terminalHolding = false;
      agent.lod = "simple";
      agent.phys = null;
      agent.displayHeading = null;
      agent.blendOffsetX = 0;
      agent.blendOffsetZ = 0;
      agent.yieldStuckTime = 0;
      agent.yieldBypassUntil = 0;
      agent.snapBackCount = 0;
      agent.postRouteExit = false;
      agent.plannedRouteLength = 0;
      agent.routeEdgeCumStarts = null;
      agent.routeServiceId = null;
      agent.routeNumber = null;
      agent.tripId = null;
      agent.routeStops = null;
      agent.nextStopIndex = 0;
      agent.tripDepartSec = null;
      agent.dwellingAtStop = false;
      agent.stopDwellRemaining = 0;
      agent.stopHoldElapsed = 0;
      agent.outer.visible = false;
    }
    junctionBusy.clear();
    junctionPriority.reset();
    stoppedForPlayer.clear();
    spawnedTripIds.clear();
    lastClockSec = null;
    busRefillAccumulator = 0;
    initialSeeded = false;
    lastBusPoint = null;
    stats.active = 0;
    stats.spawned = 0;
    stats.blockedTails = 0;
    stats.physicsCount = 0;
    stats.visibleCount = 0;
    stats.snapBacks = 0;
    stats.visibleTerminalHolds = 0;
    for (const key of Object.keys(stats.despawned)) stats.despawned[key] = 0;
    for (const key of Object.keys(stats.visibleDespawned)) stats.visibleDespawned[key] = 0;
    trafficSpawner.reset?.();
  };

  return {
    agents,
    stats,
    junctionStopTarget: junctionPriority.busTarget,
    junctionSpeedLimit: junctionPriority.busSpeed,
    reset,
    update(dt, busS, busPos, busV, busHeading = 0, busLat = laneCenterAt(busS), clockSec = null) {
      simulationTime += dt;
      if (Number.isFinite(clockSec)) {
        if (lastClockSec != null && Math.abs(clockSec - lastClockSec) > 60) {
          spawnedTripIds.clear();
        }
        lastClockSec = clockSec;
      }
      const bus = busPose(busS, busPos, busV, busHeading, busLat);
      const busPoint = [bus.x, bus.z];
      lastBusPoint = busPoint;

      // 初回だけ、現在の自車位置を基準に周辺エッジへ初期配置する。
      if (!initialSeeded) {
        trafficSpawner.seedInitial(busPoint, tryActivate);
        spawnScheduledBuses(clockSec, busPoint, true, bus.heading);
        initialSeeded = true;
      }
      const cullRadiusNow = effectiveCullRadius();
      let visibleBeforeSpawn = 0;
      for (const agent of agents) {
        if (!agent.active) continue;
        const vis = horizontalDistanceToBus(agent, busPoint) <= cullRadiusNow;
        agent.outer.visible = vis;
        if (vis && !agent.isRouteBus) visibleBeforeSpawn++;
      }
      trafficSpawner.update(dt, busPoint, countActiveGeneric(), tryActivate, {
        visibleCount: visibleBeforeSpawn,
        recycleFarthest,
      });
      if (maxBuses > 0) {
        busRefillAccumulator += dt;
        if (busRefillAccumulator >= 0.5) {
          busRefillAccumulator -= 0.5;
          for (const agent of agents) {
            if (!agent.active || !agent.isRouteBus || agent.outer.visible) continue;
            if (horizontalDistanceToBus(agent, busPoint) > 920) {
              deactivate(agent, "radius");
            }
          }
          spawnScheduledBuses(clockSec, busPoint, false, bus.heading);
        }
      }
      updateLod(busPoint, bus.heading);
      buildAgentGrid();
      const buckets = buildPathBuckets();
      junctionPriority.update(agents, bus, simulationTime, stoppedForPlayer);
      stoppedForPlayer.clear();
      let blockedTails = 0;

      for (const agent of agents) {
        if (!agent.active || !agent.cursor?.current) continue;
        if (agent.isRouteBus && agent.postRouteExit && !agent.outer.visible) {
          deactivate(agent, "sink");
          continue;
        }
        if (agent.lod === "physics" && !physicsPathClear(agent)) {
          demoteToSimple(agent);
        }
        const isPhysics = agent.lod === "physics" && agent.phys;
        const speed = isPhysics ? agent.phys.v : agent.v;
        if (
          agent.isRouteBus &&
          !agent.postRouteExit &&
          agent.plannedRouteLength > 0 &&
          (agent.cursor.currentPlannedIndex ?? 0) >= agent.plannedRouteLength
        ) {
          agent.postRouteExit = true;
          agent.routeStops = null;
          agent.nextStopIndex = 0;
          agent.dwellingAtStop = false;
          if (!agent.outer.visible) {
            deactivate(agent, "sink");
            continue;
          }
        }
        const hasHorizon = agent.cursor.ensureHorizon(Math.max(40, speed * 4));

        const current = agent.cursor.current;
        let gap = gapToLead(agent, buckets);
        let leadSpeed = gap?.leadSpeed ?? 0;
        let leadIsNpc = gap != null;
        gap = gap?.gap ?? Infinity;
        const queueGap = junctionQueue.queueGap(agent, buckets, simulationTime) + CFG.traffic.driver.minGap;
        if (queueGap < gap) {
          gap = queueGap;
          leadSpeed = 0;
          leadIsNpc = false;
        }
        let stoppedForSignalOrBus = false;
        const priority = junctionPriority.npc(agent);
        if (Number.isFinite(priority?.stopDistance)) {
          // IDM leaves its minimum gap; offset the target so the vehicle
          // actually reaches the stop line or yielding position.
          const stopGap = priority.finishStop ? 0 : priority.stopDistance + CFG.traffic.driver.minGap;
          if (stopGap < gap) {
            gap = stopGap;
            leadSpeed = 0;
            leadIsNpc = false;
            stoppedForSignalOrBus = true;
          }
        }
        let yieldingToCrossNpc = false;
        let blockingNpc = null;

        // 同行車として追従する場合と、曲がりながらバスの進路を横切る場合。
        if (horizontalDistanceToBus(agent, busPoint) < 85
          && Math.abs(agent.outer.position.y - (bus.y - bus.height / 2)) < 3.0) {
          const bend = narrowBendPriority(path, agent, bus.s, bus.speed, bus.heading, bus.lat);
          if (bend && bend.carGap + CFG.traffic.driver.minGap < gap) {
            gap = bend.carGap + CFG.traffic.driver.minGap;
            leadSpeed = 0;
            leadIsNpc = false;
            stoppedForSignalOrBus = true;
          }
          const obstacle = playerBusObstacle(agent, bus, speed, path);
          if (obstacle && speed < 0.15 && obstacle.leadSpeed < 0.15 && obstacle.gap <= CFG.traffic.driver.minGap + 0.3) {
            stoppedForPlayer.add(agent);
          }
          if (obstacle && obstacle.gap < gap) {
            gap = obstacle.gap;
            leadSpeed = obstacle.leadSpeed;
            stoppedForSignalOrBus = leadSpeed < 0.5;
          }
        }

        const signalGap = npcRedStopGap(agent.cursor, agent.length, signalsApi, simulationTime);
        if (signalGap < gap) {
          gap = signalGap;
          leadSpeed = 0;
          leadIsNpc = false;
          stoppedForSignalOrBus = true;
        }

        const node = current.edge ? runtime.nodeById.get(current.edge.to) : null;
        const remaining = agent.cursor.remainingOnCurrent();
        const busy = node ? junctionBusy.get(node.id) ?? null : null;
        if (!node?.signal && busy && busy.until > simulationTime && remaining < 12 && simulationTime >= agent.yieldBypassUntil) {
          const ownH = runtime.edgeEndHeading.get(current.edge.id) ?? agent.outer.rotation.y;
          const axisDot = Math.abs(Math.sin(ownH) * Math.sin(busy.heading) + Math.cos(ownH) * Math.cos(busy.heading));
          if (axisDot < 0.75 && remaining > agent.length * 0.5 + 1.0) {
            const stopGap = Math.max(0, remaining - agent.length * 0.5 - 1.5);
            if (stopGap < gap) {
              gap = stopGap;
              leadSpeed = 0;
              leadIsNpc = true;
              yieldingToCrossNpc = true;
            }
          }
        }
        if (
          !current.connector
          && node?.signal
          && simulationTime >= agent.yieldBypassUntil
          && remaining < 16
          && remaining > agent.length * 0.5 + 1.0
          && agent.cursor.entries.length >= 3
          && agent.cursor.entries[1]?.item?.connector
          && agent.cursor.entries[2]?.item?.edge
        ) {
          const exitEdge = agent.cursor.entries[2].item.edge;
          if (exitEdge.length >= agent.length + 6) {
            const exitBucket = buckets.get(exitEdge.id);
            const firstOnExit = exitBucket?.[0] ?? null;
            if (firstOnExit && firstOnExit.active) {
              const firstSpeed = firstOnExit.lod === "physics" && firstOnExit.phys ? firstOnExit.phys.v : firstOnExit.v;
              if (firstSpeed < 0.35 && firstOnExit.cursor.distance - firstOnExit.length * 0.5 < agent.length + 2.5) {
                const boxGap = Math.max(0, remaining - agent.length * 0.5 - 1.5);
                if (boxGap < gap) {
                  gap = boxGap;
                  leadSpeed = 0;
                  leadIsNpc = true;
                  yieldingToCrossNpc = true;
                }
              }
            }
          }
        }
        // 優先関係とは別に、すでに進路を塞いでいる他車との接触を避ける。
        const ownPose = agent.cursor.pose();
        const bypassingYield = simulationTime < agent.yieldBypassUntil;
        if (ownPose && (!bypassingYield || junctionQueue.requiresBodyClearance(agent.cursor))) {
          const baseCx = Math.floor(ownPose.x / AGENT_CELL_SIZE) + 4096;
          const baseCz = Math.floor(ownPose.z / AGENT_CELL_SIZE) + 4096;
          const ownY = agent.outer.position.y;
          for (let dcx = -1; dcx <= 1; dcx++) {
            const rowOffset = (baseCx + dcx) * 8192;
            for (let dcz = -1; dcz <= 1; dcz++) {
              const cell = agentGrid.get(rowOffset + baseCz + dcz);
              if (!cell || !cell.length) continue;
              for (let ci = 0; ci < cell.length; ci++) {
                const other = cell[ci];
                if (other === agent || !other.active) continue;
                if (Math.abs(other.outer.position.y - ownY) >= 3.0) continue;
                const ox = other.outer.position.x, oz = other.outer.position.z;
                const ddx = ox - ownPose.x, ddz = oz - ownPose.z;
                if (ddx * ddx + ddz * ddz > 784) continue;

                if (bypassingYield) {
                  // A timeout can release two misleading centreline projections.
                  // It cannot release space occupied by the other vehicle's body.
                  const obstacle = playerBusObstacle(agent, { ...agentPose(other), speed: 0 }, speed, path);
                  const clearance = obstacle && Math.max(0, obstacle.gap - 0.8) + CFG.traffic.driver.minGap;
                  if (clearance != null && clearance < gap) {
                    gap = clearance;
                    leadSpeed = 0;
                    leadIsNpc = true;
                  }
                  continue;
                }
                const proj = agent.cursor.projectPoint(ox, oz, 22);
                if (proj && proj.arcAhead > 0.5) {
                  const otherH = other.outer.rotation.y;
                  const dot = Math.sin(otherH) * Math.sin(proj.segmentHeading)
                    + Math.cos(otherH) * Math.cos(proj.segmentHeading);
                  const bothOnEdges = !current.connector && !other.cursor?.current?.connector;
                  const sameWay = bothOnEdges
                    && current.edge?.wayId != null
                    && other.cursor?.current?.edge?.wayId === current.edge.wayId;
                  const samePathFuture = agent.cursor.entries.some(
                    (entry, idx) => idx > 0 && entry.item?.id === other.cursor?.current?.id,
                  );
                  const skipParallel = sameWay && (
                    dot < -0.65
                    || (dot > 0.7 && other.cursor.current.id !== current.id && !samePathFuture)
                  );
                  const latThreshold = bothOnEdges && Math.abs(dot) > 0.65
                    ? (agent.width + other.width) * 0.45
                    : (agent.width + other.width) * 0.55;
                  if (!skipParallel && proj.lateral < latThreshold) {
                    const crossGap = Math.max(0, proj.arcAhead - (agent.length + other.length) * 0.55);
                    if (crossGap < gap) {
                      gap = crossGap;
                      leadSpeed = dot > 0.5 ? other.v : 0;
                      leadIsNpc = true;
                      if (dot <= 0.5 || (other.cursor?.current?.id !== current.id && crossGap < 4.0)) {
                        yieldingToCrossNpc = true;
                        blockingNpc = other;
                      }
                    }
                  }
                }
              }
            }
          }
        }

        if (yieldingToCrossNpc && !stoppedForSignalOrBus && speed < 0.15) {
          agent.yieldStuckTime += dt;
          const blockerSpeed = blockingNpc
            ? (blockingNpc.lod === "physics" && blockingNpc.phys ? blockingNpc.phys.v : blockingNpc.v)
            : 1;
          if (
            (agent.yieldStuckTime >= 2.5 && blockerSpeed < 0.15 && (!blockingNpc || agent.id < blockingNpc.id))
            || agent.yieldStuckTime >= 4.0
          ) {
            agent.yieldBypassUntil = simulationTime + 4.5;
            agent.yieldStuckTime = 0;
          }
        } else {
          agent.yieldStuckTime = 0;
        }

        let desired = Math.min(
          agent.vMax,
          priority?.speed ?? Infinity,
          current.edge?.speed ?? 8.5,
          curveSpeedLimit(agent.cursor, speed),
        );
        if (agent.isRouteBus && agent.routeStops?.length) {
          let targetStop = agent.routeStops[agent.nextStopIndex] ?? null;
          while (
            targetStop &&
            !agent.dwellingAtStop &&
            ((agent.cursor.currentPlannedIndex ?? 0) > targetStop.edgeIndex ||
              (agent.cursor.current?.id === targetStop.edgeId &&
                agent.cursor.distance > targetStop.localDist + 3))
          ) {
            agent.nextStopIndex++;
            targetStop = agent.routeStops[agent.nextStopIndex] ?? null;
          }
          if (targetStop) {
            if (agent.dwellingAtStop) {
              desired = 0;
              gap = 0;
              leadSpeed = 0;
              leadIsNpc = false;
              stoppedForSignalOrBus = true;
              agent.stopDwellRemaining -= dt;
              agent.stopHoldElapsed += dt;
              const scheduledDepart = (agent.tripDepartSec ?? 0) + (targetStop.offsetSec ?? 0);
              const scheduleReady = !Number.isFinite(clockSec) || clockSec >= scheduledDepart;
              if (agent.stopDwellRemaining <= 0 && scheduleReady) {
                agent.dwellingAtStop = false;
                agent.stopDwellRemaining = 0;
                agent.stopHoldElapsed = 0;
                agent.nextStopIndex++;
              }
            } else {
              if (!agent.postRouteExit && Number.isFinite(clockSec)) {
                const curIdx = agent.cursor.currentPlannedIndex ?? 0;
                const edgeCum = agent.routeEdgeCumStarts?.[curIdx];
                if (Number.isFinite(edgeCum)) {
                  const curCum = edgeCum + (current.edge ? agent.cursor.distance : 0);
                  const remDist = Math.max(0, targetStop.cumDist - curCum);
                  const targetArriveSec =
                    (agent.tripDepartSec ?? 0) + (targetStop.offsetSec ?? 0) - (targetStop.dwellSec ?? 8);
                  const timeLeft = targetArriveSec - clockSec;
                  if (timeLeft > 1 && remDist > 12) {
                    const pacedSpeed = clamp(remDist / timeLeft, 4.2, desired);
                    desired = Math.min(desired, pacedSpeed);
                  }
                }
              }
              let distToStop = null;
              let arc = 0;
              for (let ei = 0; ei < agent.cursor.entries.length; ei++) {
                const entryItem = agent.cursor.entries[ei].item;
                if (!entryItem) continue;
                const startOnItem = ei === 0 ? agent.cursor.distance : 0;
                if (entryItem.id === targetStop.edgeId) {
                  if (ei > 0 || targetStop.localDist >= startOnItem - 0.5) {
                    const d = arc + Math.max(0, targetStop.localDist - startOnItem);
                    if (d <= 75) distToStop = d;
                  }
                  break;
                }
                arc += Math.max(0, entryItem.length - startOnItem);
                if (arc > 75) break;
              }
              if (distToStop != null) {
                if (distToStop <= 2.2 && speed <= 0.8) {
                  agent.dwellingAtStop = true;
                  agent.stopDwellRemaining = targetStop.dwellSec ?? 8;
                  agent.stopHoldElapsed = 0;
                  desired = 0;
                  gap = 0;
                  leadSpeed = 0;
                  leadIsNpc = false;
                  stoppedForSignalOrBus = true;
                } else {
                  desired = Math.min(desired, Math.sqrt(2 * 1.4 * Math.max(0, distToStop)));
                  const stopGap = Math.max(0.5, distToStop + (CFG.traffic.driver.minGap ?? SIGNAL_STOP_GAP) - 1.0);
                  if (stopGap < gap) {
                    gap = stopGap;
                    leadSpeed = 0;
                    leadIsNpc = false;
                  }
                }
              }
            }
          }
        }
        let res;
        if (isPhysics) {
          if (agent.dwellingAtStop) {
            agent.phys.v = 0;
            agent.phys.throttleState = 0;
            agent.v = 0;
            res = { enteredConnector: null, ended: false };
          } else {
            const accel = idmAcceleration(
              agent.phys.v,
              desired,
              gap,
              gap < Infinity ? leadSpeed : desired,
              {
                minimumGap: CFG.traffic.driver.minGap ?? SIGNAL_STOP_GAP,
                timeHeadway: CFG.traffic.driver.headway ?? 1.35,
              },
            );
            const pedals = pedalsForAccel(agent.phys, accel);
            const steer = steerInput(agent.phys, agent.cursor);
            agent.phys.step(dt, { ...pedals, steer });
            const proj = agent.cursor.project(
              agent.phys.x,
              agent.phys.z,
              agent.phys.v * dt * 4 + 4,
              agent.phys.heading,
            );
            if (proj == null || proj.lateral > 3.0 || proj.headingErr > Math.PI / 3) {
              const pose = agent.cursor.pose();
              if (pose) {
                agent.phys.x = pose.x;
                agent.phys.z = pose.z;
                agent.phys.heading = pose.heading;
              }
              agent.phys.delta = 0;
              agent.phys.throttleState = 0;
              agent.phys.v *= 0.5;
              agent.v = agent.phys.v;
              agent.snapBackCount++;
              stats.snapBacks++;
              if (agent.snapBackCount >= 3) {
                demoteToSimple(agent);
              }
              place(agent, dt);
              if (agent.outer.visible) {
                agent.inner.userData.updateWheels?.(agent.v, dt, 0);
              }
              if (!hasHorizon) blockedTails++;
              continue;
            }
            agent.snapBackCount = 0;
            agent.v = agent.phys.v;
            res = agent.cursor.advance(proj.deltaArc);
          }
        } else {
          agent.v = clamp(
            agent.v + idmAcceleration(
              agent.v,
              desired,
              gap,
              gap < Infinity ? leadSpeed : desired,
              {
                minimumGap: CFG.traffic.driver.minGap ?? SIGNAL_STOP_GAP,
                timeHeadway: CFG.traffic.driver.headway ?? 1.35,
              },
            ) * dt,
            0,
            desired,
          );
          res = agent.cursor.advance(agent.v * dt);
        }
        if (res.enteredConnector) {
          junctionBusy.set(res.enteredConnector.node, {
            until: simulationTime + 1.4,
            heading: runtime.edgeEndHeading.get(res.enteredConnector.from) ?? agent.outer.rotation.y,
          });
        }
        if (res.ended) {
          if (agent.isRouteBus) {
            deactivate(agent, "sink");
            continue;
          }
          // Core routing makes this unreachable for normal agents.  Retain a
          // visible vehicle as a diagnostic-safe fallback; graph-boundary
          // despawn is permitted only after it leaves the culling radius.
          if (agent.outer.visible) {
            agent.v = 0;
            if (agent.phys) agent.phys.v = 0;
            if (!agent.terminalHolding) {
              agent.terminalHolding = true;
              stats.visibleTerminalHolds++;
            }
            place(agent, dt);
            if (!hasHorizon) blockedTails++;
            continue;
          }
          deactivate(agent, endReason(agent));
          continue;
        }

        if (agent.cursor.current?.connector && agent.lod === "physics") {
          demoteToSimple(agent);
        }
        if (agent.lod === "physics" && agent.phys) placePhysics(agent);
        else place(agent, dt);
        const busDistance = horizontalDistanceToBus(agent, busPoint);
        const configuredCullRadius = Number(CFG.traffic.lod?.cullRadius);
        const cullRadius = Number.isFinite(configuredCullRadius)
          ? Math.max(0, configuredCullRadius)
          : Infinity;
        agent.outer.visible = busDistance <= cullRadius;
        if (agent.outer.visible) {
          const steer = agent.lod === "physics" && agent.phys ? (agent.phys.delta ?? 0) : 0;
          agent.inner.userData.updateWheels?.(agent.v, dt, steer);
        }
        if (busDistance > CFG.traffic.spawn.despawnRadius && !agent.outer.visible) {
          deactivate(agent, "radius");
          continue;
        }
        if (agent.v < 0.05 && !agent.outer.visible && !agent.dwellingAtStop && !stoppedForSignalOrBus) {
          agent.stuckTime += dt;
        } else {
          agent.stuckTime = 0;
        }
        if (agent.stuckTime >= 35) {
          deactivate(agent, "stuck");
          continue;
        }
        if (!hasHorizon) blockedTails++;

      }
      stats.blockedTails = blockedTails;
      stats.active = countActive();
      stats.physicsCount = agents.reduce(
        (count, agent) => count + (agent.active && agent.lod === "physics" && agent.phys ? 1 : 0),
        0,
      );
      stats.visibleCount = agents.reduce(
        (count, agent) => count + (agent.active && agent.outer.visible ? 1 : 0),
        0,
      );
      // Check every active vehicle after its final pose, including stopped and
      // repositioned vehicles whose update above ended early.
      for (const agent of agents) {
        if (!agent.active) continue;
        if (Math.abs(agent.outer.position.x - bus.x) >= 25 || Math.abs(agent.outer.position.z - bus.z) >= 25) continue;
        if (orientedBoxesOverlap(agentPose(agent), bus)) return true;
      }
      return false;
    },

    leadGapAhead(busS, busLat, maxDist = 80, bus = null, lateralAt = null, includeSpeed = false) {
      return demoTrafficGap(agents, path, elevationAt, busS, busLat, maxDist, bus, lateralAt, includeSpeed, junctionPriority.npc);
    },
  };
}
