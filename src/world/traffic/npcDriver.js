import { CFG } from "../../config.js";
import { clamp, orientedBoxesOverlap } from "./dynamics.js";
import { NpcPhysics } from "./npcPhysics.js";
import { autoSteerTargetS, autoSteeringAngle } from "../../bus/autoSteering.js";

// Route followers use a steering-limited yaw rate even on graph connectors.
// Use the same limit when looking ahead from the vehicle's displayed heading.
export function npcYawRate(agent, speed) {
  const steering = agent.maxSteerRad / (1 + speed / agent.steerSpeedFactor);
  const kinematicRate = speed / agent.wheelbase * Math.tan(steering) * 1.15;
  return Math.min(1.2, Math.max(0.25, kinematicRate), 5.5 / Math.max(2, speed));
}

export function wrapAngle(angle) {
  while (angle > Math.PI) angle -= 2 * Math.PI;
  while (angle < -Math.PI) angle += 2 * Math.PI;
  return angle;
}

export function advanceNpcHeading(heading, target, maxChange) {
  const error = wrapAngle(target - heading);
  return wrapAngle(heading + clamp(error, -maxChange, maxChange));
}

const predictionStep = 1;

// A crossing vehicle needs the first clear stopping point before its path
// intersects the bus's lane, including the rear corner swinging through a turn.
function crossingGap(samples, bus, x, z, heading, forecastDistance, limit, speed) {
  const fx = Math.sin(heading), fz = Math.cos(heading);
  let enter = Infinity, exit = 0, busEnter = Infinity, busExit = -Infinity;
  let initialIntrusion = -Infinity, deepestIntrusion = -Infinity;
  for (const pose of samples) {
    const angle = heading - pose.heading;
    const cos = Math.cos(angle), sin = Math.abs(Math.sin(angle));
    const dx = pose.x - x, dz = pose.z - z;
    const across = Math.abs(dx * fz - dz * fx);
    const along = forecastDistance + dx * fx + dz * fz;
    const length = bus.halfLength + pose.halfLength * Math.abs(cos) + pose.halfWidth * sin;
    const width = bus.halfWidth + pose.halfLength * sin + pose.halfWidth * Math.abs(cos);
    if (cos > 0.7 || across > width + 0.12 || along - length > limit) {
      if (Number.isFinite(enter)) break;
      continue;
    }
    const intrusion = width - across;
    if (pose.d === 0) initialIntrusion = intrusion;
    deepestIntrusion = Math.max(deepestIntrusion, intrusion);
    enter = Math.min(enter, pose.d);
    exit = pose.d;
    busEnter = Math.min(busEnter, along - length);
    busExit = Math.max(busExit, along + length);
  }
  if (!Number.isFinite(enter) || busExit < 0) return Infinity;

  const canClear = exit < samples.at(-1).d;
  // A turn already moving its rear corner out of the lane should finish.
  // Stopping there would leave a stationary obstacle in front of the bus.
  if (canClear && initialIntrusion > 0 && deepestIntrusion <= initialIntrusion + 0.02
    && exit + predictionStep <= 2 * samples[0].halfLength) return Infinity;
  if (canClear && (exit + predictionStep) / Math.max(1, speed) + 0.8 < busEnter / bus.speed) {
    return Infinity;
  }
  return Math.max(0, enter - predictionStep);
}

// A physics-driven car steers towards a lookahead point. Its swept body can
// reach a stopped bus from the next lane even when its graph centreline clears.
function physicsFollowingGap(agent, bus, horizon) {
  const phys = agent.phys;
  if (!phys || Math.cos(phys.heading - bus.heading) < 0.7) return null;
  const dx = bus.x - phys.x, dz = bus.z - phys.z;
  if (dx * Math.sin(phys.heading) + dz * Math.cos(phys.heading) < -bus.halfLength ||
      Math.hypot(dx, dz) > horizon + bus.halfLength + agent.length / 2) return null;

  const predicted = new NpcPhysics(phys.p, phys.x, phys.z, phys.heading);
  predicted.delta = phys.delta;
  const speed = Math.max(1, phys.v);
  const step = 0.4;
  const box = { x: phys.x, z: phys.z, y: 0, heading: phys.heading,
    halfLength: agent.length / 2, halfWidth: agent.width / 2 + 0.08, height: agent.height };
  const end = Math.min(horizon, agent.cursor.remainingOnCurrent());
  for (let d = 0; d <= end; d += step) {
    box.x = predicted.x;
    box.z = predicted.z;
    box.heading = predicted.heading;
    box.y = agent.cursor.poseAt(d).y + 0.04 + agent.height / 2;
    if (orientedBoxesOverlap(bus, box)) {
      return { gap: Math.max(0, d - step), leadSpeed: Math.max(0, bus.speed * Math.cos(bus.heading - box.heading)) };
    }
    predicted.v = speed;
    predicted.step(step / speed, { steer: steerInput(predicted, agent.cursor, d) });
  }
  return null;
}

