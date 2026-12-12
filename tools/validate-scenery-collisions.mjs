import assert from "node:assert/strict";
import fs from "node:fs";
import { BoxGeometry, Group, InstancedMesh, Matrix4, Mesh, Scene, Vector3 } from "three";
import { CFG } from "../src/config.js";
import { autoSteerTargetS } from "../src/bus/autoSteering.js";
import { BusPhysics } from "../src/bus/busPhysics.js";
import { createRouteRuntime } from "../src/route/routeData.js";
import { createCollisionWorld } from "../src/world/collisions.js";
import { buildRailways } from "../src/world/railways.js";
import { addCompiledRail } from "../src/world/nature.js";
import { buildLandmarks } from "../src/world/landmarks.js";
import { configureTerrainGrid, configureWorldHeightSamplers, snapHierarchyToTerrain } from "../src/world/declarative/continuousTerrain.js";
import { loadPipelineContext } from "./lib/pipeline-context.mjs";

const bus = { x: 0, y: 1.5, z: 0, halfWidth: 1.245, halfLength: 5.245, height: 3, heading: 0 };

// The opening between the wings of a concave building is driveable.
const buildings = createCollisionWorld();
buildings.addPrism([[-8, -8], [8, -8], [8, 8], [3, 8], [3, -6], [-3, -6], [-3, 8], [-8, 8]], 0, 9);
assert.equal(buildings.intersects(bus), false);
assert.equal(buildings.intersects({ ...bus, heading: Math.PI / 2 }), true);
assert.equal(buildings.intersects({ ...bus, y: 11 }), false);
assert.equal(buildings.intersects({ ...bus, x: -5.5 }), true);

// Check the individual tree/pole transforms, including a non-uniformly scaled parent.
const scene = createCollisionWorld();
const poles = new InstancedMesh(new BoxGeometry(0.12, 4, 0.12), undefined, 2);
poles.setMatrixAt(0, new Matrix4().makeTranslation(0, 2, 0));
poles.setMatrixAt(1, new Matrix4().makeTranslation(16, 2, 0));
const row = new Group();
row.position.set(64, 0, 96);
row.scale.set(1.5, 1, 2);
row.rotation.y = Math.PI / 2;
row.add(poles);
scene.addStaticObject(row);
assert.equal(scene.intersects({ ...bus, x: 64, z: 96 }), true);
assert.equal(scene.intersects({ ...bus, x: 64, z: 84 }), false);
assert.equal(scene.intersects({ ...bus, x: 64, z: 72 }), true);
assert.equal(scene.intersects({ ...bus, x: 70, z: 96 }), false);

// A legal passage under the deck remains open; the pier and low overhead deck are solid.
const bridge = createCollisionWorld();
const deck = new Mesh(new BoxGeometry(30, 1, 20));
deck.position.y = 5;
const pier = new Mesh(new BoxGeometry(0.4, 5, 0.4));
pier.position.set(6, 2.5, 0);
const pavement = new Mesh(new BoxGeometry(30, 0.1, 20));
pavement.userData.driveSurface = true;
const crossing = new Group();
crossing.add(deck, pier, pavement);
bridge.addStaticObject(crossing);
assert.equal(bridge.intersects(bus), false);
assert.equal(bridge.intersects({ ...bus, x: 4.8 }), true);
assert.equal(bridge.intersects({ ...bus, y: 3.1 }), true);

// A removed or relocated pedestrian must immediately stop obstructing the old position.
const walker = new Group();
const remove = bridge.addMovingBox(walker, { halfWidth: 0.3, halfLength: 0.2, height: 1.65 });
assert.equal(bridge.intersects(bus), true);
walker.position.z = 40;
assert.equal(bridge.intersects(bus), false);
assert.equal(bridge.intersects({ ...bus, z: 40 }), true);
remove();
assert.equal(bridge.intersects({ ...bus, z: 40 }), false);

