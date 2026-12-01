import assert from "node:assert/strict";
import { setMarkedPriorityRoads } from "./lib/marked-priority-roads.mjs";

function fixture({ sections, gap, laneActive = true, height = 0, offset = 0, control } = {}) {
  const nodes = Array.from({ length: 51 }, (_, i) => ({ s: i * 2 }));
  const lane = (direction, index, x) => ({ role: "main", direction, lane: index,
    points: nodes.map(n => [x, n.s]), active: nodes.map(n => index === 0 || laneActive || n.s > 60) });
  const road = (id, a, b) => ({ id, points: [a, b], roadWidth: 6 });
  const enter = road("enter", [-1 + offset, height, 15], [-1 + offset, height, 46]);
  if (control) enter.junctionControl = control;
  const exit = road("exit", [-1 + offset, height, 54], [-1 + offset, height, 80]);
  const reverse = road("reverse", [1, 0, 80], [1, 0, 54]);
  const reverseExit = road("reverseExit", [1, 0, 46], [1, 0, 15]);
  const side = road("side", [-20, 0, 50], [-4, 0, 50]);
  const graph = { nodes: [{ point: [0, 50], incoming: ["enter", "side", "reverse"], outgoing: ["exit", "reverseExit"] }],
    edges: [enter, exit, side, reverse, reverseExit] };
  const network = { nodes, path: nodes.map(n => [0, n.s]), trafficGraph: graph,
    trafficPaths: [lane(1, 0, -1), lane(1, 1, -4), lane(-1, 0, 1)],
    sections: sections ?? [{ from: 0, to: 100, lanesF: 1, lanesB: 1, center: "line" }],
    intersections: gap ? [{ s: gap, width: 4 }] : [] };
  const project = (x, z) => ({ s: z, idx: Math.min(49, Math.floor(z / 2)), t: (z % 2) / 2, tx: 0, tz: 1, y: 0 });
  setMarkedPriorityRoads(network, new Set(["enter", "exit", "reverse", "reverseExit"]), project);
  return { enter, reverse, side };
}

const center = fixture();
assert.equal(center.enter.priorityRoad, true);
assert.equal(center.reverse.priorityRoad, true);
assert.equal(center.side.priorityRoad, undefined);
assert.equal(fixture({ gap: 59 }).enter.priorityRoad, undefined, "A gap touching the exit interrupts the marking");
assert.equal(fixture({ height: 4 }).enter.priorityRoad, undefined);
assert.equal(fixture({ offset: 8 }).enter.priorityRoad, undefined);
assert.equal(fixture({ control: "stop" }).enter.priorityRoad, undefined);

const noCenter = { from: 0, to: 100, lanesF: 2, lanesB: 0, center: "none" };
assert.equal(fixture({ sections: [noCenter] }).enter.priorityRoad, true, "Painted lane boundary through a one-way junction");
assert.equal(fixture({ sections: [noCenter] }).reverse.priorityRoad, undefined);
assert.equal(fixture({ sections: [noCenter], laneActive: false }).enter.priorityRoad, undefined);
assert.equal(fixture({ sections: [{ ...noCenter, lanesF: 1 }] }).enter.priorityRoad, undefined, "Edge lines alone do not count");
console.log("Priority from continuous junction markings passed.");