// Predict the rear overhang as the bus steers out of its turn lane.
function turningRearSweep(bus, path, fx, fz) {
  const sweep = [];
  const center = bus.halfLength - CFG.bus.rearOverhang;
  const driver = { x: bus.x - fx * center, z: bus.z - fz * center, heading: bus.heading,
    v: Math.max(1, bus.speed), maxSteer: CFG.bus.maxSteerDeg * Math.PI / 180 };
  let routeS = bus.s;
  const halfRear = CFG.bus.rearOverhang / 2;
  for (let d = 1; d <= 9; d++) {
    const targetS = autoSteerTargetS(driver, path, routeS);
    const steer = autoSteeringAngle(driver, path, targetS, (bus.lat ?? 0) * Math.max(0, 1 - d / 9));
    const yaw = Math.tan(steer) / CFG.bus.wheelbase;
    driver.x += Math.sin(driver.heading + yaw / 2);
    driver.z += Math.cos(driver.heading + yaw / 2);
    driver.heading += yaw;
    routeS = path.closestS([driver.x, driver.z], routeS, 5).s;
    sweep.push({ ...bus, x: driver.x - Math.sin(driver.heading) * halfRear,
      z: driver.z - Math.cos(driver.heading) * halfRear, heading: driver.heading,
      halfLength: halfRear + 0.15, halfWidth: bus.halfWidth + 0.2 });
  }
  return sweep;
}

