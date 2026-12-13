import * as THREE from "three";
import "./style.css";
import { CFG } from "./config.js";
import { guideLateralAt, smoothstep01 } from "./route/autoLaneGuides.js";
import { loadSessionBundle } from "./route/loadSession.js";
import { listRoutes, resolveRouteId } from "./route/routeRegistry.js";
import { input } from "./input.js";
import { BusPhysics } from "./bus/busPhysics.js";
import { createBusModel } from "./bus/busModel.js";
import { resolveHeadsignPhaseId } from "./bus/destinationDisplay.js";
import {
  buildContinuousTerrain,
  configureTerrainGrid,
  configureWorldHeightSamplers,
  terrainHeightAtWorld,
  roadHeightAtWorld,
} from "./world/declarative/continuousTerrain.js";
import { setupDebug, dbg, autoDriveInput, limitSignalApproach, limitTrafficApproach, recordFrame } from "./debug.js";
import { autoSteerTargetS } from "./bus/autoSteering.js";
import { initHud, updateHud, clearHudMessages } from "./ui/hud.js";
import { createMinimap } from "./ui/minimap.js";
import { showTitle, showResult, showGameOver } from "./ui/screens.js";
import { createTopDownController } from "./ui/topDownCamera.js";
import { buildStops } from "./game/stops.js";
import { createPassengers } from "./game/passengers.js";
import { createScoring } from "./game/scoring.js";
import { createOps } from "./game/gameState.js";
import { createTimetable, fmtTime } from "./game/timetable.js";
import { buildLandmarks, collectLandmarkAsphaltPolygons, resolveTerminusStopOverride } from "./world/landmarks.js";
import { buildNature } from "./world/nature.js";
import { buildRailways } from "./world/railways.js";
import { buildTraffic } from "./world/traffic/index.js";
import { createCollisionWorld } from "./world/collisions.js";
import { buildWorldScenery } from "./world/declarative/buildWorldScenery.js";
import { createAsphaltSurfaceIndex } from "./world/declarative/asphaltSurfaceIndex.js";
import * as sfx from "./audio/sfx.js";
import { createAnnouncements } from "./audio/announcements.js";

const STEP = 1 / 60;
const DOOR_OFFSET = CFG.bus.wheelbase + 1.3; // 後軸→前扉

const selectedRouteId = resolveRouteId(window.location.search);
const { region, world, route } = await loadSessionBundle(selectedRouteId);
const semantics = route.semantics ?? {};
if (semantics.documentTitle || semantics.routeTitle) {
  document.title = semantics.documentTitle ?? semantics.routeTitle;
}

const path = route.path;
const timetable = createTimetable(route.stops, route.definitions.timetable);
const { schedule, firstDepartTime, scheduledClockAt, delayInfo } = timetable;
const announcements = createAnnouncements(route.definitions.announcements);

configureTerrainGrid(world.terrainGrid);
configureWorldHeightSamplers(
  path,
  world.terrainElevationAt,
  world.elevationAt,
  world.roadAttachmentHalfWidthAt,
  world.surfacePath,
);

// ---------------------------------------------------------------- renderer / scene
const app = document.getElementById("app");
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
app.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(CFG.colors.sky);
scene.fog = new THREE.Fog(CFG.colors.fog, 250, 900);

scene.add(new THREE.HemisphereLight(0xf5f8ff, 0x6a7a5a, 1.05));
const sun = new THREE.DirectionalLight(0xfff2dd, 1.1);
sun.position.set(-300, 400, -200);
scene.add(sun);

const baseTerrain = buildContinuousTerrain(path, world.bridges, world.rivers);
scene.add(baseTerrain);
const collisions = createCollisionWorld();
let railwaysView = null;
let asphaltIndex = createAsphaltSurfaceIndex({
  drivingNetwork: world.drivingNetwork,
  extraPolygons: collectLandmarkAsphaltPolygons(world.surfacePath ?? path, world.definitions?.landmarks),
});
// Include the asynchronously fetched PLATEAU layers in the same loading batch as
// the GLB fixtures. A stop saved during play must already have all its obstacles.
const loader = THREE.DefaultLoadingManager;
const worldUrl = world.worldManifestUrl;
loader.itemStart(worldUrl);
const modelsReady = new Promise((resolve) => {
  loader.onLoad = () => {
    loader.onLoad = undefined;
    resolve();
  };
});
const worldReady = buildWorldScenery(scene, path, world, {
  collisions,
  buildRailways,
  buildLandmarks,
  buildNature,
  turnExclusions: world.turnExclusions,
  stops: route.stops,
  elevationAt: world.elevationAt,
  terrainHeightAtWorld,
  roadHeightAtWorld,
  baseTerrain,
}).then((res) => {
  railwaysView = res?.railways ?? null;
  if (res?.asphaltIndex) asphaltIndex = res.asphaltIndex;
}).finally(() => loader.itemEnd(worldUrl)).then(() => modelsReady);