// Regressions on the actual route: bridge merge barriers used to block both
// approaches, and the terminal U-turn swept into a parked bus and a fence.
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const { paths } = loadPipelineContext("kyoto-18");
const network = read(paths.drivingNetwork);
const runtime = createRouteRuntime(read(paths.generatedRoute), network);
const { path, surfacePath, railStructures } = runtime.route;
configureTerrainGrid(read(paths.terrainGrid));
configureWorldHeightSamplers(path, runtime.terrainElevationAt, runtime.elevationAt, runtime.roadAttachmentHalfWidthAt, surfacePath);
const routeCollisions = createCollisionWorld();
buildRailways(new Scene(), surfacePath, railStructures, [], {
  drivePath: path, world: runtime, collisions: routeCollisions,
});
const fullRailwayDefs = read("src/data/definitions/railways.json");
const fullCollisions = createCollisionWorld();
buildRailways(new Scene(), surfacePath, railStructures, runtime.route.osmExpressways, {
  drivePath: path, world: runtime, collisions: fullCollisions, defs: fullRailwayDefs,
});
const terminal = new Scene();
const { TERMINUS_LOTS } = read("src/data/definitions/landmarks.json");
buildLandmarks(terminal, surfacePath, { defs: { TERMINUS_LOTS } });
for (const lot of terminal.children) {
  snapHierarchyToTerrain(lot);
  // The GLB loader is browser-only. Include the mirrors of the parked bus.
  const parked = lot.getObjectByName("parked-bus");
  const center = parked.getWorldPosition(new Vector3());
  assert.ok(Math.hypot(center.x + 1576.6, center.z - 3023.1) < 0.5, "Park in the eastern marked bay at Koga");
  assert.ok(parked.getWorldDirection(new Vector3()).z < -0.99, "Face the road north of the waiting area");
  const body = new Mesh(new BoxGeometry(2.85, CFG.bus.height, 10.65));
  body.position.y = CFG.bus.height / 2;
  parked.add(body);
  routeCollisions.addStaticObject(lot);
  fullCollisions.addStaticObject(lot);
}
const railSpec = read("src/data/definitions/nature.json").BRIDGE_RAIL;
const rails = new Group();
for (const bridge of network.bridges) {
  for (const points of Object.values(bridge.railEdges)) {
    addCompiledRail(rails, points, railSpec, routeCollisions);
  }
}
assert.ok(rails.children.length > 0, "Missing compiled bridge rails");
// The Kyo-gawa sidewalk used to run through the outer lane. Test the
// usable deck, not just clearance to the solid rail at its far edge.
const sidewalk = network.overlays.roads.bridgeSidewalks.find(walk => walk.wayId === 621846876);
assert.ok(sidewalk?.rows.length > 1);
const kerb = createCollisionWorld();
for (let i = 1; i < sidewalk.rows.length; i++) {
  const [a, b] = sidewalk.rows[i - 1], [c, d] = sidewalk.rows[i];
  kerb.addPrism([a, b, d, c].map(([x, , z]) => [x, z]), a[1] - 0.5, a[1] + 0.5);
}
const bridgeLanes = network.trafficGraph.edges.filter(edge => edge.wayId === 27829717);
assert.ok(bridgeLanes.length > 0);
for (const edge of bridgeLanes) {
  for (let i = 1; i < edge.points.length; i++) {
    const [x, y, z] = edge.points[i - 1], [u, , v] = edge.points[i];
    const steps = Math.ceil(Math.hypot(u - x, v - z) / 0.25);
    for (let j = 0; j <= steps; j++) {
      const body = { x: x + (u - x) * j / steps, z: z + (v - z) * j / steps,
        y: y + CFG.bus.height / 2, heading: Math.atan2(u - x, v - z),
        halfWidth: CFG.bus.width / 2, halfLength: CFG.bus.length / 2, height: CFG.bus.height };
      assert.ok(!kerb.intersects(body) && !routeCollisions.intersects(body), `Blocked bridge lane ${edge.id}`);
    }
  }
}
const centerOffset = CFG.bus.length / 2 - CFG.bus.rearOverhang;
for (let s = 0; s < runtime.route.stops.at(-1).s; s += 0.25) {
  const [x, z] = path.getPoint(s), [fx, fz] = path.getTangent(s);
  const busPose = {
    x: x + fx * centerOffset, z: z + fz * centerOffset, y: runtime.surfaceElevationAt(s) + CFG.bus.height / 2,
    heading: Math.atan2(fx, fz), halfWidth: CFG.bus.width / 2, halfLength: CFG.bus.length / 2, height: CFG.bus.height,
  };
  assert.equal(kerb.intersects(busPose), false, `Bus enters sidewalk at ${s} m`);
  assert.equal(routeCollisions.intersects(busPose), false, `Blocked nominal route at ${s} m`);
  assert.equal(fullCollisions.intersects(busPose), false, `Blocked nominal route (full railways/expressways) at ${s} m`);
}

// The demo rounds the entry corner differently from the ideal path tangent.
// Run its real steering controller and axle physics all the way to the last stop.
globalThis.window = { addEventListener() {} };
const { autoDriveInput } = await import("../src/debug.js");
delete globalThis.window;
const lastStop = runtime.route.stops.at(-1);
const target = lastStop.s - CFG.bus.wheelbase - 1.3;
let s = lastStop.s - 100;
const [startX, startZ] = path.getPoint(s), [startFx, startFz] = path.getTangent(s);
const driver = new BusPhysics(startX, startZ, Math.atan2(startFx, startFz));
for (let i = 0; i < 6000 && (s < target - 1 || driver.v > 0.01); i++) {
  const lookahead = autoSteerTargetS(driver, path, s);
  const t = Math.max(0, Math.min(1, lookahead <= target ? (lookahead - target + 60) / 60 : 1 - (lookahead - target) / 30));
  const lateral = lastStop.dockLateral * t * t * (3 - 2 * t);
  driver.step(1 / 60, autoDriveInput(driver, path, s, target, lateral, Infinity, runtime.speedLimitAt, lookahead));
  s = path.closestS([driver.x, driver.z], s).s;
  const [fx, fz] = driver.forward;
  const busPose = {
    x: driver.x + fx * centerOffset, z: driver.z + fz * centerOffset, y: runtime.surfaceElevationAt(s) + CFG.bus.height / 2,
    heading: driver.heading, halfWidth: CFG.bus.width / 2, halfLength: CFG.bus.length / 2, height: CFG.bus.height,
  };
  assert.equal(routeCollisions.intersects(busPose), false, `Blocked terminal approach at ${s} m`);
  assert.equal(fullCollisions.intersects(busPose), false, `Blocked terminal approach (full railways/expressways) at ${s} m`);
}
assert.ok(Math.abs(target - s) < 1 && driver.v <= 0.01, "Demo did not dock at the terminal");

console.log("Scenery collision checks passed.");
