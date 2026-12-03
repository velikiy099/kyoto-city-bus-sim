import assert from "node:assert/strict";
import { createRouteRuntime } from "../src/route/routeData.js";

// Two services use the same physical corridor. Freezing the painted road also
// catches route startup attempting to rewrite the World's stop lines.
const nodes = Array.from({ length: 16 }, (_, i) => ({ s: 2 * i }));
const lane = lateral => ({
  role: "main", direction: 1,
  active: nodes.map(() => true), laterals: nodes.map(() => lateral),
});
const shared = Object.freeze({
  path: nodes.map(({ s }) => [0, s]), nodes,
  trafficPaths: [lane(3), lane(-1)],
  stops: [{ name: "A", s: 4 }, { name: "B", s: 18 }],
  overlays: { roads: Object.freeze({ stopLines: Object.freeze([{ id: "paint" }]) }) },
  // Earlier world files can still contain a removed guide or one with a stale offset.
  autoLaneGuides: [{ label: "A", fromS: 999 }, { label: "removed" }],
});
const guide = (stop, laneIndex) => ({
  label: stop, fromStop: stop, laneIndex, fromOffsetM: 0,
  holdFromOffsetM: 2, holdToOffsetM: 4, toOffsetM: 6,
});
const serviceA = { autoLaneGuides: [guide("A", 1)] };
const serviceB = { autoLaneGuides: [guide("A", 0), guide("B", 0)], excludedStops: ["A"] };
const routeA = createRouteRuntime({}, shared, serviceA).route;
const routeB = createRouteRuntime({}, shared, serviceB).route;
assert.deepEqual(routeA.autoLaneGuides, [{
  label: "A", fromS: 4, holdFromS: 6, holdToS: 8, toS: 10, samples: [[4, 3], [6, 3], [8, 3], [10, 3]],
}]);
assert.deepEqual(routeB.autoLaneGuides, [{
  label: "B", fromS: 18, holdFromS: 20, holdToS: 22, toS: 24, samples: [[18, -1], [20, -1], [22, -1], [24, -1]],
}]);
assert.deepEqual(createRouteRuntime({}, shared).route.autoLaneGuides, []);
assert.deepEqual(createRouteRuntime({}, { ...shared, trafficPaths: [] }, serviceA).route.autoLaneGuides, []);
console.log("Two services resolved their own lane guides from the same road geometry.");
