import assert from "node:assert/strict";
import fs from "node:fs";
import { Scene } from "three";
import { createRouteRuntime } from "../src/route/routeData.js";
import { createTrafficAgents } from "../src/world/traffic/agents.js";
import { createCrosswalkWait } from "../src/world/traffic/crosswalkWait.js";
import { createGraphRuntime, RouteCursor } from "../src/world/traffic/graph.js";
import { buildSignals } from "../src/world/traffic/signals.js";
import { loadPipelineContext, resolveRoot } from "./lib/pipeline-context.mjs";

const context = loadPipelineContext("kyoto-18");
const read = file => JSON.parse(fs.readFileSync(resolveRoot(file), "utf8"));
const network = read(context.paths.drivingNetwork);
const definitions = read("src/data/definitions/npc-vehicles.json");
const graph = createGraphRuntime(network.trafficGraph);
const world = createRouteRuntime({}, network);
const path = world.route.path;
const lights = buildSignals(new Scene(), path, { world, signals: network.signals });
lights.attachNodes(graph);
// Both opposing approaches have green; cross traffic and unrelated spawns
// are excluded so that delays can be attributed to the two chosen movements.
const traffic = createTrafficAgents(new Scene(), path, graph, { world, npcVehicleDefs: definitions },
  { sameSignal: lights.sameSignal, shouldNpcStop: () => false }, { spawnPoints: [], seedInitial() {}, update() {} });
const dt = 1 / 60;

// A bus's rear can cover the crossing with its centre already on the far
// side. Use the road surface height when two streets pass over each other.
const stripe = x => [[x, 0, 8], [x, 0, 12], [x + 0.5, 0, 12], [x + 0.5, 0, 8]];
const crosswalkWait = createCrosswalkWait([{ stripes: [stripe(-3), stripe(2.5)] }]);
const busSize = { length: 10, width: 2.45 };
const poseAt = distance => ({ x: 0, z: distance, y: 0, heading: 0 });
assert.ok(crosswalkWait(busSize, 16, poseAt) + busSize.length / 2 < 8);
assert.equal(crosswalkWait(busSize, 21, poseAt), 21);
assert.equal(crosswalkWait(busSize, 16, d => ({ ...poseAt(d), y: 6 })), 16);

// Each sequence starts and ends on an actual lane. Three-edge sequences
// pass through the median of a divided junction.
const cases = [
  { name: "千本御池", parallel: true,
    right: ["way-968042876-2-f-lane-0", "way-117159107-0-r-lane-0"],
    opposite: ["way-1214953113-0-r-lane-0", "way-273254456-0-f-lane-0"],
    straight: ["way-1214953113-0-r-lane-0", "way-968070115-0-f-lane-0"],
  },
  { name: "二条駅東口", parallel: true,
    right: ["way-273255443-2-f-lane-0", "way-273254459-0-f-lane-1"],
    opposite: ["way-462896667-8-f-lane-0", "way-1356147998-0-f-lane-2"],
    left: ["way-462896667-8-f-lane-0", "way-273254459-0-f-lane-1"],
  },
  { name: "後院錦小路", parallel: true,
    right: ["way-296684661-2-f-lane-0", "way-162566126-2-r-lane-0"],
    opposite: ["way-296684661-3-r-lane-0", "way-1376905064-0-f-lane-0"],
    straight: ["way-296684661-3-r-lane-0", "way-296684661-2-r-lane-0"],
    left: ["way-296684661-3-r-lane-0", "way-162566126-2-r-lane-0"],
  },
  { name: "久我", kind: "truck", serial: true,
    right: ["way-27830185-7-f-lane-0", "way-970871892-2-r-lane-0"],
    opposite: ["way-970871893-0-r-lane-0", "way-1450436314-0-f-lane-0"],
  },
  { name: "大宮高辻", serial: true,
    right: ["way-31714691-3-f-lane-0", "way-1219710803-1-r-lane-0"],
    opposite: ["way-31714691-4-r-lane-0", "way-1219710803-2-f-lane-0"],
  },
  { name: "五条大宮", parallel: true,
    right: ["way-28461363-4-f-lane-0", "way-531155903-0-r-lane-0", "way-531155907-1-r-lane-0"],
    opposite: ["way-531152683-4-f-lane-0", "way-531155903-0-f-lane-0", "way-296206310-0-f-lane-0"],
  },
  { name: "九条新千本", parallel: true,
    right: ["way-968070111-5-f-lane-0", "way-968070108-0-r-lane-0", "way-27211288-11-r-lane-0"],
    opposite: ["way-968070109-2-f-lane-0", "way-968070108-0-f-lane-0", "way-968070110-0-f-lane-0"],
    straight: ["way-968070109-2-f-lane-0", "way-27029347-0-f-lane-0"],
  },
  { name: "千本通(岩ノ本町付近)", kind: "truck",
    right: ["way-48458934-3-f-lane-0", "way-63124503-3-f-lane-0", "way-968070098-8-r-lane-0"],
    opposite: ["way-1061759834-1-f-lane-0", "way-63124503-3-r-lane-0", "way-63124503-2-r-lane-0"],
  },
];