// ---------------------------------------------------------------- bus / game objects
const bus = new BusPhysics();
const busModel = createBusModel({
  destinationDisplayOptions: {
    routeNumber: semantics.routeNumber,
    phases: semantics.headsignPhases,
    oncomingHeadsign: semantics.oncomingHeadsign,
  },
});
scene.add(busModel.root);

const state = {
  phase: "TITLE",
  s: 0,
  lateral: 0,
  offRoute: false,
  onAsphalt: true,
  clock: firstDepartTime - 45, // 始発発車の 45 秒前から乗車扱い
  score: 0,
  fareTotal: 0,
  nextStopIndex: 0,
  doorState: "CLOSED",
  buzzer: false,
  turnSignal: 0, // -1=左(Q), 0=消灯, +1=右(E)
  hazard: false, // ハザード(T)
  blinkTimer: 0,
  blinkOn: false,
  promptText: null,
  camMode: "chase",
  completed: false,
  paused: false,
  demoMode: false,
};

const pax = createPassengers(route.stops.length);
const stopsView = buildStops(scene, path, route.stops, {
  collisions,
  elevationAt: world.elevationAt,
  operatorName: semantics.operatorName ?? region.defaultOperatorName,
  resolveStopOverride: (stop) =>
    resolveTerminusStopOverride(path, stop, world.definitions.landmarks),
});
const scoring = createScoring(state);
let redLightCrossings = 0;
const traffic = buildTraffic(scene, path, {
  collisions,
  world,
  stops: route.stops,
  trafficPaths: world.trafficPaths,
  trafficGraph: world.trafficGraph,
  useTrafficGraph: true,
  playerService: {
    routeId: route.id,
    departureTimeSec: firstDepartTime,
  },
  onRedLight() {
    redLightCrossings++;
  },
});
let completeTimer = null;
let checkpoint = null;
let deferredLaneGuide = null;
const ops = createOps({
  bus,
  route,
  timetable,
  state,
  scoring,
  pax,
  stopsView,
  events: {
    onDoorOpen: () => {
      announcements.cancelStopping();
      sfx.doorAir();
      sfx.doorBuzzer();
    },
    onDoorClose: () => {
      sfx.doorAir();
      sfx.doorBuzzer();
      announcements.announceDoorClose();
    },
    onFare: () => sfx.coin(),
    onBoard: () => sfx.middleDoorSensorBuzzer(1.5),
    onStopServed: saveCheckpoint,
    onBuzzer: () => {
      sfx.buzzer();
      announcements.announceStopping();
    },
    onDepart() {
      const next = route.stops[state.nextStopIndex];
      if (next) announcements.announceNext(next.name);
    },
    onComplete() {
      state.completed = true;
      bus.v = 0;
      bus.throttleState = 0;
      bus.accel = 0;
      bus.latAccel = 0;
      bus.throttleLocked = true;
      dbg.autoDrive = false;
      state.turnSignal = 0;
      state.hazard = false;
      state.blinkTimer = 0;
      state.blinkOn = false;
      pendingDoorToggle = false;
      sfx.setLeftTurnVoice(false);
      sfx.setReverseBuzzer(false);
      const summary = scoring.resultSummary();
      const arrivalClock = state.clock;
      const carried = pax.totalCarried;
      const fare = state.fareTotal;
      const d = delayInfo(arrivalClock, path.length - 1);
      announcements.announceTerminal();
      if (completeTimer) clearTimeout(completeTimer);
      completeTimer = setTimeout(() => {
        completeTimer = null;
        if (!state.completed) return;
        state.phase = "RESULT";
        showResult(
          {
            score: summary.score,
            rank: summary.rank,
            carried,
            fare,
            clock: arrivalClock,
            schedArrival: schedule[schedule.length - 1].time,
            delayText: d.text,
            breakdown: summary.breakdown,
          },
          semantics,
        );
      }, 1200);
    },
  },
  isAutoDrive: () => dbg.autoDrive,
});

function placeBusAtS(s) {
  const [px, pz] = path.getPoint(s);
  const [tx, tz] = path.getTangent(s);
  bus.x = px;
  bus.z = pz;
  bus.heading = Math.atan2(tx, tz);
  bus.v = 0;
  bus.delta = 0;
  bus.gear = 1;
  bus.rpm = 600;
  state.s = s;
}

function saveCheckpoint(stopIndex) {
  checkpoint = {
    stopIndex,
    x: bus.x, z: bus.z, heading: bus.heading,
    s: state.s, lateral: state.lateral,
    offRoute: state.offRoute, onAsphalt: state.onAsphalt,
    clock: state.clock, fareTotal: state.fareTotal,
    service: ops.captureCheckpoint(),
    passengers: pax.captureCheckpoint(),
    scoring: scoring.captureCheckpoint(),
  };
}

