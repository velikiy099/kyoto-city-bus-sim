import assert from "node:assert/strict";
import { Scene } from "three";
import { RoutePath } from "../src/route/path.js";
import { createRouteRuntime } from "../src/route/routeData.js";
import { junctionMarkingGaps } from "../src/route/roadMarkings.js";
import { PlateauWorldRenderer } from "../src/world/declarative/PlateauWorldRenderer.js";
import { bindApproachControls, setApproachControls } from "./lib/junction-controls.mjs";
import { routeMarkingVisits, setMarkedPriorityRoads } from "./lib/marked-priority-roads.mjs";

function fixture({ signal = false, fourArms = false, sideStop = false, oneWay = false,
  throughTags = {}, crossing = false } = {}) {
  const center = { id: "center", point: [0, 0], incoming: [], outgoing: [], signal };
  const graph = { nodes: [center], edges: [] };
  const source = { roads: [], junctionControls: [], crossings: [] };
  const streets = [];
  const through = { name: "Through", highway: "secondary", lanes: "2", ...throughTags };
  function arm(id, wayId, segmentIndex, tx, tz, tags, inbound) {
    graph.nodes.push({ id, point: [tx * 50, tz * 50], incoming: [], outgoing: [] });
    streets.push({ fromKey: id, toKey: center.id, segmentPoints: [[tx * 50, tz * 50], [0, 0]] });
    source.roads.push({ id: wayId, tags, nodeIds: [100 + wayId, 50 + wayId, 1] });
    const isOneWay = oneWay && tags === through;
    const directions = isOneWay ? [inbound] : [true, false];
    for (const incoming of directions) {
      const direction = incoming ? 1 : -1;
      for (let lane = 0; lane < (isOneWay ? 2 : 1); lane++) {
        const lateral = isOneWay ? (lane - 0.5) * 3 : 1.5;
        const axis = [0, 50].map(s => [s * tx + direction * lateral * tz, 0, s * tz - direction * lateral * tx]);
        const edge = { id: `${id}-${incoming ? "in" : "out"}-${lane}`, wayId, segmentIndex, lane, direction,
          oneway: isOneWay, roadWidth: tags === through ? 6 : 4, length: 50,
          sourceFromNode: incoming ? 100 + wayId : 1, sourceToNode: incoming ? 1 : 100 + wayId,
          from: incoming ? id : "center", to: incoming ? "center" : id, name: tags.name, highway: tags.highway,
          points: incoming ? axis.reverse() : axis };
        graph.edges.push(edge);
        center[incoming ? "incoming" : "outgoing"].push(edge.id);
      }
    }
  }
  arm("north", 10, 0, 0, -1, through, true);
  arm("south", 11, 0, 0, 1, through, false);
  arm("east", 20, 0, 1, 0, { highway: "residential" }, true);
  if (fourArms) arm("west", 21, 0, -1, 0, { highway: "residential" }, true);
  if (sideStop) {
    for (const id of fourArms ? [20, 21] : [20]) {
      source.junctionControls.push({ id: 50 + id, point: [id === 20 ? 5 : -5, 0],
        tags: { highway: "stop", direction: "forward" } });
    }
  }
  if (crossing) source.crossings.push({ points: [[-12, 0], [12, 0]], tags: { crossing: "marked" } });
  setApproachControls(graph, source);
  const junctions = setMarkedPriorityRoads(graph, source);
  return { graph, junctions, streets };
}