function rectangle(x, z, heading, length, width) {
  const forward = [Math.sin(heading), Math.cos(heading)];
  return { x, z, forward, side: [forward[1], -forward[0]], length: length / 2, width: width / 2 };
}

function body(vehicle) {
  const { x, z } = vehicle.outer.position;
  return rectangle(x, z, vehicle.outer.rotation.y, vehicle.length, vehicle.width);
}

const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const radius = (box, axis) => Math.abs(dot(box.forward, axis)) * box.length + Math.abs(dot(box.side, axis)) * box.width;
function cornersToBox(a, b) {
  let nearest = Infinity;
  for (const f of [-a.length, a.length]) {
    for (const s of [-a.width, a.width]) {
      const corner = [a.x - b.x + f * a.forward[0] + s * a.side[0], a.z - b.z + f * a.forward[1] + s * a.side[1]];
      nearest = Math.min(nearest, Math.hypot(Math.max(0, Math.abs(dot(corner, b.forward)) - b.length),
        Math.max(0, Math.abs(dot(corner, b.side)) - b.width)));
    }
  }
  return nearest;
}

// Positive values are the shortest rectangle-to-rectangle distance. A
// negative value is the penetration along the least-overlapping SAT axis.
function clearance(a, b) {
  const delta = [a.x - b.x, a.z - b.z];
  const separation = Math.max(...[a.forward, a.side, b.forward, b.side].map(axis =>
    Math.abs(dot(delta, axis)) - radius(a, axis) - radius(b, axis)));
  return separation <= 0 ? separation : Math.min(cornersToBox(a, b), cornersToBox(b, a));
}

const crossings = network.overlays.roads.crosswalks.map(({ stripes }) => {
  const [a, b] = stripes[0];
  const heading = Math.atan2(b[0] - a[0], b[2] - a[2]);
  const { forward, side } = rectangle(0, 0, heading, 0, 0);
  const points = stripes.flat().map(([x, , z]) => [x, z]);
  const bounds = axis => {
    const values = points.map(point => dot(point, axis));
    return [Math.min(...values), Math.max(...values)];
  };
  const [f0, f1] = bounds(forward), [s0, s1] = bounds(side);
  const box = rectangle(((f0 + f1) * forward[0] + (s0 + s1) * side[0]) / 2,
    ((f0 + f1) * forward[1] + (s0 + s1) * side[1]) / 2, heading, f1 - f0, s1 - s0);
  box.elevation = a[1];
  return box;
});

function place(sequence, kind, fromEnd) {
  const vehicle = traffic.agents.find(a => !a.active && a.physics === kind);
  const entry = graph.paths.get(sequence[0]);
  const cursor = new RouteCursor(graph, entry, Math.max(0, entry.length - fromEnd), sequence, 0, true);
  cursor.ensureHorizon(130);
  assert.equal(cursor.entries.at(-1).item.id, sequence.at(-1), "Resolve the entire requested movement");
  const pose = cursor.pose();
  Object.assign(vehicle, { active: true, cursor, v: 3.5, displayHeading: pose.heading });
  vehicle.outer.position.set(pose.x, pose.y + 0.04, pose.z);
  vehicle.outer.rotation.y = pose.heading;
  return vehicle;
}