function stopBus() {
  bus.v = 0;
  bus.delta = 0;
  bus.throttleState = 0;
  bus.accel = 0;
  bus.latAccel = 0;
  bus.throttleLocked = false;
  bus.reverseArmed = false;
  bus.reverseHold = 0;
  bus.brakeWasDown = false;
  bus.brakeLamp = false;
  bus.reversing = false;
  bus.gear = 1;
  bus.rpm = 600;
}

function clearDriveControls() {
  deferredLaneGuide = null;
  input.clear();
  pendingDoorToggle = false;
  acc = 0;
  state.turnSignal = 0;
  state.hazard = false;
  state.blinkTimer = 0;
  state.blinkOn = false;
}

function endRunOnCollision() {
  if (state.phase !== "RUNNING" || state.completed) return;
  state.phase = "GAME_OVER";
  (state.collisionLog ??= []).push(Math.round(state.s));
  stopBus();
  clearDriveControls();
  clearHudMessages();
  announcements.cancel();
  sfx.stopEngine();
  sfx.stopServiceSounds();
  sfx.collisionImpact();
  showGameOver({
    stopName: route.stops[checkpoint.stopIndex].name,
    onContinue: continueFromStop,
    onQuit: returnToTitle,
  });
}

function continueFromStop() {
  if (state.phase !== "GAME_OVER") return;
  const saved = checkpoint;
  stopBus();
  bus.x = saved.x;
  bus.z = saved.z;
  bus.heading = saved.heading;
  state.s = saved.s;
  state.lateral = saved.lateral;
  state.offRoute = saved.offRoute;
  state.onAsphalt = saved.onAsphalt;
  state.clock = saved.clock;
  state.fareTotal = saved.fareTotal;
  pax.restoreCheckpoint(saved.passengers);
  scoring.restoreCheckpoint(saved.scoring);
  ops.restoreCheckpoint(saved.service);
  traffic.reset();
  clearDriveControls();
  camInit = false;
  hudTimer = 0;
  last = performance.now();
  state.phase = "RUNNING";
}

// ---------------------------------------------------------------- camera
const camera = new THREE.PerspectiveCamera(
  62,
  window.innerWidth / window.innerHeight,
  0.1,
  1000,
);
const camPos = new THREE.Vector3();
const camLook = new THREE.Vector3();
let camInit = false;

function busSurfaceElevationAt(x, z, s = state.s) {
  return state.offRoute ? roadHeightAtWorld(x, z) : route.surfaceElevationAt(s, x, z);
}

function busGradeAt(x, z, fx, fz, s = state.s) {
  if (!state.offRoute) return route.gradeAt(s);
  return (
    (roadHeightAtWorld(x + fx * 3, z + fz * 3) -
      roadHeightAtWorld(x - fx * 3, z - fz * 3)) /
    6
  );
}

function updateCamera(dt) {
  if (state.camMode === "cockpit") {
    busModel.cockpitAnchor.updateWorldMatrix(true, false);
    camera.matrixAutoUpdate = false;
    camera.matrix.copy(busModel.cockpitAnchor.matrixWorld);
    camera.matrixWorldNeedsUpdate = true;
    return;
  }
  camera.matrixAutoUpdate = true;
  const [fx, fz] = bus.forward;
  // 追従カメラも路面標高(跨線橋・枝道)に追従させる
  const camElev = busSurfaceElevationAt(bus.x - fx * 13, bus.z - fz * 13, Math.max(0, state.s - 13));
  const lookElev = busSurfaceElevationAt(bus.x + fx * 8, bus.z + fz * 8, state.s + 8);
  const targetPos = new THREE.Vector3(
    bus.x - fx * 13,
    5.2 + camElev,
    bus.z - fz * 13,
  );
  const targetLook = new THREE.Vector3(
    bus.x + fx * 8,
    2.2 + lookElev,
    bus.z + fz * 8,
  );
  if (!camInit || camPos.distanceTo(targetPos) > 60) {
    camPos.copy(targetPos);
    camLook.copy(targetLook);
    camInit = true;
  }
  const k = 1 - Math.exp(-dt * 4.5);
  camPos.lerp(targetPos, k);
  camLook.lerp(targetLook, k);
  camera.position.copy(camPos);
  camera.lookAt(camLook);
}

// ---------------------------------------------------------------- autoDrive helpers
/** 停車義務: 乗降需要あり、または時刻表対象(全停留所) */
const mustStopAt = (i) => pax.mustStopAt(i) || !!schedule[i]?.checkpoint;

