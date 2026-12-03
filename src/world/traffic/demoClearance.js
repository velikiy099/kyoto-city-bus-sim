import { CFG } from "../../config.js";
import { BusPhysics } from "../../bus/busPhysics.js";
import { autoSteerTargetS, autoSteeringAngle } from "../../bus/autoSteering.js";
import { orientedBoxesOverlap } from "./dynamics.js";
import { advanceNpcHeading, npcYawRate, wrapAngle } from "./npcDriver.js";
import { narrowBendPriority } from "./narrowBends.js";

const nearHorizon = 4;
const serviceDecel = 1.5;

// Sample the rear axle's route, then place the full body ahead of the axle.
// Predict with the same steering target, wheelbase and steering lock as the
// driver, so the swinging front and rear corners are checked during merges.
export function demoTrafficGap(agents, path, elevationAt, busS, busLat, maxDist, bus, lateralAt, includeSpeed = false, priorityFor = null) {
  const [startX, startZ] = path.getPoint(busS);
  const [tx, tz] = path.getTangent(busS);
  const x = bus?.x ?? startX - tz * busLat;
  const z = bus?.z ?? startZ + tx * busLat;
  const heading = bus?.heading ?? Math.atan2(tx, tz);
  const speed = Math.max(0, bus?.v ?? 0);
  const centerOffset = CFG.bus.length / 2 - CFG.bus.rearOverhang;
  const height = CFG.bus.height;
  const nearby = agents.filter(a => a.active &&
    Math.abs(a.outer.position.x - x) < maxDist + 30 &&
    Math.abs(a.outer.position.z - z) < maxDist + 30);
  if (!nearby.length) return null;

  const samples = [];
  const predicted = new BusPhysics(x, z, heading);
  predicted.v = speed;
  predicted.delta = bus?.delta ?? 0;
  let routeS = busS;
  const stride = 1;
  const dt = stride / Math.max(1, speed);
  // Allow for small lateral changes by either vehicle during braking.
  const sideMargin = Math.min(0.2, speed * 0.04);
  for (let d = 0; d <= maxDist; d += stride) {
    samples.push({
      d, heading: predicted.heading, height, y: elevationAt(routeS) + height / 2,
      x: predicted.x + Math.sin(predicted.heading) * centerOffset,
      z: predicted.z + Math.cos(predicted.heading) * centerOffset,
      halfLength: CFG.bus.length / 2, halfWidth: CFG.bus.width / 2 + sideMargin,
    });
    if (routeS >= path.length - stride) break;
    const targetS = autoSteerTargetS(predicted, path, routeS);
    const desired = autoSteeringAngle(predicted, path, targetS, lateralAt?.(targetS) ?? busLat);
    const maxChange = CFG.bus.steerRate * dt;
    predicted.delta += Math.max(-maxChange, Math.min(maxChange, desired - predicted.delta));
    const yaw = stride * Math.tan(predicted.delta) / CFG.bus.wheelbase;
    predicted.x += stride * Math.sin(predicted.heading + yaw / 2);
    predicted.z += stride * Math.cos(predicted.heading + yaw / 2);
    predicted.heading += yaw;
    routeS = path.closestS([predicted.x, predicted.z], routeS, 6).s;
  }

  const stoppedBus = { ...samples[0], halfWidth: CFG.bus.width / 2 };
  let best = Infinity;
  let leadSpeed = 0;
  for (const a of nearby) {
    const position = a.outer.position;
    const other = {
      x: position.x, z: position.z, y: position.y + a.height / 2,
      heading: a.outer.rotation.y, height: a.height,
      halfLength: a.length / 2, halfWidth: a.width / 2,
    };
    const check = (min, max, currentPosition = false) => {
      for (let i = Math.max(0, Math.floor(min / stride)); i < samples.length; i++) {
        const sample = samples[i];
        if (sample.d > max) break;
        if (orientedBoxesOverlap(sample, other)) {
          const alignment = Math.cos(sample.heading - other.heading);
          const aheadSpeed = currentPosition && alignment > 0.94 ? Math.max(0, (a.v ?? 0) * alignment) : 0;
          if (sample.d < best || (sample.d === best && aheadSpeed < leadSpeed)) {
            best = sample.d;
            leadSpeed = aheadSpeed;
          }
          return sample;
        }
      }
      return null;
    };
    const blockedAt = check(0, maxDist, true);
    const bend = Math.abs(samples[0].y - other.y) < 3 ? narrowBendPriority(path, a, busS, speed, heading, busLat) : null;
    if (bend && bend.busGap <= maxDist && bend.busGap + stride < best) {
      best = bend.busGap + stride;
      leadSpeed = 0;
    }

    // Look along the NPC's chosen route, including curved connectors. A car
    // can start crossing from outside the bus lane during the braking distance.
    // Compare arrival windows so traffic that clears first can proceed.
    if (!a.cursor || best === 0) continue;
    // If a cross-street vehicle already blocks the route, leave the space
    // it needs to exit. Creeping right up to a stopped car can pin both noses
    // in the junction. Parked traffic outside the route reserves no space.
    const crossing = blockedAt && Math.cos(blockedAt.heading - other.heading) < 0.7;
    if (a.v < 0.35 && !crossing) continue;
    const initialAlignment = Math.cos(other.heading - heading);
    const passingOpposite = !blockedAt && initialAlignment < -0.94;
    const forecastSpeed = crossing ? Math.max(1, a.v) : a.v;
    // A yielding driver will stop before entering the junction. Still allow
    // for brake response and overshoot, and keep reserving an occupied exit.
    const stop = Math.min(priorityFor?.(a)?.stopDistance ?? Infinity, bend?.carGap ?? Infinity);
    const forecastDistance = crossing ? Infinity : Math.max(stop + 1, a.v * 0.5 + a.v ** 2 / 4);
    const step = Math.min(0.5, 2 / forecastSpeed);
    let horizon = nearHorizon;
    if (crossing) {
      horizon = Math.max(horizon, (a.length + CFG.bus.width) / forecastSpeed);
    } else if (initialAlignment < 0.7) {
      // Oncoming traffic can also turn across the bus, several short graph
      // segments beyond the approach. Look far enough ahead for service braking.
      horizon = Math.max(horizon, Math.min(7, speed / serviceDecel + step));
    }
    const initialForward = (position.x - x) * Math.sin(heading) + (position.z - z) * Math.cos(heading);
    let approachingFromBehind = false;
    let followingInLane = false;
    if (!crossing && initialForward < -CFG.bus.rearOverhang) {
      // Measure lane separation along the bend. On the bus's tangent a
      // follower 25 m back can appear several metres into the adjacent lane.
      const here = path.closestS([position.x, position.z], busS, maxDist + 30);
      const [fx, fz] = path.getTangent(here.s);
      const followsApproach = here.s < busS - CFG.bus.rearOverhang &&
        Math.sin(other.heading) * fx + Math.cos(other.heading) * fz > 0.94;
      followingInLane = followsApproach && Math.abs(here.lateral - busLat) < CFG.bus.width / 2;
      approachingFromBehind = followsApproach && initialForward < -CFG.bus.rearOverhang - a.length / 2;
    }
    const yawStep = a.wheelbase ? npcYawRate(a, forecastSpeed) * step : Math.PI;
    const start = a.cursor.pose();
    if (!start) continue;
    let previousHeading = start.heading;
    let previousDistance = 0;
    const passingFromBehind = approachingFromBehind && !followingInLane && !blockedAt;
    const gapBeforeForecast = best, speedBeforeForecast = leadSpeed;
    for (let t = step; t <= horizon; t += step) {
      const distance = Math.min(forecastDistance, forecastSpeed * t);
      const pose = a.cursor.poseAt(distance);
      if (!pose) break;
      const blend = Math.exp(-8 * t);
      other.x = pose.x + (position.x - start.x) * blend;
      other.z = pose.z + (position.z - start.z) * blend;
      other.y = pose.y + (position.y - start.y) + a.height / 2;
      let yaw = yawStep;
      if (passingOpposite && a.wheelbase) {
        // A driver slows down for a sharp bend. At that lower speed the rear
        // corner swings farther per metre, even on a turn away from the bus.
        const ds = distance - previousDistance;
        const turn = Math.abs(wrapAngle(pose.heading - previousHeading));
        if (ds > 0 && turn > 0.001) {
          const cornerSpeed = Math.max(2.2, Math.sqrt(CFG.traffic.driver.maxLatAccel * ds / turn));
          if (cornerSpeed < forecastSpeed) yaw = npcYawRate(a, cornerSpeed) * ds / cornerSpeed;
        }
      }
      other.heading = advanceNpcHeading(other.heading, pose.heading, yaw);
      previousHeading = pose.heading;
      previousDistance = distance;
      const alignment = Math.cos(other.heading - heading);
      if (!crossing && t > nearHorizon && initialAlignment <= -0.7 && Math.abs(alignment) >= 0.7) continue;
      if (passingFromBehind && orientedBoxesOverlap(stoppedBus, other)) {
        const along = (other.x - stoppedBus.x) * Math.sin(heading) + (other.z - stoppedBus.z) * Math.cos(heading);
        if (along < 0) {
          // Waiting here would put our rear in this driver's chosen path.
          // It must follow until we clear. Preserve every obstacle already
          // found, including a slow vehicle in front of the turning bus.
          best = gapBeforeForecast;
          leadSpeed = speedBeforeForecast;
          break;
        }
      }
      // A follower in our own lane keeps its gap. Traffic catching up in the
      // neighbouring lane has priority when we intend to merge into it.
      if (followingInLane && Math.cos(other.heading - heading) > 0.75) continue;
      if (crossing) {
        check(0, Math.min(best, blockedAt.d));
        continue;
      }
      const travel = speed * t;
      // Emergency braking can bring the bus to rest during the forecast;
      // another vehicle crossing behind that position cannot obstruct it.
      // For the more distant warning, only consider positions the bus could
      // occupy under normal braking. Near conflicts also allow a full stop.
      let maxDecel = t > nearHorizon ? serviceDecel
        : CFG.bus.maxBrake + CFG.bus.rollingDrag + CFG.bus.speedDrag * speed;
      if (followingInLane || (approachingFromBehind && alignment > 0.75) || (passingOpposite && alignment < -0.94)) {
        // A follower turning off the road, or a vehicle passing beside us,
        // may only reach this space after the bus has cleared it.
        // Account for service braking and any harder stop already under way.
        // Braking for an imagined emergency stop could keep us in its path.
        maxDecel = Math.max(CFG.bus.demoServiceDecel, -(bus?.accel ?? 0));
      }
      const brakingTime = Math.min(t, speed / maxDecel);
      const earliest = speed * brakingTime - 0.5 * maxDecel * brakingTime ** 2 - stride;
      let latest = travel + 0.5 * CFG.bus.maxAccel * t * t + stride;
      // A vehicle turning across us might brake halfway through the turn.
      // Reserve enough distance to stop before that lane, even when it
      // would have cleared our path by maintaining its current speed.
      if (Math.cos(other.heading - heading) < 0.7) {
        latest = Math.max(latest, speed * speed / (2 * 1.5) + speed + 5);
      }
      check(earliest, Math.min(best, latest));
    }
  }
  if (!Number.isFinite(best)) return null;
  const gap = Math.max(0, best - stride);
  return includeSpeed ? { gap, speed: leadSpeed } : gap;
}