export function playerBusObstacle(agent, bus, speed, path) {
  const halfLength = agent.length / 2, halfWidth = agent.width / 2;
  const horizon = Math.min(agent.cursor.remainingDistance(), Math.max(30, 10 + speed * 4));
  const parked = bus.speed < 0.25;
  if (parked && Math.hypot(agent.outer.position.x - bus.x, agent.outer.position.z - bus.z)
    > horizon + halfLength + halfWidth + bus.halfLength + bus.halfWidth) return null;
  // A turning corner can just graze a parked bus between two metre samples.
  const step = parked ? 0.25 : predictionStep;
  const samples = [];
  const start = agent.cursor.pose();
  if (!start) return null;
  const offsetX = agent.outer.position.x - start.x, offsetZ = agent.outer.position.z - start.z;
  let heading = agent.outer.rotation?.y ?? start.heading;
  const travelSpeed = Math.max(1, speed);
  const yawStep = agent.wheelbase ? npcYawRate(agent, travelSpeed) * step / travelSpeed : Math.PI;
  const fx = Math.sin(bus.heading), fz = Math.cos(bus.heading);
  const dx = agent.outer.position.x - bus.x, dz = agent.outer.position.z - bus.z;
  const ahead = dx * fx + dz * fz;
  const alignment = Math.cos(heading - bus.heading);
  const besideParkedBus = parked && Math.abs(ahead) < bus.halfLength + halfLength && alignment > 0.95;
  const across = dx * fz - dz * fx;
  const turningBus = [];
  // A follower in the adjacent outside lane must leave room for the rear
  // corner even if the bus pauses partway through its turn.
  const besideRear = ahead < 1 && ahead > -25 && alignment > 0.75 &&
    Math.abs(across) > bus.halfWidth && Math.abs(across) < 7;
  const curve = besideRear && Number.isFinite(bus.s) && path?.closestS ? path.curvatureAt?.(bus.s + 4, 5) : 0;
  const rearSweep = Math.abs(curve) > 0.04 && across * curve > 0 ? turningRearSweep(bus, path, fx, fz) : [];
  // A car catching the bus obliquely must leave room for the body to swing
  // across its lane, even while the bus's current footprint still clears.
  if (!parked && ahead < bus.halfLength && Math.hypot(dx, dz) < 30 &&
      alignment > 0.7 && alignment < 0.99 && path.curvatureAt) {
    const [tx, tz] = path.getTangent(bus.s);
    const curvature = -path.curvatureAt(bus.s, 4);
    if (fx * tx + fz * tz > 0.9 && Math.abs(curvature) > 0.01) {
      const center = bus.halfLength - CFG.bus.rearOverhang;
      for (const t of [1, 2]) {
        const travel = Math.min(bus.halfLength * 2, t * bus.speed + 0.25 * CFG.bus.maxAccel * t * t);
        const yaw = curvature * travel;
        const futureHeading = bus.heading + yaw;
        turningBus.push({ ...bus, heading: futureHeading, halfWidth: bus.halfWidth + 0.12,
          x: bus.x + travel * Math.sin(bus.heading + yaw / 2) + center * (Math.sin(futureHeading) - fx),
          z: bus.z + travel * Math.cos(bus.heading + yaw / 2) + center * (Math.cos(futureHeading) - fz),
        });
      }
    }
  }
  const junctionEntry = parked && agent.cursor.current.edge && agent.cursor.entries[1]?.item.connector
    ? agent.cursor.remainingOnCurrent() : Infinity;
  let following = physicsFollowingGap(agent, bus, horizon);
  let previousTarget = start.heading;
  for (let d = 0; d <= horizon; d += step) {
    const pose = agent.cursor.poseAt(d);
    if (!pose) break;
    if (d > 0 && besideParkedBus && agent.wheelbase) {
      // A car alongside a stopped bus accelerates out of the turn. At a fixed
      // crawling speed it would rotate farther per metre and swing its tail wider.
      const predictedSpeed = Math.min(agent.vMax ?? 11, Math.sqrt(Math.max(1, speed * speed) + 2 * (d - step / 2)));
      const halfYaw = npcYawRate(agent, predictedSpeed) * step / (2 * predictedSpeed);
      heading = advanceNpcHeading(heading, previousTarget, halfYaw);
      heading = advanceNpcHeading(heading, pose.heading, halfYaw);
    } else if (d > 0) {
      heading = advanceNpcHeading(heading, pose.heading, yawStep);
    }
    previousTarget = pose.heading;
    const offsetScale = Math.exp(-8 * d / travelSpeed);
    // The turning rate changes with speed. Allow room for the swinging corner
    // while the body catches up to the road's heading through a sharp bend.
    const turningAway = besideParkedBus && across * Math.sin(heading - bus.heading) > 0;
    const turningMargin = Math.min(turningAway ? 0.05 : 0.3, halfLength * Math.abs(Math.sin(heading - pose.heading)) * 0.2);
    const cornerMargin = parked ? 0.05 * Math.abs(Math.sin(heading - bus.heading)) : 0;
    const box = {
      d, x: pose.x + offsetX * offsetScale, z: pose.z + offsetZ * offsetScale,
      y: pose.y + 0.04 + agent.height / 2, heading,
      halfLength, halfWidth: halfWidth + turningMargin + cornerMargin, height: agent.height,
    };
    const alongBus = Math.cos(bus.heading - heading);
    const meetsTurningBus = alongBus > 0.7 && (
      (d < travelSpeed * 3 && turningBus.some(future => orientedBoxesOverlap(future, box))) ||
      (d <= Math.max(9, travelSpeed * 3) && rearSweep.some(future => orientedBoxesOverlap(future, box))));
    if ((parked || alongBus > 0.7) && (orientedBoxesOverlap(bus, box) || meetsTurningBus)) {
      const gap = Math.max(0, d - step);
      if (!following || gap < following.gap) following = { gap, leadSpeed: Math.max(0, bus.speed * alongBus) };
      if (parked) {
        if (d < junctionEntry || alongBus > 0.7) return following;
        // A stopped bus obstructs the exit. Wait with the nose before the
        // junction so the bus can pass, then complete the turn in one go.
        box.halfWidth = halfWidth;
        if (orientedBoxesOverlap(bus, box)) {
          return { gap: Math.min(following.gap, Math.max(0, junctionEntry - halfLength)), leadSpeed: 0 };
        }
      }
    }
    if (!parked) {
      box.halfWidth = halfWidth;
      samples.push(box);
    }
  }
  if (!samples.length) return following;
  const nearDistance = clamp(bus.speed * 2.5, 8, 16);
  let gap = crossingGap(samples, bus, bus.x, bus.z, bus.heading, 0, nearDistance, speed);
  if (ahead > 6 && path.getTangent) {
    const [tx, tz] = path.getTangent(bus.s);
    if (fx * tx + fz * tz > 0.96) {
      // Include the route's bend ahead, while retaining the bus's present
      // course above. Its long body cannot follow an abrupt lane tangent.
      const forecastDistance = Math.min(ahead, bus.speed * 6, path.length - bus.s);
      const s = bus.s + forecastDistance;
      const [px, pz] = path.getPoint(s), [nx, nz] = path.getTangent(s);
      const centerOffset = bus.halfLength - CFG.bus.rearOverhang;
      const x = px + nx * centerOffset - nz * bus.lat;
      const z = pz + nz * centerOffset + nx * bus.lat;
      gap = Math.min(gap, crossingGap(samples, bus, x, z, Math.atan2(nx, nz), forecastDistance, Infinity, speed));
    }
  }
  return Number.isFinite(gap) && (!following || gap < following.gap) ? { gap, leadSpeed: 0 } : following;
}