function autoStopTargetS() {
  // 発車ブロック(定刻待ち)中はその場停止を維持
  if (state.promptText?.startsWith("発車時刻")) return state.s;
  // 発車待ち解除直後: いま停まっている停留所は済んでいるので次から探す
  const from = state.waitingDepart
    ? state.nextStopIndex + 1
    : state.nextStopIndex;
  for (let i = from; i < route.stops.length; i++) {
    if (mustStopAt(i) || i === route.stops.length - 1) {
      const target = route.stops[i].s - DOOR_OFFSET;
      if (target < state.s - 10) continue; // 通り過ぎた停留所は諦めて先へ(スタック防止)
      return target;
    }
  }
  return null;
}

function autoStopTarget() {
  if (state.promptText?.startsWith("発車時刻")) return null;
  const from = state.waitingDepart
    ? state.nextStopIndex + 1
    : state.nextStopIndex;
  for (let i = from; i < route.stops.length; i++) {
    if (!mustStopAt(i) && i !== route.stops.length - 1) continue;
    const stop = route.stops[i];
    const target = stop.s - DOOR_OFFSET;
    if (target < state.s - 10) continue;
    return { stop, target };
  }
  return null;
}

function autoDockLateralAt(s, stop) {
  // The next stop advances as soon as the doors close. Keep the previous
  // berth in the steering preview while the tail is still leaving it.
  const previous = route.stops[state.nextStopIndex - 1];
  if (previous?.dockLateral && s < previous.s - DOOR_OFFSET + 24 && !laneGuideAt(s)) {
    const departure = (s - previous.s + DOOR_OFFSET) / 24;
    return previous.dockLateral * (1 - smoothstep01(departure));
  }
  if (!stop?.dockLateral || state.waitingDepart) return 0;
  const target = stop.s - DOOR_OFFSET;
  const approach = 60;
  const depart = 30;
  if (s <= target - approach || s >= target + depart) return 0;
  if (s <= target)
    return (
      stop.dockLateral * smoothstep01((s - (target - approach)) / approach)
    );
  return stop.dockLateral * (1 - smoothstep01((s - target) / depart));
}

function laneGuideAt(s) {
  return route.autoLaneGuides?.find(guide => s >= guide.fromS && s <= guide.toS);
}

function autoLaneGuideLateralAt(s) {
  const guide = laneGuideAt(s);
  if (!guide || guide === deferredLaneGuide) return 0;
  return guideLateralAt(guide, s);
}

function autoTrafficLane(stop, stopS, lookaheadS) {
  const { s, lateral } = state;
  const laneAt = distance => {
    const dockLat = autoDockLateralAt(distance, stop);
    return Math.abs(dockLat) > 1e-3 ? dockLat : autoLaneGuideLateralAt(distance);
  };
  const gapAhead = (distance, lane) => traffic.leadGapAhead(s, lateral, distance, bus, lane, true);
  const obstacle = gapAhead(80, laneAt);
  const lead = obstacle?.gap ?? null;
  const targetLat = laneAt(lookaheadS);
  const returningToLane = deferredLaneGuide && laneGuideAt(lookaheadS) === deferredLaneGuide && Math.abs(lateral - targetLat) > 0.4;
  const planned = { targetLat, lead, leadSpeed: obstacle?.speed ?? 0, vCap: returningToLane ? 3 : Infinity };
  const holdDistance = Math.max(12, bus.v * 2);
  const nextS = s + holdDistance;
  if (lead == null || lead >= holdDistance || Math.abs(laneAt(nextS) - lateral) <= 0.5 ||
      (stopS != null && stopS <= nextS)) return planned;

  // An occupied turn lane can strand the nose of the bus in an adjacent
  // queue. The normal route also follows the turn all the way to the exit.
  const turnLane = autoLaneGuideLateralAt(nextS);
  // A bus already in the turn lane must complete the turn. Cutting back
  // across an adjacent queue here can swing its nose into the bridge railing.
  if (Math.abs(turnLane) > 0.5 && Math.abs(lateral) < Math.abs(lateral - turnLane)) {
    const throughGap = gapAhead(holdDistance + 8, () => 0);
    if (throughGap == null || throughGap.gap > holdDistance) {
      // Rejoining the turn lane mid-corner can swing the bus across the exit.
      deferredLaneGuide = laneGuideAt(nextS);
      return { targetLat: 0, lead: throughGap?.gap ?? null, leadSpeed: throughGap?.speed ?? 0, vCap: 3 };
    }
  }
  // On straight roadway, keep the current lane until the merge is clear.
  const bounds = route.driveBoundsAt(nextS);
  if (Math.abs(path.curvatureAt(s + holdDistance / 2, holdDistance / 2)) < 0.025 &&
      lateral - CFG.bus.width / 2 >= -bounds.left && lateral + CFG.bus.width / 2 <= bounds.right) {
    const holdGap = gapAhead(holdDistance + 8);
    if (holdGap == null || holdGap.gap > holdDistance) return { targetLat: lateral, lead: holdGap?.gap ?? null, leadSpeed: holdGap?.speed ?? 0, vCap: 3 };
  }
  return planned;
}