const t = fixture();
assert.deepEqual(t.junctions[0].markings.map(m => m.kind), ["center"]);
assert.deepEqual(t.graph.edges.filter(e => e.priorityRoad).map(e => e.id), ["north-in-0", "south-in-0"]);
assert.deepEqual(fixture({ oneWay: true }).junctions[0].markings.map(m => m.kind), ["lane"]);
for (const overrides of [{ signal: true }, { fourArms: true }, { throughTags: { lane_markings: "no" } },
  { throughTags: { divider: "no" } }, { crossing: true }]) {
  const { graph, junctions } = fixture(overrides);
  assert.equal(junctions[0].markings.length, 0);
  assert.ok(graph.edges.every(e => !e.priorityRoad));
}
const controlled = fixture({ fourArms: true, sideStop: true });
const navigation = { edges: controlled.graph.edges.map(edge => ({ ...edge, priorityRoad: undefined,
  junctionControl: undefined, junctionStopDistance: undefined, junctionSignPoint: undefined })) };
bindApproachControls(controlled.graph, navigation);
assert.equal(navigation.edges.find(e => e.id === "east-in-0").junctionControl, "stop");
assert.equal(navigation.edges.find(e => e.id === "east-out-0").junctionControl, undefined);
assert.ok(navigation.edges.find(e => e.id === "north-in-0").priorityRoad);
const designated = fixture({ signal: true, throughTags: { priority_road: "designated" } });
assert.ok(designated.graph.edges.find(e => e.id === "north-in-0").priorityRoad);
assert.equal(designated.junctions[0].markings.length, 0, "A sign works independently of a painted centreline");

// The same physical stripe is visible when the service follows the main road
// or crosses it. Neither route's own centreline can paint over the junction.
async function render(start, tangent, parallel = false) {
  const nodes = Array.from({ length: 41 }, (_, i) => ({ s: 2 * i, x: start[0] + tangent[0] * i * 2,
    z: start[1] + tangent[1] * i * 2, y: 0, heading: Math.atan2(...tangent) }));
  const points = nodes.map(n => [n.x, n.z]);
  const lanes = [-1, 1].map(direction => ({ role: "main", direction, lane: 0,
    points: points.map(([x, z]) => [x + tangent[1] * direction * 1.5, z - tangent[0] * direction * 1.5]) }));
  const physical = parallel ? t : controlled;
  const streets = [...physical.streets, { fromKey: "frontage-north", toKey: "frontage-south",
    segmentPoints: [[-3, -50], [-3, 50]] }];
  const axis = new RoutePath(points);
  const network = { nodes, path: points, surfacePath: points, trafficPaths: lanes,
    sections: [{ from: 0, to: 80, lanesF: 1, lanesB: 1, center: "line" }],
    junctionMarkingVisits: routeMarkingVisits(physical.junctions, streets, axis, axis),
    overlays: { roads: { junctionMarkings: physical.junctions } } };
  assert.equal(junctionMarkingGaps(network, () => 0).some(gap => gap.from < 40 && gap.to > 40), !parallel);
  assert.equal(junctionMarkingGaps(network, () => 5).length, 0);
  const { route } = createRouteRuntime({}, network);
  const scene = new Scene(), renderer = new PlateauWorldRenderer(scene, {
    routeData: route, routePath: route.path, routeHeightAtS: () => 0, terrainHeightAtWorld: () => 0,
  });
  await renderer.load({ layers: [{ id: "transportation", url: "data:application/json,%7B%22features%22%3A%5B%5D%7D" }] });
  const routeCenter = scene.getObjectByName("plateau-lane-markings:center").geometry.attributes.position;
  let paintedInside = false;
  for (let i = 0; i < routeCenter.count; i++) {
    const along = routeCenter.getX(i) * tangent[0] + routeCenter.getZ(i) * tangent[1];
    if (Math.abs(along) < physical.junctions[0].radius) paintedInside = true;
  }
  assert.equal(paintedInside, parallel, "Keep the parallel carriageway's paint and mask only the connected crossing");
  return [...scene.getObjectByName("world-junction-centerlines").geometry.attributes.position.array];
}
assert.deepEqual(await render([0, -40], [0, 1]), await render([-40, 0], [1, 0]));
await render([-3, -40], [0, 1], true);
console.log("Physical intersection markings, independent road directions, signs and service paths passed.");
