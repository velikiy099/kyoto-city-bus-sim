import { CFG } from "../config.js";

/** カーブで長い弦を追うと、交差点に入る前から中央分離帯を横切ってしまう。 */
export function autoSteerTargetS(bus, path, s) {
  // Stay on the shorter preview until the rear axle has cleared the bend.
  const localCurvature = Math.max(Math.abs(path.curvatureAt(Math.max(0, s - CFG.bus.wheelbase))),
    Math.abs(path.curvatureAt(s)), Math.abs(path.curvatureAt(s + 8)));
  const speedLookahead = Math.max(localCurvature > 0.08 ? 4.2 : 6, Math.min(30, 3.2 + bus.v * 1.8));
  const curvature = Math.max(localCurvature, Math.abs(path.curvatureAt(s + speedLookahead, 4)));
  // 弧と弦のずれ ≈ 曲率 × 弦長² / 8。先読みを短くして内側への切り込みを抑える。
  const curveLookahead = Math.max(1.8, bus.v * 0.45, Math.sqrt(8 * 0.05 / Math.max(0.001, curvature)));
  return Math.min(s + Math.min(speedLookahead, curveLookahead), path.length - 0.1);
}

/** Pure pursuit front wheel angle, limited by the available steering lock. */
export function autoSteeringAngle(bus, path, targetS, lateral) {
  const [x, z] = laneCenterPoint(path, targetS, lateral);
  const dx = x - bus.x, dz = z - bus.z;
  const distance = Math.hypot(dx, dz) || 1e-6;
  const alpha = Math.atan2(dx, dz) - bus.heading;
  const desired = Math.atan(2 * CFG.bus.wheelbase * Math.sin(alpha) / distance);
  return Math.max(-bus.maxSteer, Math.min(bus.maxSteer, desired));
}

export function laneCenterPoint(path, s, lat = 0) {
  const [px, pz] = path.getPoint(s);
  const [tx, tz] = path.getTangent(s);
  return [px + -tz * lat, pz + tx * lat];
}