// ---------------------------------------------------------------- game tick (fixed step)
function tick(dt, ePressed) {
  let axes;
  if (input.overrideActive) {
    axes = input.axes();
  } else if (dbg.autoDrive) {
    const autoStop = autoStopTarget();
    const target = autoStop?.target ?? autoStopTargetS();
    const lookaheadS = autoSteerTargetS(bus, path, state.s);
    const { targetLat, lead, leadSpeed, vCap } = autoTrafficLane(autoStop?.stop, target, lookaheadS);
    const redS = traffic.redStopTarget(state.s, bus.v);
    const yieldS = traffic.junctionStopTarget(state.s);
    const junctionS = Math.min(redS ?? Infinity, yieldS ?? Infinity);
    axes = autoDriveInput(
      bus,
      path,
      state.s,
      target,
      targetLat,
      Math.min(vCap, traffic.junctionSpeedLimit()),
      route.speedLimitAt,
      lookaheadS,
      dt,
    );
    if (Number.isFinite(junctionS) && (target == null || junctionS <= target)) {
      limitSignalApproach(bus, junctionS - state.s, axes, dt);
    }
    if (lead != null) limitTrafficApproach(bus, lead, leadSpeed, axes, dt);
    // ドア操作の自動化: プロンプトが出たら即 F
    if (state.promptText?.startsWith("F :")) ePressed = true;
  } else {
    axes = input.axes();
  }

  bus.step(dt, axes);

  let proj = path.closestS([bus.x, bus.z], state.s, 150);
  if (proj.dist > 60) {
    const fullProj = path.closestS([bus.x, bus.z]);
    if (fullProj.dist < proj.dist) proj = fullProj;
  }
  state.s = proj.s;
  state.lateral = proj.lateral;
  const roadBounds = route.driveBoundsAt(state.s);
  const busHalfWidth = CFG.bus.width / 2;
  state.offRoute =
    state.lateral - busHalfWidth < -roadBounds.left - CFG.road.offroadMargin ||
    state.lateral + busHalfWidth > roadBounds.right + CFG.road.offroadMargin;

  const [bfx, bfz] = bus.forward;
  const centerOffset = CFG.bus.length / 2 - CFG.bus.rearOverhang;
  const busCx = bus.x + bfx * centerOffset;
  const busCz = bus.z + bfz * centerOffset;
  state.onAsphalt =
    !state.offRoute ||
    Boolean(asphaltIndex?.contains(busCx, busCz, 0.5) || asphaltIndex?.contains(bus.x, bus.z, 0.5));

  if (!state.onAsphalt && bus.v > 15 / 3.6) bus.v = 15 / 3.6;

  const busCy = busSurfaceElevationAt(busCx, busCz, state.s) + CFG.bus.height / 2;
  redLightCrossings = 0;
  const hitVehicle = traffic.update(
    dt, state.s, [busCx, busCz, busCy], bus.v, bus.heading, state.lateral, state.clock + dt,
  );
  stopsView.updateWalkers(dt);
  railwaysView?.update?.(dt);
  if (hitVehicle || collisions.intersects({
    x: busCx, y: busCy, z: busCz, heading: bus.heading,
    halfWidth: busHalfWidth, halfLength: CFG.bus.length / 2, height: CFG.bus.height,
  })) {
    endRunOnCollision();
    return;
  }

  state.clock += dt;
  for (let i = 0; i < redLightCrossings; i++) scoring.add(CFG.score.redLight, "信号無視!");
  const hasCenterline = route.hasCenterlineAt(state.s);
  const centerLateral = hasCenterline
    ? route.centerlineLateralAt(busCx, busCz, state.s)
    : -Infinity;
  scoring.tick(dt, bus, route.speedLimitAt(state.s), {
    hasCenterline,
    centerLateral,
  });
  ops.update(dt, ePressed);
}

// ---------------------------------------------------------------- pause overlay
function createPauseOverlay() {
  const div = document.createElement("div");
  div.id = "pause-overlay";
  div.innerHTML = `<div class="pause-card"><div class="pause-title">⏸ PAUSE</div><div class="pause-hint">P キーで再開</div></div>`;
  document.body.appendChild(div);
  return div;
}
let pauseOverlay = null;

function setPaused(on) {
  state.paused = on;
  pendingDoorToggle = false;
  if (!pauseOverlay) pauseOverlay = createPauseOverlay();
  pauseOverlay.style.display = on ? "flex" : "none";
}

