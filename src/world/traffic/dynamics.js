import { CFG } from "../../config.js";

// ===== 共通走行ダイナミクス =====
export const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

// 停止線のない旧地図のみ交差点手前9mを使う。停止目標は車体の前端基準。
export const SIGNAL_STOP_LINE_OFFSET = 9;
export const SIGNAL_STOP_GAP = 3.2;
export const BUS_FRONT_OFFSET = CFG.bus.length - CFG.bus.rearOverhang;
export const signalStopLineS = (signalS, dir = 1) => signalS - SIGNAL_STOP_LINE_OFFSET * dir;
export const busSignalStopTargetS = (signalS, dir = 1) =>
  signalStopLineS(signalS, dir) - dir * (BUS_FRONT_OFFSET + SIGNAL_STOP_GAP);

/** IDM(知的運転者モデル)に近い追従加速度。前車との速度差を考慮し、
 * 単純な距離比例制御で起きていた急制動・速度振動を抑える。 */
export function idmAcceleration(speed, desiredSpeed, gap = Infinity, leadSpeed = desiredSpeed, options = {}) {
  const acceleration = options.acceleration ?? 1.25;
  const comfortableBrake = options.comfortableBrake ?? 2.0;
  const minimumGap = options.minimumGap ?? 3.2;
  const timeHeadway = options.timeHeadway ?? 1.35;
  const target = Math.max(0.5, desiredSpeed);
  const freeRoad = 1 - Math.pow(speed / target, 4);
  if (!Number.isFinite(gap)) return acceleration * freeRoad;
  const closingSpeed = speed - Math.max(0, leadSpeed);
  const dynamicGap = minimumGap + Math.max(
    0,
    speed * timeHeadway + (speed * closingSpeed) / (2 * Math.sqrt(acceleration * comfortableBrake)),
  );
  const interaction = Math.pow(dynamicGap / Math.max(0.5, gap), 2);
  return clamp(acceleration * (freeRoad - interaction), -5.0, acceleration);
}

export function orientedBoxesOverlap(a, b) {
  // Use the actual vertical overlap. The previous extra 0.35m tolerance made
  // vehicles on a nearby bridge/underpass count as collisions even when their
  // visible bodies were separated.
  if (Math.abs((a.y ?? 0) - (b.y ?? 0)) >= ((a.height ?? 2) + (b.height ?? 2)) * 0.5) return false;
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const aHL = a.halfLength;
  const aHW = a.halfWidth;
  const bHL = b.halfLength;
  const bHW = b.halfWidth;
  const reach = aHL + aHW + bHL + bHW;
  if (Math.abs(dx) > reach || Math.abs(dz) > reach) return false;
  const sa = Math.sin(a.heading);
  const ca = Math.cos(a.heading);
  const sb = Math.sin(b.heading);
  const cb = Math.cos(b.heading);
  const absDotFF = Math.abs(sa * sb + ca * cb);
  const absDotFR = Math.abs(sa * cb - ca * sb);
  if (Math.abs(dx * sa + dz * ca) > aHL + absDotFF * bHL + absDotFR * bHW) return false;
  if (Math.abs(dx * ca - dz * sa) > aHW + absDotFR * bHL + absDotFF * bHW) return false;
  if (Math.abs(dx * sb + dz * cb) > bHL + absDotFF * aHL + absDotFR * aHW) return false;
  if (Math.abs(dx * cb - dz * sb) > bHW + absDotFR * aHL + absDotFF * aHW) return false;
  return true;
}