function drive(site, movement, control = false) {
  traffic.reset();
  const sequence = site[movement], opposingPair = movement === "opposite";
  const ownRoute = site.right, kind = site.kind ?? "car";
  const entry = graph.edgeById.get(ownRoute[0]), center = graph.nodeById.get(entry.to).point;
  const heading = graph.edgeEndHeading.get(entry.id);
  const nearbyCrossings = crossings.filter(c => Math.hypot(c.x - center[0], c.z - center[1]) < 40);
  // Leave braking distance before the near pedestrian crossing when measuring a planned wait.
  const approach = opposingPair ? 9 : 18;
  const own = control ? null : place(ownRoute, kind, approach);
  const others = [place(sequence, kind, approach + (opposingPair ? 0 : 3))];
  if (!opposingPair && graph.paths.get(sequence[0]).length > approach + 17) others.push(place(sequence, kind, approach + 15));
  const vehicles = own ? [own, ...others] : others;
  const lastHeading = new Map(vehicles.map(a => [a, a.outer.rotation.y]));
  const departure = new Map();
  let minGap = Infinity, overlap = 0, wait = 0, maxWaitYaw = 0, centerDistance = Infinity, crossingGap = Infinity;
  const away = [center[0] + 70, center[1] + 5, 500];
  for (let frame = 0; frame < 65 / dt && departure.size < vehicles.length; frame++) {
    traffic.update(dt, 0, away, 0, 0, 0);
    const turning = (a, route) => {
      const id = a.cursor.current.id;
      const yaw = a.outer.rotation.y - lastHeading.get(a);
      return a.active && id !== route[0] && id !== route.at(-1) && a.v > 0.5 &&
        Math.abs(Math.atan2(Math.sin(yaw), Math.cos(yaw))) > 0.04 * dt;
    };
    if (own?.active) {
      const footprint = body(own);
      for (const other of others) if (other.active) minGap = Math.min(minGap, clearance(footprint, body(other)));
      if (opposingPair && turning(own, ownRoute) && turning(others[0], sequence)) overlap += dt;
      if (!opposingPair && own.v < 0.25 && others.some(a => a.active && a.v > 0.6)) {
        wait += dt;
        const yaw = own.outer.rotation.y - heading;
        maxWaitYaw = Math.max(maxWaitYaw, Math.abs(Math.atan2(Math.sin(yaw), Math.cos(yaw))) * 180 / Math.PI);
        centerDistance = Math.min(centerDistance, Math.hypot(footprint.x + footprint.forward[0] * footprint.length - center[0],
          footprint.z + footprint.forward[1] * footprint.length - center[1]));
        for (const crossing of nearbyCrossings) {
          if (Math.abs(own.outer.position.y - crossing.elevation) < 2)
            crossingGap = Math.min(crossingGap, clearance(footprint, crossing));
        }
      }
    }
    for (const a of vehicles) {
      if (!a.active) continue;
      lastHeading.set(a, a.outer.rotation.y);
      const exit = (a === own ? ownRoute : sequence).at(-1);
      if (a.cursor.current.id === exit && a.cursor.distance >= a.length / 2 + 1.7) {
        departure.set(a, frame * dt);
        a.active = false;
      }
    }
  }
  return { complete: departure.size === vehicles.length, minGap, overlap, wait, maxWaitYaw, centerDistance, crossingGap,
    exits: vehicles.map(a => departure.get(a)), priorityExits: others.map(a => departure.get(a)) };
}

const rounded = value => Number.isFinite(value) ? Number(value.toFixed(2)) : null;
const failures = [];
for (const site of cases) {
  for (const movement of ["opposite", "straight", "left"].filter(m => site[m])) {
    const r = drive(site, movement), label = site.name + " / " + movement;
    let delay = 0;
    if (movement !== "opposite" && r.complete) {
      const solo = drive(site, movement, true);
      assert.ok(solo.complete, "Priority traffic must clear its unobstructed control run");
      delay = Math.max(...r.priorityExits.map((exit, i) => exit - solo.priorityExits[i]));
    }
    console.log(label, JSON.stringify({ clear: r.complete, gapM: rounded(r.minGap), simultaneousTurnS: rounded(r.overlap),
      vehicleExitS: r.exits.map(rounded),
      waitS: rounded(r.wait), waitYawDeg: rounded(r.maxWaitYaw), noseToEntryNodeM: rounded(r.centerDistance),
      waitingBodyToCrosswalkM: rounded(r.crossingGap), priorityDelayS: rounded(delay) }));
    if (!r.complete || r.minGap <= 0) failures.push(label + " did not clear without contact");
    if (movement === "opposite" && site.parallel && r.overlap < 0.5) failures.push(label + " should allow simultaneous turns");
    if (movement === "opposite" && site.serial && r.overlap > dt) failures.push(label + " needs staggered turns");
    if (movement !== "opposite" && delay > 1) failures.push(label + " impeded the priority movement");
    if (movement !== "opposite") {
      if (r.wait < 0.4 || r.maxWaitYaw > 10) failures.push(label + " should wait before turning across the opposing lane");
      if (!(r.crossingGap >= 0)) failures.push(label + " waited on a pedestrian crossing");
    }
  }
}
assert.deepEqual(failures, []);
