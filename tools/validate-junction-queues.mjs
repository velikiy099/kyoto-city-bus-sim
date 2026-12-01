import assert from "node:assert/strict";
import fs from "node:fs";
import { Scene } from "three";
import { createRouteRuntime } from "../src/route/routeData.js";
import { createTrafficAgents } from "../src/world/traffic/agents.js";
import { orientedBoxesOverlap } from "../src/world/traffic/dynamics.js";
import { createGraphRuntime, RouteCursor } from "../src/world/traffic/graph.js";
import { createJunctionPriority } from "../src/world/traffic/junctionPriority.js";
import { createJunctionQueue } from "../src/world/traffic/junctionQueue.js";
import { buildSignals } from "../src/world/traffic/signals.js";
import { loadPipelineContext, resolveRoot } from "./lib/pipeline-context.mjs";

const ctx = loadPipelineContext("kyoto-18");
const network = JSON.parse(fs.readFileSync(resolveRoot(ctx.paths.drivingNetwork)));
const defs = JSON.parse(fs.readFileSync(resolveRoot("src/data/definitions/npc-vehicles.json")));
const rt = createGraphRuntime(network.trafficGraph), world = createRouteRuntime({}, network);
const path = world.route.path;
const nodes = new Set(["osm:290588448", "osm:311468236"]); // Kujo-Shin-Senbon
const center = rt.nodeById.get([...nodes][0]).point;
const incoming = [...nodes].flatMap(id => rt.nodeById.get(id).incoming)
  .filter(id => !nodes.has(rt.edgeById.get(id).from));
const busS = path.closestS(center).s;
const signals = buildSignals(new Scene(), path, { world, signals: network.signals });
signals.attachNodes(rt);
const traffic = createTrafficAgents(new Scene(), path, rt, { world, npcVehicleDefs: defs }, signals,
  { spawnPoints: [], seedInitial() {}, update() {} });
const rules = createJunctionPriority(rt, path, signals);
const queueGap = createJunctionQueue(rt, signals, 3.2, rules.pathsConflict);
const dt = 1 / 60;
function step() {
  signals.update(dt, busS, 0);
  traffic.update(dt, busS, [center[0] + 65, center[1], 500], 0, 0, 65);
}
function place(index, route, distance, speed = 0) {
  const vehicle = traffic.agents[index], item = rt.paths.get(route[0]);
  const cursor = new RouteCursor(rt, item, 0, route, 0, true);
  cursor.ensureHorizon(distance + 90);
  cursor.advance(distance);
  const p = cursor.pose();
  Object.assign(vehicle, { active: true, cursor, v: speed, displayHeading: p.heading });
  vehicle.outer.position.set(p.x, p.y + 0.04, p.z);
  vehicle.outer.rotation.y = p.heading;
  return vehicle;
}
const box = a => ({ x: a.outer.position.x, z: a.outer.position.z, y: a.outer.position.y + a.height / 2,
  heading: a.outer.rotation.y, halfWidth: a.width / 2, halfLength: a.length / 2, height: a.height });
const fromEast = "way-968070111-5-f-lane-0", fromWest = "way-968070109-2-f-lane-0";
const northMedian = "way-968070108-0-f-lane-0", southMedian = "way-968070108-0-r-lane-0";
const northExit = "way-968070110-0-f-lane-0", southExit = "way-27211288-11-r-lane-0";
const waiting = place(4, [fromWest, northMedian, northExit], rt.paths.get(fromWest).length - 8);
const oncoming = place(17, [fromEast, southMedian, southExit], rt.paths.get(fromEast).length + 3);
function gapAgainst(a, b) { return queueGap(a, new Map([[b.cursor.current.id, [b]]])); }
for (let i = 0; i < 3; i++) {
  queueGap(oncoming, new Map());
  assert.ok(Number.isFinite(gapAgainst(waiting, oncoming)), "Wait for the opposing right turn to clear the median");
  oncoming.cursor.advance(oncoming.cursor.remainingOnCurrent() + 0.5);
}
assert.equal(gapAgainst(waiting, oncoming), Infinity);