function openTitleScreen() {
  showTitle({
    ready: worldReady,
    route,
    semantics,
    schedule,
    availableRoutes: listRoutes(),
    currentRouteId: route.id,
    onSelectRoute(nextRouteId) {
      const params = new URLSearchParams(window.location.search);
      params.set("route", nextRouteId);
      window.location.search = params.toString();
    },
    onStart(demoMode) {
      sfx.initAudio();
      announcements.init();
      if (demoMode) {
        state.demoMode = true;
        dbg.autoDrive = true;
      } else {
        state.demoMode = false;
        dbg.autoDrive = false;
      }
      announcements.announceStart();
      state.phase = "RUNNING";
      state.clock = firstDepartTime - 45;
      saveCheckpoint(0);
    },
    onTopDown() {
      topDownOpenedFromTitle = true;
      state.phase = "TOPDOWN";
      topDown?.toggleInteractive();
    },
  });
}

// ---------------------------------------------------------------- return to title
let topDown = null;
let topDownOpenedFromTitle = false;
function returnToTitle() {
  // ゲーム状態を完全にリセットしてタイトル画面を再表示する
  topDownOpenedFromTitle = false;
  if (topDown?.active) topDown.setActive(false);
  if (completeTimer) {
    clearTimeout(completeTimer);
    completeTimer = null;
  }
  state.phase = "TITLE";
  state.paused = false;
  state.demoMode = false;
  dbg.autoDrive = false;
  checkpoint = null;
  clearDriveControls();
  setPaused(false);
  // 音声を停止
  announcements.cancel();
  sfx.stopEngine();
  sfx.stopServiceSounds();
  // 既存のタイトル画面以外のスクリーンとHUDメッセージを消す
  document.querySelectorAll(".screen").forEach((el) => el.remove());
  clearHudMessages();
  // バスを始発位置・完全停止状態に戻す
  placeBusAtS(Math.max(0.5, route.stops[0].s - DOOR_OFFSET));
  stopBus();
  camInit = false;
  // 乗客・スコア・停留所・NPC交通・時計を全て初期化
  pax.reset();
  scoring.reset();
  stopsView.clearWalkers();
  traffic.reset();
  state.lateral = 0;
  state.offRoute = false;
  state.onAsphalt = true;
  state.fareTotal = 0;
  state.nextStopIndex = 0;
  state.doorState = "CLOSED";
  state.buzzer = false;
  state.promptText = null;
  state.waitingDepart = false;
  state.completed = false;
  state.collisionLog = [];
  state.clock = firstDepartTime - 45;
  ops.resetForNewRun();
  // タイトル再表示
  openTitleScreen();
}

// ---------------------------------------------------------------- frame loop
let minimap = null; // initHud() 後に生成
let last = performance.now();
let acc = 0;
let hudTimer = 0;
let pendingDoorToggle = false;

