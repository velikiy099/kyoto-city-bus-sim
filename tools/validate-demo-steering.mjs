import assert from "node:assert/strict";
import fs from "node:fs";
import { Object3D } from "three";
import { guideLateralAt } from "../src/route/autoLaneGuides.js";
import { autoSteerTargetS, laneCenterPoint } from "../src/bus/autoSteering.js";
import { BusPhysics } from "../src/bus/busPhysics.js";
import { CFG } from "../src/config.js";
import semantics from "../src/data/definitions/route-semantics.json" with { type: "json" };
import { createRouteRuntime } from "../src/route/routeData.js";
import { createCollisionWorld } from "../src/world/collisions.js";
import { createGraphRuntime } from "../src/world/traffic/graph.js";
import { buildSignals } from "../src/world/traffic/signals.js";
import { bindTrafficStopLines } from "../src/world/traffic/stopLines.js";
import { loadPipelineContext } from "./lib/pipeline-context.mjs";

// The keyboard listener is the only browser dependency of the demo controller.
const priorWindow = globalThis.window;
globalThis.window ??= { addEventListener() {} };
const { autoDriveInput } = await import("../src/debug.js");
if (priorWindow === undefined) delete globalThis.window;

const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const { paths } = loadPipelineContext(semantics.routeId);
const network = read(paths.drivingNetwork);
const runtime = createRouteRuntime(read(paths.generatedRoute), network, semantics);
assert.deepEqual(runtime.route.autoLaneGuides.map(g => g.label), semantics.autoLaneGuides.map(g => g.label));
// 千本十条では白線の手前で右折車線を離れると、隣の直進車と互いに道を塞ぐ。
const jujoLine = network.signals.find(signal => signal.name === "千本十条").stopLineS;
const jujoGuide = runtime.route.autoLaneGuides.find(guide => guide.label === "千本十条右折");
assert.ok(jujoGuide.holdToS >= jujoLine);
// The two lanes converge through the turn. At the painted bar compare with the
// actual right-turn lane center, interpolated between the surrounding road nodes.
const afterLine = network.nodes.findIndex(node => node.s >= jujoLine);
const rightTurnLane = network.trafficPaths.find(p => p.role === "main" && p.direction === 1 && p.lane === 1);
assert.ok(rightTurnLane.active[afterLine - 1] && rightTurnLane.active[afterLine]);
const before = network.nodes[afterLine - 1].s, after = network.nodes[afterLine].s;
const t = (jujoLine - before) / (after - before);
const laneAtLine = (1 - t) * rightTurnLane.laterals[afterLine - 1] + t * rightTurnLane.laterals[afterLine];
assert.ok(Math.abs(guideLateralAt(jujoGuide, jujoLine) - laneAtLine) < 0.01);
const { path, stops } = runtime.route;
const collisions = createCollisionWorld();
const median = network.overlays.roads.medians.find(m => m.id === "median-968042876-968070115-0");
for (let i = 1; i < median.rows.length; i++) {
  const [left, right] = median.rows[i - 1], [nextLeft, nextRight] = median.rows[i];
  const corners = [left, right, nextRight, nextLeft];
  const heights = corners.map(point => point[1]);
  collisions.addPrism(corners.map(([x, , z]) => [x, z]), Math.min(...heights), Math.max(...heights) + 0.18);
}

// The terminal shelter faces east. Its 4 m glass canopy projects over the front
// edge of the platform, level with the bus roof during the final turn.
const terminal = stops.at(-1);
const { x, z } = terminal.anchor;
const canopy = [[-1.7, -0.62], [-0.05, -0.62], [-0.05, 3.38], [-1.7, 3.38]];
collisions.addPrism(canopy.map(([dx, dz]) => [x + dx, z + dz]), terminal.pose.y + 2.51, terminal.pose.y + 2.72);