const parallel1 = "way-968070109-2-f-lane-1", exit0 = "way-27029347-0-f-lane-0", exit1 = "way-27029347-0-f-lane-1";
const through = place(4, [fromWest, exit0], rt.paths.get(fromWest).length - 8);
assert.equal(gapAgainst(through, place(5, [parallel1, exit1], rt.paths.get(parallel1).length + 2)), Infinity,
  "Clear parallel through lanes should receive green together");
const merging = place(5, [parallel1, exit0], rt.paths.get(parallel1).length + 2);
assert.ok(Number.isFinite(gapAgainst(through, merging)),
  "A concurrent movement merging into the same exit needs space");
const oldBucket = merging.cursor.current.id;
merging.cursor.advance(merging.cursor.remainingOnCurrent() + 1);
assert.equal(queueGap(through, new Map([[oldBucket, [merging]], [parallel1, [{ active: false, cursor: null }]]])),
  Infinity, "Vehicles that moved to another path or despawned during this frame must leave the old queue");

// A stopped truck turning from the same lane can have its rear across the
// straight connector. Releasing a projection timeout must not release its body.
traffic.reset();
const truck = place(22, [fromEast, southMedian, southExit], rt.paths.get(fromEast).length + 6.83);
truck.outer.rotation.y = truck.displayHeading = -1.53;
truck.cursor.advance = () => ({ ended: false }); // hold the truck in the crossing
const following = place(24, [fromEast, "way-26513679-0-f-lane-1"], rt.paths.get(fromEast).length + 0.2);
following.yieldBypassUntil = 8;
for (let frame = 0; frame < 6 / dt; frame++) {
  truck.v = 0;
  step();
  assert.equal(orientedBoxesOverlap(box(truck), box(following)), false, "The follower drove into the stopped turn");
}

// Six real approaches receive five vehicles each. These reproducible fleets
// include crossing straight lanes, opposing right turns, cars and trucks.
function runFleet(planSeed, phase) {
  traffic.reset();
  for (const signal of signals.signals) signal.phase = phase;
  const random = () => (planSeed = (Math.imul(1664525, planSeed) + 1013904223) >>> 0) / 2 ** 32;
  function next(from) {
    const exits = rt.connectorsByEdge.get(from).filter(c => rt.paths.get(c.to).length > 2);
    const right = exits.filter(c => c.turnDirection === "right");
    const other = exits.filter(c => c.turnDirection !== "right");
    const choices = random() < 0.45 && right.length ? right : other.length ? other : exits;
    return choices[Math.floor(random() * choices.length)].to;
  }
  const queues = incoming.map(from => Array.from({ length: 5 }, () => {
    const to = next(from);
    return nodes.has(rt.edgeById.get(to).to) ? [from, to, next(to)] : [from, to];
  }));
  const fleet = [];
  let finished = 0;
  for (let f = 0; f < 168 / dt && finished < 30; f++) {
    if (f % 15 === 0) {
      for (const queue of queues) {
        const route = queue[0];
        if (!route || fleet.some(a => a.active && a.cursor.current.id === route[0] && a.cursor.distance < 16.4)) continue;
        const a = place(fleet.length, queue.shift(), 3.4, 3.5);
        a.exit = route.at(-1);
        fleet.push(a);
      }
    }
    step();
    for (let i = 0; i < fleet.length; i++) {
      const a = fleet[i];
      if (!a.active) continue;
      for (const b of fleet.slice(i + 1)) {
        if (b.active) assert.equal(orientedBoxesOverlap(box(a), box(b)), false, `${a.id} touched ${b.id}`);
      }
      if (a.cursor.current.id === a.exit && a.cursor.distance > Math.min(12, a.cursor.current.length - 0.1)) {
        a.active = false;
        finished++;
      }
    }
  }
  assert.equal(finished, 30, "All approaches must discharge within four signal cycles");
}
runFleet(214814970, 24);
runFleet(3302955451, 34);
console.log("Kujo-Shin-Senbon conflicting paths, timeout clearance and two 30-vehicle fleets passed.");