function frame(now) {
  requestAnimationFrame(frame);
  const dtMs = Math.min(100, now - last);
  last = now;
  recordFrame(dtMs);
  const dt = dtMs / 1000;

  if (topDown?.active) {
    topDown.update(dt);
  } else if (state.phase === "RUNNING") {
    // P キーでポーズトグル(完走後は無効)
    if (!state.completed && input.pressed("KeyP")) setPaused(!state.paused);

    if (!state.paused && !state.completed) {
      if (input.pressed("KeyC"))
        state.camMode = state.camMode === "chase" ? "cockpit" : "chase";
      if (input.pressed("KeyM")) {
        const el = document.getElementById("minimap");
        el.style.display = el.style.display === "none" ? "block" : "none";
      }
      if (input.pressed("KeyR") && !state.demoMode) {
        if (!state.onAsphalt)
          scoring.add(CFG.score.offroadReset, "コース外から復帰");
        placeBusAtS(state.s);
        camInit = false;
      }

      // Q / E / T キーでウインカー(左 / 右) / ハザードをトグル (Shift+T は真上ビュー切替)
      const shiftHeld = input.held("ShiftLeft") || input.held("ShiftRight");
      if (input.pressed("KeyT") && !shiftHeld) {
        state.hazard = !state.hazard;
        state.turnSignal = 0;
        state.blinkTimer = 0;
        state.blinkOn = state.hazard;
        if (state.blinkOn) sfx.blinkerClick(true);
      } else if (input.pressed("KeyQ")) {
        state.hazard = false;
        state.turnSignal = state.turnSignal === -1 ? 0 : -1;
        state.blinkTimer = 0;
        state.blinkOn = state.turnSignal !== 0;
        if (state.blinkOn) sfx.blinkerClick(true);
      } else if (input.pressed("KeyE")) {
        state.hazard = false;
        state.turnSignal = state.turnSignal === 1 ? 0 : 1;
        state.blinkTimer = 0;
        state.blinkOn = state.turnSignal !== 0;
        if (state.blinkOn) sfx.blinkerClick(true);
      }
      if (state.hazard || state.turnSignal !== 0) {
        state.blinkTimer += dt;
        let phaseDur = state.blinkOn ? 0.354 : 0.332;
        while (state.blinkTimer >= phaseDur) {
          state.blinkTimer -= phaseDur;
          state.blinkOn = !state.blinkOn;
          sfx.blinkerClick(state.blinkOn);
          phaseDur = state.blinkOn ? 0.354 : 0.332;
        }
      } else {
        state.blinkTimer = 0;
        state.blinkOn = false;
      }

      // . キー長押し中、停留所停車中のみ時間4倍速
      const dotHeld = input.held("Period");
      const atStop = state.doorState !== "CLOSED" || state.waitingDepart;
      const timeMultiplier = dotHeld && atStop ? 4 : 1;

      if (input.pressed("KeyF")) pendingDoorToggle = true;
      acc += dt * dbg.timeScale * timeMultiplier;
      let steps = 0;
      const maxSteps = Math.ceil(6 * dbg.timeScale * timeMultiplier);
      while (acc >= STEP && steps < maxSteps) {
        acc -= STEP;
        tick(STEP, pendingDoorToggle);
        pendingDoorToggle = false;
        steps++;
        if (state.phase !== "RUNNING" || state.completed) {
          acc = 0;
          break;
        }
      }
      if (steps === maxSteps) acc = 0;
    }
  }

  const [modelFx, modelFz] = bus.forward;
  busModel.update(
    bus,
    dt,
    busSurfaceElevationAt(bus.x, bus.z, state.s),
    busGradeAt(bus.x, bus.z, modelFx, modelFz, state.s),
    {
      headsignPhaseId: resolveHeadsignPhaseId(
        semantics.headsignPhases,
        route.stops,
        state.nextStopIndex,
        state.s,
      ),
      buzzer: Boolean(state.buzzer && state.doorState === "CLOSED"),
      doorOpen: state.doorState !== "CLOSED",
      braking: bus.brakeLamp,
      reversing: bus.reversing,
      turnLeft: state.blinkOn && (state.hazard || state.turnSignal === -1),
      turnRight: state.blinkOn && (state.hazard || state.turnSignal === 1),
    },
  );
  if (!topDown?.active) {
    updateCamera(dt);
  }
  if (!topDown?.active && state.phase === "RUNNING" && !state.paused && !state.completed) {
    sfx.updateEngine(bus.speedKmh, bus.throttleState);
    sfx.setLeftTurnVoice(
      !state.hazard && state.turnSignal === -1 && state.doorState === "CLOSED",
    );
    sfx.setReverseBuzzer(Boolean(bus.reversing));
  } else {
    sfx.stopEngine();
  }

  hudTimer -= dt;
  if (hudTimer <= 0 && !topDown?.active && state.phase !== "TITLE" && state.phase !== "TOPDOWN") {
    hudTimer = 0.1;
    const i = Math.min(state.nextStopIndex, route.stops.length - 1);
    const nextStop = route.stops[i];
    const distTo = Math.max(0, nextStop.s - (state.s + DOOR_OFFSET));
    let sub;
    if (state.completed) sub = "終点 おつかれさまでした";
    else if (state.doorState !== "CLOSED") sub = "乗降中";
    else if (state.buzzer)
      sub = `🔔 つぎ とまります ・ あと${distTo.toFixed(0)}m`;
    else if (mustStopAt(i)) sub = `要停車 ・ あと${distTo.toFixed(0)}m`;
    else sub = `通過可 ・ あと${distTo.toFixed(0)}m`;
    const started = state.nextStopIndex > 0 || state.clock > firstDepartTime;
    const d = started ? delayInfo(state.clock, state.s) : null;
    updateHud({
      speedKmh: bus.speedKmh,
      limitKmh: route.speedLimitKmhAt(state.s),
      clock: state.clock,
      score: Math.round(state.score),
      passengers: pax.onboard,
      fareTotal: state.fareTotal,
      demoMode: state.demoMode,
      nextStopName: state.completed ? "── 終点 ──" : nextStop.name,
      nextStopSchedule: state.completed ? null : fmtTime(schedule[i].time),
      nextStopSub: sub,
      delayText: d?.text ?? "--",
      delayKind: d?.kind ?? "ontime",
    });
    minimap?.update([bus.x, bus.z], state.nextStopIndex);
  }

  renderer.render(scene, topDown?.active ? topDown.camera : camera);
  input.endFrame();
}

// ---------------------------------------------------------------- boot
initHud();
minimap = createMinimap(path, route.stops, {
  origin: semantics.origin,
  terminal: semantics.terminal,
});
placeBusAtS(Math.max(0.5, route.stops[0].s - DOOR_OFFSET)); // 始発: 前扉を生成済み停止姿勢に合わせて待機

