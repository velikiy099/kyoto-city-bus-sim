import { CFG } from "./config.js";
import { input } from "./input.js";
import { autoSteerTargetS, autoSteeringAngle, laneCenterPoint } from "./bus/autoSteering.js";

/**
 * デバッグ/自動運転。window.game に API を公開する。
 * ctx: { bus, path, route, traffic, getState } — getState() は毎回最新のゲーム状態を返す
 */
export const dbg = {
  autoDrive: false,
  timeScale: 1,
  fpsSamples: [],
};

const SERVICE_DECEL = CFG.bus.demoServiceDecel;
const RESPONSE_TIME = 0.8; // seconds
const SERVICE_JERK = 1.4; // m/s³

// Convert a requested change in road speed to pedals, including the engine's
// throttle lag and road resistance. Limit the change in normal deceleration.
function speedPedals(bus, acceleration, dt, urgent = false) {
  const B = CFG.bus;
  const pullingAway = Math.abs(bus.v) <= 0.05 && acceleration > 0;
  // BusPhysics applies rolling resistance only after the bus starts moving.
  // Compensating for it while stopped would press the accelerator in a queue.
  const load = bus.v > 0.05 ? B.rollingDrag + B.speedDrag * bus.v : 0;
  if (!urgent) {
    const target = Math.max(-1.5, acceleration);
    acceleration = Math.max(bus.accel - SERVICE_JERK * dt, Math.min(bus.accel + SERVICE_JERK * dt, target));
  }
  const thrust = acceleration + load;
  const response = Math.min(1, dt / B.throttleTau);
  const residual = (1 - response) * bus.throttleState;
  const throttle = Math.max(0, Math.min(1, (thrust / B.maxAccel - residual) / response));
  // Below the launch pedal threshold BusPhysics holds the wheels still.
  // Residual throttle after a short stop can otherwise keep us there forever.
  if (pullingAway) return { throttle: Math.max(0.11, throttle), brake: 0 };
  const braking = (residual + response * throttle) * B.maxAccel - thrust;
  return { throttle, brake: Math.max(0, Math.min(1, braking / B.maxBrake)) };
}

// At a fixed stop, v²/(2a) + t*v is the remaining distance. The linear
// term eases off the brakes as the bus comes to a standstill.
function limitApproach(bus, clearance, leadSpeed, axes, dt, available = clearance) {
  if (leadSpeed === 0 && clearance <= 0.5 && bus.v < 0.4) {
    axes.throttle = 0;
    axes.brake = 0;
    return;
  }
  const offset = SERVICE_DECEL * RESPONSE_TIME;
  const root = Math.sqrt(offset * offset + 2 * SERVICE_DECEL * Math.max(0, clearance));
  const target = Math.max(0, leadSpeed + root - offset + Math.min(0, clearance) / 1.8);
  const closing = bus.v - leadSpeed;
  const acceleration = (target - bus.v) / RESPONSE_TIME - SERVICE_DECEL * Math.max(0, closing) / root;
  const required = Math.max(0, closing) ** 2 / (2 * Math.max(0.1, available));
  const urgent = required > 1.5;
  const demand = urgent ? Math.max(acceleration, -1.2 * required) : acceleration;
  const pedals = speedPedals(bus, demand, dt, urgent);
  axes.throttle = Math.min(axes.throttle, pedals.throttle);
  axes.brake = Math.max(axes.brake, pedals.brake);
}

export function limitSignalApproach(bus, distance, axes, dt = 1 / 60) {
  limitApproach(bus, distance, 0, axes, dt);
}

export function limitTrafficApproach(bus, gap, leadSpeed, axes, dt = 1 / 60) {
  const B = CFG.bus;
  // Leave time to respond if the vehicle ahead also has to stop. For a
  // crossing or a vehicle entering our lane, the conflict is stationary.
  // A queued NPC can retain a tiny positive speed under its own controller.
  const speed = leadSpeed > 0.15 ? leadSpeed : 0;
  const clearance = gap - 4 - 1.5 * Math.min(speed, bus.v);
  limitApproach(bus, clearance, speed, axes, dt, gap - 2);
  const stoppingDistance = 1 + bus.v * B.throttleTau +
    bus.v * bus.v / (2 * B.maxBrake * 0.85) - speed * speed / (2 * 5);
  if (bus.v > 0.05 && gap < stoppingDistance) {
    axes.throttle = 0;
    axes.brake = 1;
  }
}