/** pure pursuit操舵。cursor.poseAt(Ld)の点を狙う。返り値-1..1。 */
export function steerInput(phys, cursor, distanceAhead = 0) {
  const D = CFG.traffic.driver;
  let Ld = Math.max(D.lookAheadMin, Math.min(D.lookAheadMax, 4 + phys.v * 1.5));
  // Keep the chord of the pursuit arc close to the lane on tight bends.
  // Use the same preview in the collision predictor as in live steering.
  if (cursor.headingAt) {
    const start = cursor.headingAt(distanceAhead);
    for (const d of [Ld / 2, Ld]) {
      const heading = cursor.headingAt(distanceAhead + d);
      if (start == null || heading == null) continue;
      const curvature = Math.abs(wrapAngle(heading - start)) / d;
      const minimum = Math.max(phys.p.wheelbase * 0.9, phys.v * 0.55);
      Ld = Math.min(Ld, Math.max(minimum, Math.sqrt(0.8 / Math.max(0.001, curvature))));
    }
  }
  const target = cursor.poseAt(distanceAhead + Ld);
  if (!target) return 0;
  const dx = target.x - phys.x;
  const dz = target.z - phys.z;
  const dist = Math.hypot(dx, dz) || 1e-6;
  let alpha = Math.atan2(dx, dz) - phys.heading;
  while (alpha > Math.PI) alpha -= 2 * Math.PI;
  while (alpha < -Math.PI) alpha += 2 * Math.PI;
  const curvature = (2 * Math.sin(alpha)) / dist;
  const deltaDesired = Math.atan(curvature * phys.p.wheelbase);
  return Math.max(-1, Math.min(1, -deltaDesired / phys.maxSteer));
}

/** IDMの目標加速度[m/s²]をthrottle/brakeペダルに変換。 */
export function pedalsForAccel(phys, accel) {
  const p = phys.p;
  if (accel >= 0) {
    const drag = p.rollingDrag + p.speedDrag * phys.v;
    return {
      throttle: Math.max(0, Math.min(1, (accel + drag) / p.maxAccel)),
      brake: 0,
    };
  }
  return {
    throttle: 0,
    brake: Math.max(0, Math.min(0.9, -accel / p.maxBrake)),
  };
}

/** 前方カーブによる速度上限。cursorの先読み経路を2m刻みで走査し、減速距離も考慮して算出。 */
export function curveSpeedLimit(cursor, v) {
  const first = cursor.entries?.[0]?.item;
  if (first?.isStraight && cursor.distance + 40 <= first.length) return Infinity;
  const D = CFG.traffic.driver;
  let limit = Infinity;
  if (typeof cursor.headingAt === "function") {
    let prevHeading = cursor.headingAt(0);
    if (prevHeading == null) return limit;
    for (let ahead = 0; ahead <= 38; ahead += 2) {
      const nextHeading = cursor.headingAt(ahead + 2);
      if (nextHeading == null) break;
      let dh = nextHeading - prevHeading;
      while (dh > Math.PI) dh -= 2 * Math.PI;
      while (dh < -Math.PI) dh += 2 * Math.PI;
      const k = Math.abs(dh) * 0.5;
      if (k > 1e-4) {
        const vCurve = Math.max(2.2, Math.sqrt(D.maxLatAccel / k));
        const vAllowed = Math.sqrt(vCurve * vCurve + 4.4 * ahead);
        if (vAllowed < limit) limit = vAllowed;
      }
      prevHeading = nextHeading;
    }
    return limit;
  }
  for (let ahead = 0; ahead <= 38; ahead += 2) {
    const a = cursor.poseAt(ahead);
    const b = cursor.poseAt(ahead + 2);
    if (!a || !b) break;
    let dh = b.heading - a.heading;
    while (dh > Math.PI) dh -= 2 * Math.PI;
    while (dh < -Math.PI) dh += 2 * Math.PI;
    const k = Math.abs(dh) / 2;
    if (k > 1e-4) {
      const vCurve = Math.max(2.2, Math.sqrt(D.maxLatAccel / k));
      const vAllowed = Math.sqrt(vCurve * vCurve + 2 * 2.2 * ahead);
      limit = Math.min(limit, vAllowed);
    }
  }
  return limit;
}