topDown = createTopDownController({
  scene,
  renderer,
  path,
  route,
  region,
  bus,
  busModel,
  terrainHeightAtWorld,
  worldReady,
  onDismissOverlays() {
    document.querySelectorAll(".screen").forEach((el) => el.remove());
    if (state.phase === "TITLE") state.phase = "TOPDOWN";
  },
  onActiveChange(isActive) {
    acc = 0;
    last = performance.now();
    if (!isActive && state.phase === "TOPDOWN") {
      if (topDownOpenedFromTitle) {
        topDownOpenedFromTitle = false;
        state.phase = "TITLE";
        openTitleScreen();
      } else {
        state.phase = "RUNNING";
        state.clock = firstDepartTime - 45;
        if (!checkpoint) saveCheckpoint(0);
        camInit = false;
        hudTimer = 0;
      }
    }
  },
});
window.__topdown = topDown.api;
worldReady.then(() => topDown.onWorldReady());

document.getElementById("topdown-toggle-btn")?.addEventListener("click", () => {
  if (state.phase === "RUNNING" || state.phase === "TOPDOWN" || topDown.active) {
    topDown.toggleInteractive();
  }
});

setupDebug({
  bus,
  path,
  route,
  traffic,
  scene,
  camera,
  topdown: topDown.api,
  tick: (dt, e) => {
    if (state.phase === "RUNNING" && !state.completed && !state.paused) tick(dt, e);
  },
  getState: () => ({
    routeId: route.id,
    regionId: region.id,
    phase: state.phase,
    s: +state.s.toFixed(1),
    x: +bus.x.toFixed(1),
    z: +bus.z.toFixed(1),
    lateral: +state.lateral.toFixed(2),
    vKmh: +bus.speedKmh.toFixed(1),
    rpm: Math.round(bus.rpm),
    gear: bus.gear,
    turnSignal: state.turnSignal,
    hazard: state.hazard,
    brakeLamp: bus.brakeLamp,
    reversing: bus.reversing,
    doorState: state.doorState,
    waitingDepart: !!state.waitingDepart,
    nextStopIndex: state.nextStopIndex,
    nextStop:
      route.stops[Math.min(state.nextStopIndex, route.stops.length - 1)]?.name,
    prompt: state.promptText,
    clock: Math.round(state.clock),
    delay: delayInfo(state.clock, state.s).delay,
    score: Math.round(state.score),
    onboard: pax.onboard,
    carried: pax.totalCarried,
    fare: state.fareTotal,
    buzzer: state.buzzer,
    offRoute: state.offRoute,
    onAsphalt: state.onAsphalt,
    collisionLog: state.collisionLog ?? [],
    autoDrive: dbg.autoDrive,
    timeScale: dbg.timeScale,
    paxSeed: pax.seed,
    boardPlan: pax.board.join(","),
    alightPlan: pax.alight.join(","),
  }),
  onTeleport: (s, stopIndex) => {
    deferredLaneGuide = null;
    state.s = s;
    camInit = false;
    ops.resetTo(stopIndex ?? 0);
    traffic.reset();
    state.clock = scheduledClockAt(s); // ダイヤも位置に同期
  },
});

openTitleScreen();

// ---------------------------------------------------------------- Shift+R: タイトルへ戻る / V or Shift+T: 真上ビュー切替
window.game.debug.returnToTitle = returnToTitle;
function isReturnToTitleShortcut(e) {
  // Keyboard layouts may expose either `code` or the shifted character in
  // `key`; accept both so the documented shortcut works consistently.
  return (
    !e.repeat &&
    e.shiftKey &&
    (e.code === "KeyR" || e.key?.toLowerCase() === "r")
  );
}
function isTopDownShortcut(e) {
  if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return false;
  if (e.target && ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) return false;
  if (!e.shiftKey && e.code === "KeyV") return true;
  if (e.shiftKey && (e.code === "KeyT" || e.key?.toLowerCase() === "t")) return true;
  return false;
}
window.addEventListener("keydown", (e) => {
  // The shortcut is also useful from the result screen, and should be
  // ignored only while the title screen is already visible.
  if (isReturnToTitleShortcut(e) && state.phase !== "TITLE") {
    e.preventDefault();
    returnToTitle();
    return;
  }
  if (isTopDownShortcut(e) && (state.phase === "RUNNING" || state.phase === "TOPDOWN" || topDown.active)) {
    e.preventDefault();
    topDown.toggleInteractive();
  }
});

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  topDown?.onResize();
});

requestAnimationFrame(frame);
console.info(
  `[M4] game loop ready: ${route.name} ${path.length.toFixed(0)}m / ${route.stops.length} stops / pax seed=${pax.seed}`,
);