/** 経路追従オートパイロット(pure pursuit + 速度制御)。対向車AIにも流用 */
export function autoDriveInput(
  bus,
  path,
  s,
  stopTargetS = null,
  targetLat = 0,
  vCap = Infinity,
  speedLimitAt = () => 40 / 3.6,
  steerTargetS = autoSteerTargetS(bus, path, s),
  dt = 1 / 60,
) {
  const B = CFG.bus;
  const maxSteerRad = (B.maxSteerDeg * Math.PI) / 180;
  const steer = -autoSteeringAngle(bus, path, steerTargetS, targetLat) / bus.maxSteer;

  // --- 速度: 制限速度・前方カーブ(横G + 舵角制限)・停止目標から目標速度を決定 ---
  let vTarget = speedLimitAt(s) * 0.92;
  for (let ahead = 0; ahead <= 90; ahead += 3) {
    const sampleS = Math.min(s + ahead, path.length - 1);
    const limit = speedLimitAt(sampleS) * 0.92;
    vTarget = Math.min(vTarget, Math.sqrt(limit * limit + 2 * 0.75 * ahead));
    const k = Math.max(
      Math.abs(path.curvatureAt(sampleS, 6)),
      Math.abs(path.curvatureAt(sampleS, 2)),
    );
    if (k > 1e-4) {
      // 横G 2.2m/s^2 上限と、車速に応じた最大舵角制限の両方を満たす安全速度
      const deltaReq = Math.atan(k * B.wheelbase);
      const steerCap = deltaReq >= maxSteerRad * 0.94
        ? 1.5
        : Math.max(1.5, B.steerSpeedFactor * (maxSteerRad / Math.max(1e-4, deltaReq) - 1) * 0.88);
      const latGCat = Math.max(2.5, Math.sqrt(2.4 / k));
      const apexV = Math.min(latGCat, steerCap);
      const vReach = Math.sqrt(apexV * apexV + 2 * 0.75 * Math.max(0, ahead - 6));
      vTarget = Math.min(vTarget, vReach);
    }
  }
  vTarget = Math.min(vTarget, vCap);
  const axes = { ...speedPedals(bus, (vTarget - bus.v) / RESPONSE_TIME, dt), steer };
  if (stopTargetS != null) limitApproach(bus, stopTargetS - s, 0, axes, dt);
  return axes;
}

export function setupDebug(ctx) {
  const { bus, path, route } = ctx;
  window.game = {
    _ctx: ctx,
    traffic: ctx.traffic,
    topdown: ctx.topdown ?? null,
    input: {
      override: (o) => input.setOverride(o),
      clear: () => input.setOverride(null),
      press: (code) => input.press(code),
    },
    debug: {
      topdown: ctx.topdown ?? null,
      status() {
        const st = ctx.getState();
        return JSON.parse(JSON.stringify(st));
      },
      autoDrive(on = true) {
        dbg.autoDrive = on;
        return `autoDrive=${on}`;
      },
      timeScale(x = 1) {
        dbg.timeScale = Math.max(0.1, Math.min(16, x));
        return `timeScale=${dbg.timeScale}`;
      },
      teleport(stopIndex, offset = -30) {
        const stop = route.stops[stopIndex];
        if (!stop) return "no such stop";
        const s = Math.max(0, stop.s + offset);
        const p = laneCenterPoint(path, s);
        const [tx, tz] = path.getTangent(s);
        bus.x = p[0];
        bus.z = p[1];
        bus.heading = Math.atan2(tx, tz);
        bus.v = 0;
        bus.delta = 0;
        ctx.onTeleport?.(s, stopIndex);
        return `teleported to ${stop.name} ${offset}m`;
      },
      teleportS(targetS) {
        const s = Math.max(0, Math.min(path.length - 0.1, Number(targetS) || 0));
        const p = laneCenterPoint(path, s);
        const [tx, tz] = path.getTangent(s);
        bus.x = p[0];
        bus.z = p[1];
        bus.heading = Math.atan2(tx, tz);
        bus.v = 0;
        bus.delta = 0;
        ctx.onTeleport?.(s, null);
        return `teleported to s=${s.toFixed(1)}`;
      },
      fps() {
        const a = dbg.fpsSamples;
        return a.length
          ? +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(1)
          : 0;
      },
      /**
       * ゲーム内時間を同期的に一気に進める(描画なし・タブ非表示でも動く)。
       * until: 途中終了条件 (state) => bool
       */
      fastForward(seconds = 60, until = null) {
        const t0 = performance.now();
        const n = Math.floor(seconds * 60);
        for (let i = 0; i < n; i++) {
          ctx.tick?.(1 / 60, false);
          if (until && i % 30 === 0 && until(ctx.getState())) break;
        }
        return {
          simulated: `${seconds}s`,
          wallMs: +(performance.now() - t0).toFixed(0),
          state: ctx.getState(),
        };
      },
    },
  };
}

export function recordFrame(dtMs) {
  const fps = 1000 / Math.max(1, dtMs);
  dbg.fpsSamples.push(fps);
  if (dbg.fpsSamples.length > 120) dbg.fpsSamples.shift();
}