const { wheelbase, length, width, height, rearOverhang } = CFG.bus;
function drive(stop, startS, initialSpeed, throughS, guide, inspect) {
  let s = startS;
  const [x, z] = laneCenterPoint(path, s, guide ? guideLateralAt(guide, s) : 0);
  const [fx, fz] = path.getTangent(s);
  const bus = new BusPhysics(x, z, Math.atan2(fx, fz));
  bus.v = initialSpeed;
  const target = stop.s - wheelbase - 1.3;
  for (let tick = 0; tick < 6000; tick++) {
    const lookahead = autoSteerTargetS(bus, path, s);
    const phase = lookahead <= target ? 1 - (target - lookahead) / 60 : 1 - (lookahead - target) / 30;
    const t = Math.max(0, Math.min(1, phase));
    const lateral = guide ? guideLateralAt(guide, lookahead) : stop.dockLateral * t * t * (3 - 2 * t);
    bus.step(1 / 60, autoDriveInput(bus, path, s, target, lateral, Infinity, runtime.speedLimitAt, lookahead));
    const projected = path.closestS([bus.x, bus.z], s);
    s = projected.s;
    inspect?.(projected);
    const [fx, fz] = bus.forward;
    const centerOffset = length / 2 - rearOverhang;
    assert.equal(collisions.intersects({
      x: bus.x + centerOffset * fx, z: bus.z + centerOffset * fz, y: runtime.surfaceElevationAt(s) + height / 2,
      heading: bus.heading, halfWidth: width / 2, halfLength: length / 2, height,
    }), false, `Demo hit scenery approaching ${stop.name} at ${s.toFixed(2)} m`);
    if (throughS !== undefined ? s >= throughS : Math.abs(target - s) < 1 && bus.v <= 0.01) return;
  }
  assert.fail(`Demo stalled approaching ${stop.name} at ${s.toFixed(2)} m`);
}

// The compiled route already turns into the through lane on Senbon-dori.
// An extra rightward lane change on the exit crossed the adjacent queue.
const senbon = network.turnIntersections.find(turn => turn.crossName === "千本通" && turn.s < stops[1].s);
const stopApproach = stops[1].s - wheelbase - 1.3 - 60;
for (const guide of runtime.route.autoLaneGuides) {
  const exitSamples = guide.samples.filter(([s]) => s >= senbon.sOut && s < stopApproach);
  assert.ok(exitSamples.every(([, lateral]) => Math.abs(lateral) < 0.5), "Keep the through lane on the Senbon-Oike exit");
}
drive(stops[1], 400, 10, stopApproach);
drive(stops[1], 450, 0, stopApproach);
// At Kujō-Shinsenbon, even an oncoming bus stopped with its nose on the
// northbound bar must leave the full body of the turning bus room to pass.
const graph = createGraphRuntime(network.trafficGraph);
bindTrafficStopLines(graph, network, path);
function addBusAtStopLine(edgeId) {
  const edge = graph.paths.get(edgeId);
  const pose = graph.sample(edge, edge.signalStops[0].distance - length / 2);
  const queuedBus = new Object3D();
  queuedBus.position.set(pose.x, pose.y, pose.z);
  queuedBus.rotation.y = pose.heading;
  collisions.addMovingBox(queuedBus, { height, halfLength: length / 2, halfWidth: width / 2 });
}
addBusAtStopLine("way-968070110-0-r-lane-0");
const kujo = network.turnIntersections.find(turn => turn.crossName === "新千本通");
drive(stops.find(stop => stop.name === "唐戸町"), kujo.sIn - 45, 8, kujo.sOut + 25);
// At Koeda Bridge the steering guide starts in the right-turn lane, 4.5 m
// from the route line. Bringing it back over just 11 m made the bus steer
// left before the right turn and swing into the southeast signal pole.
const signal = network.signals.find(item => item.name === "小枝橋南詰・千本通");
buildSignals(new Object3D(), path, { world: runtime, signals: [signal], collisions });
addBusAtStopLine("way-621847400-0-f-lane-0"); // on the exit, facing the turning bus
addBusAtStopLine("way-957148643-2-f-lane-0"); // opposing approach, both lanes occupied
addBusAtStopLine("way-957148643-2-f-lane-1");
const koedaGuide = runtime.route.autoLaneGuides.find(guide => guide.label === "小枝橋東詰右折");
const turn = network.turnIntersections.find(turn => Math.abs(turn.s - signal.s) < 3);
const rearAtLine = signal.stopLineS - (length - rearOverhang);
const exitStop = stops.find(stop => stop.name === "城南宮道");
function checkKoedaLane({ s, lateral }) {
  if (Math.abs(s - rearAtLine) < 0.15) assert.ok(lateral > 4.2, "Stay in the right-turn lane at the stop line");
  if (s > turn.sOut + 1) assert.ok(Math.abs(lateral) < 0.8, "Finish the turn in the outbound lane");
}
drive(exitStop, koedaGuide.fromS - 3, 7, turn.sOut + 20, koedaGuide, checkKoedaLane);
drive(exitStop, rearAtLine, 0, turn.sOut + 20, koedaGuide, checkKoedaLane);
drive(terminal, terminal.s - 100, 0);
console.log("Demo steering cleared the Senbon-Oike median, Kujō-Shinsenbon queue, Koeda Bridge signal and opposing queues, and terminal shelter.");
