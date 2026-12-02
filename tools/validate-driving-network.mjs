#!/usr/bin/env node
import fs from "node:fs";
import { setApproachControls } from "./lib/junction-controls.mjs";
import { TRAFFIC_GRAPH_VERSION } from "./lib/road-data-versions.mjs";
import { compileBusRoutes } from "../src/world/traffic/busRoutes.js";
import { createGraphRuntime, RouteCursor } from "../src/world/traffic/graph.js";
import { loadPipelineContext, resolveRoot, routeIdFromArgv } from "./lib/pipeline-context.mjs";

const ctx = loadPipelineContext(routeIdFromArgv());
const isKyoto18 = ctx.routeId === "kyoto-18";
const read = (file) => JSON.parse(fs.readFileSync(resolveRoot(file), "utf8"));
const assert = (value, message) => { if (!value) throw new Error(message); };
const network = read(ctx.paths.drivingNetwork);
const transport = read(ctx.paths.plateauTransportation);
const overpassSideRoadWayIds = new Set(
  (ctx.patches.structures.OVERPASSES ?? []).flatMap((ov) => ov.sideRoadWayIds ?? []).map(Number),
);

const roadPolygons = (transport.features ?? [])
  .filter((feature) => ["road", "lane", "intersection"].includes(feature.kind))
  .map((feature) => feature.polygon.map(([x, , z]) => [x, z]));
const generatedPatchPolygons = (network.surfacePatches ?? [])
  .filter((patch) => (patch.rows?.length ?? 0) >= 2)
  .map((patch) => [
    ...patch.rows.map((row) => [row[0][0], row[0][2]]),
    ...patch.rows.slice().reverse().map((row) => [row[1][0], row[1][2]]),
  ]);
const driveSurfacePolygons = [...roadPolygons, ...generatedPatchPolygons];
const contains = (polygon, x, z) => {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, zi] = polygon[i], [xj, zj] = polygon[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
};
const covered = (x, z) => driveSurfacePolygons.some((polygon) => contains(polygon, x, z));
const boundarySegmentDistance = (x, z, a, b) => {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz || 1)));
  return Math.hypot(x - (a[0] + dx * t), z - (a[1] + dz * t));
};
const coveredOrBoundary = (x, z) => covered(x, z) || driveSurfacePolygons.some((polygon) =>
  polygon.some((point, index) => boundarySegmentDistance(x, z, point, polygon[(index + 1) % polygon.length]) < 0.05),
);

assert(network.version >= 2, "Compiled driving-network is missing");
assert(network.nodes.length > 5000, "Driving-network has insufficient route samples");
const mainTrafficPaths = network.trafficPaths?.filter((item) => item.role === "main") ?? [];
assert(mainTrafficPaths.some((item) => item.direction === 1) && mainTrafficPaths.some((item) => item.direction === -1), "Both directions of main traffic paths were not compiled");
assert(mainTrafficPaths.every((item) => item.points.length === network.nodes.length && item.distances?.length === network.nodes.length && item.laterals?.length === network.nodes.length), "Main traffic lane samples are incomplete");
assert(mainTrafficPaths.every((item) => item.active?.length === network.nodes.length), "Main traffic lane activity masks are incomplete");
const canonicalForward = mainTrafficPaths.find((item) => item.id === "main-forward-lane-0");
assert(canonicalForward, "Canonical bus/shared forward lane is missing");
assert(canonicalForward.points.every(([x, z], index) => x === network.nodes[index].x && z === network.nodes[index].z), "Self-driving path and shared NPC lane diverged");
const sectionAt = (s) => network.sections.find((section) => s >= section.from - 1e-6 && s < section.to - 1e-6) ?? network.sections.at(-1);
let activeLaneMisses = 0;
for (const item of mainTrafficPaths) {
  for (let index = 0; index < network.nodes.length; index++) {
    if (!item.active[index]) continue;
    if (!coveredOrBoundary(...item.points[index])) activeLaneMisses++;
    const section = sectionAt(network.nodes[index].s);
    const expected = item.direction > 0 ? section.lanesF : section.lanesB;
    assert(item.lane < expected, `Inactive lane was marked active: ${item.id} @ ${network.nodes[index].s}`);
  }
}
assert(activeLaneMisses === 0, `Active traffic lanes leave the compiled driving surface (${activeLaneMisses} samples)`);
let minimumSameDirectionSeparation = Infinity;
let minimumOpposingSeparation = Infinity;
for (let index = 0; index < network.nodes.length; index++) {
  const active = mainTrafficPaths.filter((item) => item.active[index]);
  for (let a = 0; a < active.length; a++) for (let b = a + 1; b < active.length; b++) {
    const separation = Math.hypot(
      active[a].points[index][0] - active[b].points[index][0],
      active[a].points[index][1] - active[b].points[index][1],
    );
    if (active[a].direction === active[b].direction) minimumSameDirectionSeparation = Math.min(minimumSameDirectionSeparation, separation);
    else minimumOpposingSeparation = Math.min(minimumOpposingSeparation, separation);
  }
}
assert(minimumSameDirectionSeparation > 1.75, `Same-direction lane centres overlap (${minimumSameDirectionSeparation.toFixed(3)}m)`);
assert(minimumOpposingSeparation > 1.85, `Opposing lane centres overlap (${minimumOpposingSeparation.toFixed(3)}m)`);
assert(mainTrafficPaths.some((item) => item.laterals?.some((lateral) => Math.abs(lateral) > 2)), "Main traffic lanes still coincide with the bus path");
assert(network.trafficPaths?.some((item) => item.role === "merge"), "Connecting-road traffic paths were not compiled");
assert(network.trafficGraph?.edges?.length > 500, "Unified OSM traffic graph was not compiled");
assert(network.trafficGraph?.connectors?.length > 100, "Traffic graph junction connectors are missing");
assert(network.trafficGraph.version >= TRAFFIC_GRAPH_VERSION, "Traffic graph predates world-owned junction controls");
assert(network.trafficGraph.edges.some(edge => edge.roadWidth > 0), "No carriageway widths compiled");
assert(network.trafficGraph.edges.every(edge => !(edge.roadWidth >= 40)), "Bogus >=40m saturated roadWidth remains in traffic graph");
for (const [edgeId, minW, maxW] of [
  ["way-117202493-0-r-lane-0", 4, 10],
  ["way-27829716-1-r-lane-0", 12, 25],
  ["way-126856950-0-r-lane-0", 4, 10],
  ["way-770934613-10-f-lane-0", 6, 12],
]) {
  const edge = network.trafficGraph.edges.find(item => item.id === edgeId);
  assert(edge && edge.roadWidth > minW && edge.roadWidth < maxW,
    `${edgeId} roadWidth=${edge?.roadWidth} outside (${minW}, ${maxW})`);
}
{
  const ab = { wayId: 1, direction: 1, from: "a", to: "b", sourceFromNode: 1, sourceToNode: 3,
    length: 100, points: [[0, 0, 0], [0, 0, 100]] };
  const ba = { ...ab, direction: -1, from: "b", to: "a", sourceFromNode: 3, sourceToNode: 1, points: [...ab.points].reverse() };
  const graph = { edges: [ab, ba], nodes: [{ id: "a", point: [0, 0] }, { id: "b", point: [0, 100] }] };
  setApproachControls(graph, {
    roads: [{ id: 1, nodeIds: [1, 2, 3], tags: { "priority_road:backward": "designated" } }],
    junctionControls: [{ id: 2, point: [0, 90], tags: { highway: "stop", direction: "forward" } }],
  });
  assert(ab.junctionControl === "stop" && ab.junctionStopDistance === 90, "Stop at the signed lane and arc distance");
  assert(!ab.priorityRoad && ba.priorityRoad && !ba.junctionControl, "Apply each sign only in its mapped direction");
}
assert(network.trafficGraph.branchMeters === 250, "Traffic graph branch extent is not 250m");
const graphEdgeById = new Map(network.trafficGraph.edges.map((edge) => [edge.id, edge]));
const normalizeAngle = (angle) => {
  let result = angle;
  while (result > Math.PI) result -= Math.PI * 2;
  while (result < -Math.PI) result += Math.PI * 2;
  return result;
};
const edgeHeading = (edge, atStart) => {
  const a = atStart ? edge.points[0] : edge.points.at(-2);
  const b = atStart ? edge.points[1] : edge.points.at(-1);
  return Math.atan2(b[0] - a[0], b[2] - a[2]);
};
const edgeMaxHeadingJump = (edge) => {
  const headings = [];
  for (let index = 1; index < edge.points.length; index++) {
    const a = edge.points[index - 1], b = edge.points[index];
    const dx = b[0] - a[0], dz = b[2] - a[2];
    if (Math.hypot(dx, dz) > 1e-6) headings.push(Math.atan2(dx, dz));
  }
  let maximum = 0;
  for (let index = 1; index < headings.length; index++) {
    maximum = Math.max(maximum, Math.abs(normalizeAngle(headings[index] - headings[index - 1])));
  }
  return maximum;
};
const unsafePhysicsEdges = network.trafficGraph.edges.filter((edge) => !edge.physicsSafe);
assert(network.trafficGraph.edges.every((edge) => typeof edge.physicsSafe === "boolean"), "Graph edges are missing physics-safety classification");
assert(network.trafficGraph.edges.every((edge) => edge.physicsSafe === (edgeMaxHeadingJump(edge) < Math.PI / 4)), "Graph edge physics-safety flags disagree with their geometry");
assert(unsafePhysicsEdges.length > 0, "Sharp graph edges were not marked for path-constrained traffic");
const twoWayEdges = network.trafficGraph.edges.filter((edge) => !edge.oneway);
const graphEdgeByLaneKey = new Map(network.trafficGraph.edges.map((edge) => [
  `${edge.wayId}:${edge.segmentIndex}:${edge.direction}:${edge.lane}`,
  edge,
]));
const signedPairSeparation = (forward, reverse) => {
  let minimum = Infinity;
  assert(forward.points.length === reverse.points.length, `Opposing lane samples differ: ${forward.id}`);
  for (let index = 0; index < forward.points.length; index++) {
    const a = forward.points[Math.max(0, index - 1)];
    const b = forward.points[Math.min(forward.points.length - 1, index + 1)];
    const dx = b[0] - a[0], dz = b[2] - a[2];
    const length = Math.hypot(dx, dz) || 1;
    const opposing = reverse.points[reverse.points.length - 1 - index];
    const signed = (forward.points[index][0] - opposing[0]) * (dz / length)
      + (forward.points[index][2] - opposing[2]) * (-dx / length);
    minimum = Math.min(minimum, signed);
  }
  return minimum;
};
const opposingLanePairs = twoWayEdges
  .filter((edge) => edge.direction === 1 && edge.lane === 0)
  .map((forward) => ({
    forward,
    reverse: graphEdgeByLaneKey.get(`${forward.wayId}:${forward.segmentIndex}:-1:0`),
  }))
  .filter((pair) => pair.reverse);
const wrongSidePairs = opposingLanePairs.filter(({ forward, reverse }) => signedPairSeparation(forward, reverse) < 0.5);
assert(wrongSidePairs.length === 0, `Opposing graph lanes are not separated to the left by at least 0.5m (${wrongSidePairs.length}: ${wrongSidePairs.slice(0, 3).map(({ forward }) => forward.id).join(", ")})`);
if (isKyoto18) {
  // The two straight lanes through Shijo-Omiya used to hook sideways by
  // 17–19 degrees where a short source segment was snapped to the pavement.
  for (const id of ["way-296206306-2-f-lane-0", "way-296206306-2-f-lane-1"]) {
    const edge = graphEdgeById.get(id);
    assert(edge && edgeMaxHeadingJump(edge) < Math.PI / 90, `Shijo-Omiya lane bends on a straight approach: ${id}`);
  }
  const omiyaLanePairs = opposingLanePairs.filter(({ forward }) => String(forward.name).includes("大宮"));
  assert(omiyaLanePairs.length > 0, "Omiya-dori graph lane pairs are missing");
  assert(omiyaLanePairs.every(({ forward, reverse }) => signedPairSeparation(forward, reverse) >= 0.5), "Omiya-dori graph traffic is not left-hand traffic");
  assert(
    network.trafficGraph.edges.every((edge) => !overpassSideRoadWayIds.has(Number(edge.wayId))),
    "NPC traffic graph still includes Omiya overpass side-road edges",
  );
}
assert(
  network.trafficGraph.connectors.every((connector) => typeof connector.turn === "boolean"),
  "Traffic graph connectors are missing explicit turn classification",
);
assert(
  network.trafficGraph.connectors.every((connector) => connector.turnDirection !== "uturn"),
  "U-turn connectors remain in the NPC traffic graph",
);
const tessellateConnector = (points, divisions = 24) => {
  if (!Array.isArray(points) || points.length !== 4) return points ?? [];
  const [a, ctrlA, ctrlB, b] = points;
  const result = [];
  for (let index = 0; index <= divisions; index++) {
    const t = index / divisions;
    const inv = 1 - t;
    const weights = [inv ** 3, 3 * inv ** 2 * t, 3 * inv * t ** 2, t ** 3];
    result.push([0, 1, 2].map((axis) =>
      weights[0] * a[axis] + weights[1] * ctrlA[axis] + weights[2] * ctrlB[axis] + weights[3] * b[axis],
    ));
  }
  return result;
};
const TURN_RESTRICTIONS = ctx.patches.intersections?.TURN_RESTRICTIONS ?? [];
const TURN_LANE_EXCEPTIONS = ctx.patches.intersections?.TURN_LANE_EXCEPTIONS ?? [];
let zeroLengthConnectors = 0;
for (const connector of network.trafficGraph.connectors) {
  const incoming = graphEdgeById.get(connector.from);
  const outgoing = graphEdgeById.get(connector.to);
  assert(incoming && outgoing, `Connector references a missing edge: ${connector.id}`);
  assert(connector.points?.length >= 4, `Connector has insufficient points: ${connector.id}`);
  const a = connector.points[0], b = connector.points.at(-1);
  const incomingEnd = incoming.points.at(-1), outgoingStart = outgoing.points[0];
  assert(Math.hypot(a[0] - incomingEnd[0], a[2] - incomingEnd[2]) < 1e-6, `Connector start is detached: ${connector.id}`);
  assert(Math.hypot(b[0] - outgoingStart[0], b[2] - outgoingStart[2]) < 1e-6, `Connector end is detached: ${connector.id}`);

  const inHeading = edgeHeading(incoming, false);
  const outHeading = edgeHeading(outgoing, true);
  const delta = normalizeAngle(outHeading - inHeading);
  assert(Math.abs(delta) < Math.PI * 0.8, `U-turn geometry remains: ${connector.id}`);
  const expectedDirection = delta > Math.PI / 5
    ? "left"
    : delta < -Math.PI / 5
      ? "right"
      : "straight";
  assert(connector.turnDirection === expectedDirection, `Turn direction disagrees with geometry: ${connector.id}`);
  assert(connector.right === (expectedDirection === "right"), `Right-turn flag disagrees with geometry: ${connector.id}`);
  assert(connector.turn === (expectedDirection !== "straight"), `Turn flag disagrees with geometry: ${connector.id}`);

  const viaNodeId = String(connector.node).startsWith("osm:") ? Number(String(connector.node).slice(4)) : null;
  for (const r of TURN_RESTRICTIONS) {
    if (Number(r.fromWayId) !== Number(incoming.wayId)) continue;
    if (r.viaNodeId != null && Number(r.viaNodeId) !== viaNodeId) continue;
    const toMatches = r.toWayId == null || Number(r.toWayId) === Number(outgoing.wayId);
    if (r.restriction === "no_right_turn" && expectedDirection === "right" && toMatches) {
      throw new Error(`Connector violates no_right_turn restriction (${r.id}): ${connector.id}`);
    }
    if (r.restriction === "no_left_turn" && expectedDirection === "left" && toMatches) {
      throw new Error(`Connector violates no_left_turn restriction (${r.id}): ${connector.id}`);
    }
    if (r.restriction === "no_straight_on" && expectedDirection === "straight" && toMatches) {
      throw new Error(`Connector violates no_straight_on restriction (${r.id}): ${connector.id}`);
    }
    if (r.restriction === "only_left_turn" && (expectedDirection !== "left" || Number(outgoing.wayId) !== Number(r.toWayId))) {
      throw new Error(`Connector violates only_left_turn restriction (${r.id}): ${connector.id}`);
    }
  }

  const fromLeft = (incoming.laneCount - 1) - incoming.lane;
  const matchedEx = TURN_LANE_EXCEPTIONS.find((ex) =>
    Number(ex.fromWayId) === Number(incoming.wayId)
    && (ex.viaNodeId == null || Number(ex.viaNodeId) === viaNodeId)
    && (ex.toWayId == null || Number(ex.toWayId) === Number(outgoing.wayId))
    && ex.turnDirection === expectedDirection,
  ) ?? null;
  let expectedLane;
  if (connector.curbAligned === true) {
    assert(expectedDirection === "straight", `Curb-aligned transition must be straight: ${connector.id}`);
    const continuingOut = Math.max(0, (outgoing.laneCount - 1) - fromLeft);
    if (connector.laneChange === true) {
      const validInnerSplit = outgoing.laneCount > incoming.laneCount && incoming.lane === 0 && outgoing.lane < continuingOut;
      const validInnerMerge = outgoing.laneCount < incoming.laneCount && fromLeft >= outgoing.laneCount && outgoing.lane === 0;
      assert(!connector.zeroLength && (validInnerSplit || validInnerMerge), `Invalid curb-aligned lane-change connector: ${connector.id}`);
      expectedLane = outgoing.lane;
    } else {
      expectedLane = continuingOut;
    }
  } else if (connector.laneChange === true) {
    const validWidening =
      expectedDirection === "straight"
      && outgoing.laneCount > incoming.laneCount
      && incoming.lane === incoming.laneCount - 1
      && outgoing.lane > incoming.lane;
    const validAdjacent =
      expectedDirection === "straight"
      && incoming.laneCount >= 2
      && outgoing.laneCount >= 2
      && Math.abs(outgoing.lane - incoming.lane) === 1
      && !connector.zeroLength;
    const validSingleRightToLeftmost =
      expectedDirection === "right"
      && incoming.laneCount === 1
      && outgoing.laneCount >= 2
      && outgoing.lane === outgoing.laneCount - 1;
    assert(
      validWidening || validAdjacent || validSingleRightToLeftmost,
      `Invalid lane-change connector: ${connector.id}`,
    );
    expectedLane = outgoing.lane;
  } else if (expectedDirection === "left") {
    const allowed = matchedEx ? (matchedEx.allowedLanesFromLeft ?? [0]).includes(fromLeft) : incoming.lane === incoming.laneCount - 1;
    assert(allowed, `Left turn from non-leftmost lane violates Road Traffic Act: ${connector.id} (lane=${incoming.lane}/${incoming.laneCount})`);
    expectedLane = matchedEx ? Math.max(0, (outgoing.laneCount - 1) - fromLeft) : outgoing.laneCount - 1;
  } else if (expectedDirection === "right") {
    const allowed = matchedEx ? (matchedEx.allowedLanesFromRight ?? [0]).includes(incoming.lane) : incoming.lane === 0;
    assert(allowed, `Right turn from non-rightmost lane violates Road Traffic Act: ${connector.id} (lane=${incoming.lane}/${incoming.laneCount})`);
    expectedLane = matchedEx ? Math.min(incoming.lane, outgoing.laneCount - 1) : 0;
  } else {
    if (matchedEx?.allowedLanesFromRight) {
      assert(matchedEx.allowedLanesFromRight.includes(incoming.lane), `Straight movement violates lane restriction: ${connector.id}`);
    } else if (matchedEx?.allowedLanesFromLeft) {
      assert(matchedEx.allowedLanesFromLeft.includes(fromLeft), `Straight movement violates lane restriction: ${connector.id}`);
    }
    expectedLane = Math.min(incoming.lane, outgoing.laneCount - 1);
  }
  assert(outgoing.lane === expectedLane, `Connector changes to an incompatible lane: ${connector.id}`);

  const chord = Math.hypot(b[0] - a[0], b[2] - a[2]);
  if (connector.zeroLength) {
    zeroLengthConnectors++;
    assert(!connector.turn && chord < 1e-3, `Only coincident straight connectors may be zero-length: ${connector.id}`);
    continue;
  }
  assert(!(connector.turn && chord < 0.5), `Turn connector has insufficient chord: ${connector.id}`);
  const samples = tessellateConnector(connector.points);
  const segments = [];
  for (let index = 1; index < samples.length; index++) {
    const dx = samples[index][0] - samples[index - 1][0];
    const dz = samples[index][2] - samples[index - 1][2];
    const length = Math.hypot(dx, dz);
    if (length > 1e-6) segments.push([dx / length, dz / length]);
  }
  assert(segments.length > 0, `Non-zero connector has no path length: ${connector.id}`);
  const inVector = [Math.sin(inHeading), Math.cos(inHeading)];
  const outVector = [Math.sin(outHeading), Math.cos(outHeading)];
  assert(segments[0][0] * inVector[0] + segments[0][1] * inVector[1] > 0, `Connector starts against incoming traffic: ${connector.id}`);
  assert(segments.at(-1)[0] * outVector[0] + segments.at(-1)[1] * outVector[1] > 0, `Connector ends against outgoing traffic: ${connector.id}`);
  for (let index = 1; index < segments.length; index++) {
    assert(segments[index - 1][0] * segments[index][0] + segments[index - 1][1] * segments[index][1] > 0, `Connector folds by at least 90 degrees: ${connector.id}`);
  }
}
assert(zeroLengthConnectors > 0, "Coincident straight graph transitions were not encoded as zero-length connectors");

const zeroFixture = {
  version: 3,
  nodes: [
    { id: "a", incoming: [], outgoing: ["in"] },
    { id: "b", incoming: ["in"], outgoing: ["out"] },
    { id: "c", incoming: ["out"], outgoing: [] },
  ],
  edges: [
    { id: "in", from: "a", to: "b", wayId: 1, highway: "residential", points: [[0, 0, 0], [0, 0, 10]] },
    { id: "out", from: "b", to: "c", wayId: 1, highway: "residential", points: [[0, 0, 10], [0, 0, 20]] },
  ],
  connectors: [
    {
      id: "zero", node: "b", from: "in", to: "out", turn: false, right: false,
      turnDirection: "straight", zeroLength: true,
      points: Array.from({ length: 4 }, () => [0, 0, 10]),
    },
    {
      id: "fixture-loop", node: "c", from: "out", to: "in", turn: false, right: false,
      turnDirection: "straight", zeroLength: false,
      points: [[0, 0, 20], [0, 0, 15], [0, 0, 5], [0, 0, 0]],
    },
  ],
};
const zeroRuntime = createGraphRuntime(zeroFixture);
const zeroCursor = new RouteCursor(zeroRuntime, zeroRuntime.paths.get("in"), 10);
assert(zeroRuntime.paths.get("zero").length === 0, "Runtime turns a zero connector into phantom distance");
assert(zeroCursor.ensureHorizon(5), "Zero-connector fixture cannot build its route horizon");
zeroCursor.advance(0);
const zeroPose = zeroCursor.pose();
const zeroAheadPose = zeroCursor.poseAt(0);
assert(zeroCursor.current?.id === "out", "RouteCursor leaves a zero connector current for one frame");
assert([zeroPose?.x, zeroPose?.z, zeroPose?.heading, zeroAheadPose?.heading].every(Number.isFinite), "Zero connector exposes a non-finite pose");

// Simulate RouteCursor paths across the compiled network and verify zero
// 2-step U-turns (>=130 deg within 40m of a prior turn) occur at intersections.
{
  const simRuntime = createGraphRuntime(network.trafficGraph);
  const arterialEdges = [...simRuntime.continuingEdgeIds]
    .map((id) => simRuntime.edgeById.get(id))
    .filter((edge) => edge && ["primary", "secondary", "trunk", "tertiary"].includes(edge.highway));
  let uturnTransitions = 0;
  let checkedTransitions = 0;
  let stuckCount = 0;
  const sampleCount = Math.min(80, arterialEdges.length);
  for (let idx = 0; idx < sampleCount; idx++) {
    const startEdge = arterialEdges[Math.floor((idx * arterialEdges.length) / sampleCount)];
    const startPath = simRuntime.paths.get(startEdge.id);
    if (!startPath) continue;
    const cursor = new RouteCursor(simRuntime, startPath, startPath.length * 0.5);
    const turnHistory = [];
    for (let step = 0; step < 240; step++) {
      cursor.ensureHorizon(80);
      const res = cursor.advance(2.5);
      if (res.ended) { stuckCount++; break; }
      if (res.enteredConnector && simRuntime.isTurnConnector(res.enteredConnector)) {
        const fromH = simRuntime.edgeEndHeading.get(res.enteredConnector.from);
        const toH = simRuntime.edgeStartHeading.get(res.enteredConnector.to);
        const prev = turnHistory.at(-1);
        if (prev && (step - prev.step) * 2.5 < simRuntime.uturnWindowMeters) {
          checkedTransitions++;
          if (simRuntime.isUturnHeadingChange(prev.fromH, toH)) {
            uturnTransitions++;
          }
        }
        turnHistory.push({ step, fromH, toH });
      }
    }
  }
  assert(uturnTransitions === 0, `Detected ${uturnTransitions} multi-step U-turns inside intersections (${checkedTransitions} transitions checked)`);
}
const pointSegmentDistance = (x, z, a, b) => {
  const dx = b[0] - a[0], dz = b[2] - a[2];
  const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[2]) * dz) / (dx * dx + dz * dz || 1)));
  return Math.hypot(x - (a[0] + dx * t), z - (a[2] + dz * t));
};
const polylineDistance = (x, z, points) => Math.min(
  ...points.slice(1).map((point, index) => pointSegmentDistance(x, z, points[index], point)),
);
let kujoWestboundDistances = [0];
if (isKyoto18) {
  const kujoEdges = network.trafficGraph.edges.filter((edge) => String(edge.name).includes("九条"));
  assert(kujoEdges.length >= 2 && kujoEdges.every((edge) => edge.oneway), "Kujo dual one-way carriageways are not preserved");
  const kujoStart = network.stops.find((stop) => stop.name === "九条大宮")?.s;
  const kujoEnd = network.stops.find((stop) => stop.name === "羅城門")?.s;
  const kujoWestboundEdges = network.trafficGraph.edges.filter((edge) =>
    edge.direction === 1 && [968070112, 968070111].includes(edge.wayId),
  );
  for (const name of ["御池通", "四条通", "五条通", "七条通"]) {
    const intersection = network.intersections.find((item) => item.name === name);
    assert(intersection, `${name} intersection is missing from the compiled route`);
    const routeNode = network.nodes.reduce((best, node) => Math.abs(node.s - intersection.s) < Math.abs(best.s - intersection.s) ? node : best, network.nodes[0]);
    const nearbyNodes = network.trafficGraph.nodes.filter((node) => Math.hypot(node.point[0] - routeNode.x, node.point[1] - routeNode.z) < 20);
    const connector = network.trafficGraph.connectors.find((item) => nearbyNodes.some((node) => node.id === item.node)
      && [item.from, item.to].some((edgeId) => String(network.trafficGraph.edges.find((edge) => edge.id === edgeId)?.name) === name));
    assert(connector, `${name} has no OSM shared-node traffic connector`);
  }
  const kujoWestboundEdgeIds = new Set(kujoWestboundEdges.map((edge) => edge.id));
  const kujoWestboundPaths = [
    ...kujoWestboundEdges.map((edge) => edge.points),
    ...network.trafficGraph.connectors
      .filter((item) => !item.zeroLength && kujoWestboundEdgeIds.has(item.from) && kujoWestboundEdgeIds.has(item.to))
      .map((item) => tessellateConnector(item.points)),
  ];
  const kujoRouteSamples = network.nodes.filter((node) => node.s > kujoStart + 120 && node.s < kujoEnd - 50);
  kujoWestboundDistances = kujoRouteSamples.map((node) => Math.min(
    ...kujoWestboundPaths.map((points) => polylineDistance(node.x, node.z, points)),
  ));
  assert(kujoWestboundEdges.length >= 4 && new Set(kujoWestboundEdges.map((edge) => edge.lane)).has(0) && new Set(kujoWestboundEdges.map((edge) => edge.lane)).has(1), "Kujo westbound OSM carriageway lane edges are missing");
  assert(kujoRouteSamples.length > 100 && Math.max(...kujoWestboundDistances) < 3.5, "Bus route is not on the Kujo westbound carriageway");
  const kujoStop = network.stops.find((stop) => stop.name === "九条大宮");
  const kujoCrossRoadEdges = network.trafficGraph.edges.filter((edge) => String(edge.name).includes("九条通"));
  assert(kujoStop && kujoCrossRoadEdges.length > 0 && Math.min(...kujoCrossRoadEdges.map((edge) => polylineDistance(kujoStop.pose.x, kujoStop.pose.z, edge.points))) < 90, "Kujo-Omiya cross-road branch is missing");
  const kujoSections = network.sections.filter((section) => section.to > kujoStart + 80 && section.from < kujoEnd - 30);
  assert(kujoSections.length > 0 && kujoSections.every((section) => section.lanesF === 2 && section.lanesB === 0), "Kujo route is not compiled as a two-lane westbound one-way");
}
// Right turns are not suppressed by road-name exceptions. Their legality is
// decided by the OSM shared-node topology and signal/turn metadata; only
// explicit U-turn connectors are prohibited for this NPC model.
assert(network.trafficGraph.connectors.every((connector) => connector.turnDirection !== "uturn"), "Forbidden U-turn connectors remain in the traffic graph");
assert((network.overlays?.roads?.crosswalks ?? []).length > 0, "Explicit OSM zebra crossings were not compiled");
const crosswalks = network.overlays?.roads?.crosswalks ?? [];
const omiyaOverpass = network.structures?.find((item) => item.name === "大宮跨線橋");
let omiyaBridgeIntersections = [];
let graphBridgeCrossings = [];
const routeProjection = (x, z) => {
  let best = { s: 0, distance: Infinity, tangent: [0, 1] };
  for (let index = 1; index < network.nodes.length; index++) {
    const a = network.nodes[index - 1], b = network.nodes[index];
    const dx = b.x - a.x, dz = b.z - a.z, length = Math.hypot(dx, dz) || 1;
    const hit = pointSegmentDistance(x, z, [a.x, a.y, a.z], [b.x, b.y, b.z]);
    if (hit < best.distance) {
      const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / (dx * dx + dz * dz || 1)));
      best = { s: a.s + (b.s - a.s) * t, distance: hit, tangent: [dx / length, dz / length] };
    }
  }
  return best;
};
if (isKyoto18) {
  assert((network.overlays?.roads?.medians ?? []).length > 0, "OSM central medians were not compiled");
  assert(omiyaOverpass, "Omiya overpass structure is missing for crosswalk exclusion");
  omiyaBridgeIntersections = network.intersections.filter((item) =>
    item.s >= omiyaOverpass.from && item.s <= omiyaOverpass.to,
  );
  assert(omiyaBridgeIntersections.length === 0, "Ground-road intersections remain inside the elevated Omiya bridge span");
  const omiyaPeakIndex = network.nodes.reduce((best, node, index) =>
    Math.abs(node.s - omiyaOverpass.peak) < Math.abs(network.nodes[best].s - omiyaOverpass.peak) ? index : best, 0);
  const omiyaSection = sectionAt(network.nodes[omiyaPeakIndex].s);
  const omiyaForwardInner = mainTrafficPaths.find((item) => item.direction === 1 && item.lane === omiyaSection.lanesF - 1);
  const omiyaReverseInner = mainTrafficPaths.find((item) => item.direction === -1 && item.lane === 0);
  const omiyaCenter = network.surfacePath[omiyaPeakIndex];
  const omiyaLaneMidpoint = [
    (omiyaForwardInner.points[omiyaPeakIndex][0] + omiyaReverseInner.points[omiyaPeakIndex][0]) / 2,
    (omiyaForwardInner.points[omiyaPeakIndex][1] + omiyaReverseInner.points[omiyaPeakIndex][1]) / 2,
  ];
  assert(Math.hypot(omiyaCenter[0] - omiyaLaneMidpoint[0], omiyaCenter[1] - omiyaLaneMidpoint[1]) < 0.15, "Omiya centre line is not between the opposing physical lanes");
  graphBridgeCrossings = network.trafficGraph.edges.filter((edge) => {
    for (let index = 1; index < edge.points.length; index++) {
      const a = edge.points[index - 1], b = edge.points[index];
      const dx = b[0] - a[0], dz = b[2] - a[2], length = Math.hypot(dx, dz) || 1;
      for (const [x, z] of [[a[0], a[2]], [(a[0] + b[0]) / 2, (a[2] + b[2]) / 2], [b[0], b[2]]]) {
        const projection = routeProjection(x, z);
        const alignment = Math.abs((dx * projection.tangent[0] + dz * projection.tangent[1]) / length);
        if (projection.s >= omiyaOverpass.from && projection.s <= omiyaOverpass.to && projection.distance < 18 && alignment < 0.82) return true;
      }
    }
    return false;
  });
  assert(graphBridgeCrossings.length === 0, "Transverse graph roads remain inside the elevated Omiya bridge span");
}
const elevatedDecks = network.structures ?? [];
const nearestNodeInfo = (x, z) => {
  let bestD2 = Infinity;
  let bestIdx = 0;
  let bestT = 0;
  for (let i = 0; i < network.nodes.length - 1; i++) {
    const a = network.nodes[i], b = network.nodes[i + 1];
    const dx = b.x - a.x, dz = b.z - a.z;
    const len2 = dx * dx + dz * dz || 1;
    const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / len2));
    const cx = a.x + dx * t, cz = a.z + dz * t;
    const d2 = (x - cx) ** 2 + (z - cz) ** 2;
    if (d2 < bestD2) {
      bestD2 = d2;
      bestIdx = i;
      bestT = t;
    }
  }
  const a = network.nodes[bestIdx], b = network.nodes[bestIdx + 1];
  const dx = b.x - a.x, dz = b.z - a.z;
  const len = Math.hypot(dx, dz) || 1;
  const hA = network.nodes[Math.max(0, bestIdx - 4)].heading;
  const hB = network.nodes[Math.min(network.nodes.length - 1, bestIdx + 4)].heading;
  return {
    s: a.s + (b.s - a.s) * bestT,
    y: a.y + (b.y - a.y) * bestT,
    dist: Math.sqrt(bestD2),
    tangent: [dx / len, dz / len],
    isSharpTurn: Math.cos(hB - hA) < 0.92,
  };
};
let elevatedDeckHeightErrors = 0;
let opposingCorridorOverlaps = 0;
for (const edge of network.trafficGraph.edges) {
  const pts = edge.points ?? [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const pa = pts[Math.max(0, i - 1)], pb = pts[Math.min(pts.length - 1, i + 1)];
    const ex = pb[0] - pa[0], ez = pb[2] - pa[2], el = Math.hypot(ex, ez) || 1;
    const info = nearestNodeInfo(p[0], p[2]);
    const dot = (ex / el) * info.tangent[0] + (ez / el) * info.tangent[1];
    if (!info.isSharpTurn && dot < -0.78 && info.dist < 2.35) {
      opposingCorridorOverlaps++;
    }
    if (info.dist < 18 && Math.abs(dot) > 0.72 && elevatedDecks.some((d) => info.s >= d.from && info.s <= d.to)) {
      if (Math.abs(p[1] - info.y) >= 0.35) elevatedDeckHeightErrors++;
    }
    if (i > 0) {
      const prev = pts[i - 1];
      const mx = (prev[0] + p[0]) * 0.5, my = (prev[1] + p[1]) * 0.5, mz = (prev[2] + p[2]) * 0.5;
      const mdx = p[0] - prev[0], mdz = p[2] - prev[2], ml = Math.hypot(mdx, mdz) || 1;
      const mInfo = nearestNodeInfo(mx, mz);
      const mAlign = Math.abs((mdx / ml) * mInfo.tangent[0] + (mdz / ml) * mInfo.tangent[1]);
      if (mInfo.dist < 18 && mAlign > 0.72 && elevatedDecks.some((d) => mInfo.s >= d.from && mInfo.s <= d.to)) {
        if (Math.abs(my - mInfo.y) >= 0.35) elevatedDeckHeightErrors++;
      }
    }
  }
}
assert(elevatedDeckHeightErrors === 0, `Bridge/overpass traffic graph edges leave deck elevation (${elevatedDeckHeightErrors} samples)`);
assert(opposingCorridorOverlaps === 0, `Opposing traffic graph edges overlap the bus corridor (${opposingCorridorOverlaps} samples)`);
if (isKyoto18) {
  assert(!crosswalks.some((item) => item.routeDistance < 30 && item.routeS >= omiyaOverpass.from && item.routeS <= omiyaOverpass.to), "Crosswalks remain in the Omiya overpass span");
  assert(crosswalks.filter((item) => item.intersection === "五条大宮").length === 3, "Gojo-Omiya intersection crosswalks were not compiled");
  assert(crosswalks.some((item) => item.id === "crosswalk-531155906-1"), "Gojo-Omiya east OSM crosswalk is missing");
  assert(crosswalks.filter((item) => item.intersection === "東寺道").length === 3, "Toji-michi intersection crosswalks were not compiled");
  const footbridges = network.overlays?.roads?.footbridges ?? [];
  assert(footbridges.some((item) => item.id.includes("284620455")), "Keihan-kokudoguchi footbridge is missing");
  assert(!footbridges.some((item) => item.id === "pedestrian-621846895"), "The overlapping Koeda-east pedestrian bridge remains");
  assert(crosswalks.some((item) => item.id === "crosswalk-621846895-1"), "The Koeda-east overlapping crosswalk was removed");
  const bridgeSidewalks = network.overlays?.roads?.bridgeSidewalks ?? [];
  const bridgeSidewalkWayIds = ["621846876", "621846878", "621846879", "621846882", "621846892", "621846894"];
  assert(bridgeSidewalks.length === bridgeSidewalkWayIds.length, "The four river-bridge attached sidewalks are missing");
  assert(bridgeSidewalkWayIds.every((id) => bridgeSidewalks.some((item) => String(item.wayId) === id)), "A river-bridge sidewalk was compiled as a pedestrian bridge");
  assert(!footbridges.some((item) => bridgeSidewalkWayIds.includes(String(item.wayId))), "A river-bridge sidewalk remains a pedestrian bridge");
  const kogaBridge = network.structures?.find((item) => item.name === "久我橋(桂川)(flat deck)");
  assert(kogaBridge, "Koga Bridge flat-deck structure is missing");
  const otherRiverBridges = network.structures.filter((item) => item.profile === "flat-deck" && item.name !== "久我橋(桂川)(flat deck)");
  assert(otherRiverBridges.length === 3, "The three other river bridge profiles are missing");
  assert([...otherRiverBridges, kogaBridge].every((item) => Number(item.approachIn ?? 0) === 0 && Number(item.approachOut ?? 0) === 0), "A river bridge still changes terrain before or after its endpoints");
  assert(Number(kogaBridge.approachIn ?? 0) === 0, "Koga Bridge has an unexpected eastern approach");
  assert(Number(kogaBridge.approachOut ?? 0) === 0, "Koga Bridge still has a western ground-lifting approach");
  const kogaDeckNodes = network.nodes.filter((node) => node.s >= kogaBridge.from && node.s <= kogaBridge.to);
  assert(kogaDeckNodes.length > 10, "Koga Bridge flat-deck nodes are missing");
  const kogaStart = kogaDeckNodes[0], kogaEnd = kogaDeckNodes.at(-1);
  const kogaMid = kogaDeckNodes[Math.floor(kogaDeckNodes.length / 2)];
  const kogaLinearMid = kogaStart.y + (kogaEnd.y - kogaStart.y) * ((kogaMid.s - kogaStart.s) / Math.max(1e-6, kogaEnd.s - kogaStart.s));
  assert(kogaMid.y > kogaLinearMid + 0.2, "Koga Bridge road deck is not arched");
  const tenjinBridge = network.structures?.find((item) => item.name === "天神橋(西高瀬川)(flat deck)");
  assert(tenjinBridge, "Tenjin Bridge deck is missing");
  const tenjinDeckNodes = network.nodes.filter((node) => node.s >= tenjinBridge.from && node.s <= tenjinBridge.to);
  assert(tenjinDeckNodes.length > 2, "Tenjin Bridge deck nodes are missing");
  // 天神橋は両端の地形差(約0.7m)を傾斜デッキで吸収する。平坦でなくてよいが、
  // デッキ内・両端ともに段差があってはならない
  const tenjinRise = tenjinDeckNodes.at(-1).y - tenjinDeckNodes[0].y;
  assert(tenjinRise > 0.4 && tenjinRise < 2.5, "Tenjin Bridge deck should slope up from the north end to the south end");
  for (let i = 1; i < tenjinDeckNodes.length; i++) {
    const ds = tenjinDeckNodes[i].s - tenjinDeckNodes[i - 1].s;
    assert(Math.abs(tenjinDeckNodes[i].y - tenjinDeckNodes[i - 1].y) / Math.max(1e-6, ds) < 0.08, "Tenjin Bridge deck has a step");
  }
  const tenjinStartIndex = network.nodes.indexOf(tenjinDeckNodes[0]);
  const tenjinEndIndex = network.nodes.indexOf(tenjinDeckNodes.at(-1));
  const tenjinBefore = network.nodes[tenjinStartIndex - 1];
  const tenjinAfter = network.nodes[tenjinEndIndex + 1];
  assert(tenjinBefore && Math.abs(tenjinBefore.y - tenjinDeckNodes[0].y) < 0.15, "Tenjin Bridge north end has a step");
  assert(tenjinAfter && Math.abs(tenjinAfter.y - tenjinDeckNodes.at(-1).y) < 0.15, "Tenjin Bridge south end has a step");
  const kogaSidewalks = bridgeSidewalks.filter((item) => ["621846879", "621846882"].includes(String(item.wayId)));
  assert(kogaSidewalks.length === 2, "Both Koga Bridge attached sidewalks are missing");
  const kogaSidewalkY = kogaSidewalks.flatMap((item) => item.rows.flatMap((row) => row.map((point) => point[1])));
  assert(Math.max(...kogaSidewalkY) - Math.min(...kogaSidewalkY) > 0.2, "Koga Bridge attached sidewalks are not arched");
  const nearestRoadY = (point) => network.nodes.reduce((best, node) =>
    (node.x - point[0]) ** 2 + (node.z - point[2]) ** 2 < best.distance2
      ? { distance2: (node.x - point[0]) ** 2 + (node.z - point[2]) ** 2, y: node.y }
      : best,
    { distance2: Infinity, y: 0 }).y;
  assert(Math.max(...kogaSidewalks.flatMap((item) => item.rows.flatMap((row) => row.map((point) => Math.abs(point[1] - nearestRoadY(point)))))) < 0.15, "Koga Bridge attached sidewalks do not follow the road arch");
  const omiyaRail = network.railStructures?.find((item) => item.kind === "conventional-underpass");
  assert(omiyaRail?.bridgeFromS < omiyaRail?.bridgeToS, "Omiya parapet bridge limits were not compiled to driving-network distance");
  assert(network.stops.length === 30, "OSM stop set was not compiled");
  assert(network.overlays?.nijoRotary?.stationRoads?.length > 0, "Nijo rotary OSM overlay is missing");
  assert(network.overlays?.nijoRotary?.oneWay === true && network.overlays?.nijoRotary?.laneCount === 2, "Nijo rotary must be a two-lane one-way road");
  assert((network.overlays?.nijoRotary?.centerline?.length ?? 0) > 100, "Nijo rotary loop geometry was not compiled");
  assert((network.overlays?.nijoRotary?.vegetation ?? []).filter((area) => area.polygon?.length >= 3).length >= 4, "Nijo rotary planted islands are missing");
}
assert(network.stops.length > 0, "OSM stop set was not compiled");
let footprintMisses = 0;
for (const node of network.nodes) {
  const tx = Math.sin(node.heading), tz = Math.cos(node.heading);
  const nx = -tz, nz = tx;
  for (const lateral of [-1.28, 0, 1.28]) {
    const patched = (network.surfacePatches ?? []).some((patch) => node.s >= patch.from && node.s <= patch.to);
    if (!patched && !covered(node.x + nx * lateral, node.z + nz * lateral)) footprintMisses++;
  }
}
assert(footprintMisses === 0, `Compiled bus footprint leaves PLATEAU transportation (${footprintMisses} samples)`);
for (const stop of network.stops) {
  assert(stop.pose && stop.frame?.length === 4 && Array.isArray(stop.platform), `Stop pose/frame missing: ${stop.name}`);
  assert(stop.platformDistance <= 28, `OSM stop is not associated with the driving path: ${stop.name}`);
  assert(Number.isFinite(stop.dockLateral) && covered(stop.pose.x, stop.pose.z), `Stop docking pose leaves PLATEAU transportation: ${stop.name}`);
}
if (isKyoto18) {
  const nijoWestExit = network.stops.find((stop) => stop.name === "二条駅西口");
  assert(nijoWestExit, "Nijo Station West Exit start stop is missing");
  assert(nijoWestExit.s >= 8, "Nijo Station West Exit cannot place the front door at its generated stop pose");
  assert(nijoWestExit.platformDistance <= 3, "Nijo Station West Exit start lane is not beside the OSM platform");
  const nijoSection = network.sections.find((section) => section.source === "OSM Nijo Station West Exit rotary");
  assert(nijoSection?.lanesF === 2 && nijoSection?.lanesB === 0, "Nijo rotary lane topology is not compiled as one-way two lanes");
}
const routeData = [
  fs.readFileSync("src/route/routeData.js", "utf8"),
  fs.readFileSync("src/route/routeRegistry.js", "utf8"),
].join("\n");
const debug = fs.readFileSync("src/debug.js", "utf8");
const scenery = fs.readFileSync("src/world/declarative/buildWorldScenery.js", "utf8");
const landmarks = fs.readFileSync("src/world/landmarks.js", "utf8");
const traffic = [
  fs.readFileSync("src/world/traffic/index.js", "utf8"),
  fs.readFileSync("src/world/traffic/agents.js", "utf8"),
  fs.readFileSync("src/world/traffic/graph.js", "utf8"),
  fs.readFileSync("src/world/traffic/npcPhysics.js", "utf8"),
  fs.readFileSync("src/world/traffic/npcDriver.js", "utf8"),
].join("\n");
assert(routeData.includes("driving-network.json"), "Runtime does not load the compiled network");
assert(!routeData.includes("KOEDA_"), "Bridge-specific runtime coordinates remain");
assert(routeData.includes("export function laneCenterAt() { return 0; }"), "Runtime still computes the auto-driving lane offset");
assert(!debug.includes("laneCenterAt"), "Autopilot still imports a runtime lane model");
assert(scenery.includes('throw new Error("PLATEAU building layer is empty; OSM building fallback is intentionally disabled.")'), "Station buildings may fall back to non-PLATEAU geometry");
assert(!landmarks.includes("buildNijoStation"), "Hand-authored Nijo Station still masks the PLATEAU building");
assert(!fs.existsSync(["src", "world", "traffic.js"].join("/")) && !traffic.includes("allowSyntheticIntersectionTraffic"), "Legacy synthetic traffic implementation should be removed");

const overlayFilePath = resolveRoot(ctx.paths.osmOverlays);
const osmOverlay = fs.existsSync(overlayFilePath) ? read(ctx.paths.osmOverlays) : { features: [] };
const signalSidewalkPolygons = [
  ...(transport.features ?? []).filter((f) => f.kind === "sidewalk" && (f.polygon?.length ?? 0) >= 3).map((f) => f.polygon.map(([x, , z]) => [x, z])),
  ...(osmOverlay.features ?? []).filter((f) => f.kind === "sidewalk" && (f.polygon?.length ?? 0) >= 3).map((f) => f.polygon.map(([x, , z]) => [x, z])),
  ...(network.overlays?.roads?.bridgeSidewalks ?? []).filter((s) => (s.rows?.length ?? 0) >= 2).map((s) => [
    ...s.rows.map((row) => [row[0][0], row[0][2]]),
    ...s.rows.slice().reverse().map((row) => [row[1][0], row[1][2]]),
  ]),
];
const signalMedianPolygons = (network.overlays?.roads?.medians ?? [])
  .filter((m) => (m.rows?.length ?? 0) >= 2)
  .map((m) => [
    ...m.rows.map((row) => [row[0][0], row[0][2]]),
    ...m.rows.slice().reverse().map((row) => [row[1][0], row[1][2]]),
  ]);
const onSignalSidewalkOrMedian = (x, z) =>
  signalSidewalkPolygons.some((poly) => contains(poly, x, z))
  || signalMedianPolygons.some((poly) => contains(poly, x, z));

let signalHeads = 0;
let roadSignalPoles = 0;
let maxSignalArmLen = 0;
const headsPerPole = new Map();
for (const sig of network.signals ?? []) {
  assert((sig.heads?.length ?? 0) >= 2, `Signal has too few heads: ${sig.name} @ ${sig.s}`);
  for (const h of sig.heads) {
    signalHeads++;
    assert(Array.isArray(h.pole) && h.pole.length === 2 && h.pole.every(Number.isFinite), `Signal pole invalid: ${sig.name}`);
    assert(Array.isArray(h.head) && h.head.length === 2 && h.head.every(Number.isFinite), `Signal head invalid: ${sig.name}`);
    assert(Number.isFinite(h.face), `Signal face invalid: ${sig.name}`);
    const armLen = Math.hypot(h.head[0] - h.pole[0], h.head[1] - h.pole[1]);
    maxSignalArmLen = Math.max(maxSignalArmLen, armLen);
    assert(armLen <= 7.0, `Signal arm exceeds 7.0m (${armLen.toFixed(2)}m) at ${sig.name} @ ${sig.s}`);
    if (roadPolygons.some((poly) => contains(poly, h.pole[0], h.pole[1])) && !onSignalSidewalkOrMedian(h.pole[0], h.pole[1])) {
      roadSignalPoles++;
    }
    const pk = h.poleId ? String(h.poleId) : `${Math.round(h.pole[0] * 4)},${Math.round(h.pole[1] * 4)}`;
    headsPerPole.set(pk, (headsPerPole.get(pk) ?? 0) + 1);
  }
}
assert(roadSignalPoles === 0, `${roadSignalPoles} signal poles still stand on bare PLATEAU carriageway`);
const sharedSignalPoles = [...headsPerPole.values()].filter((count) => count >= 2).length;
if (isKyoto18) {
  assert((network.signals?.length ?? 0) === 38, `Expected 38 signals for kyoto-18, got ${network.signals?.length}`);
  assert(sharedSignalPoles >= 10, `Expected shared multi-head signal poles (>=10), got ${sharedSignalPoles}`);
  const busRouteDefs = read("src/data/definitions/bus-routes.json");
  const busRuntime = createGraphRuntime(network.trafficGraph);
  const compiledBusRoutes = compileBusRoutes(busRuntime, busRouteDefs);
  assert(
    compiledBusRoutes.failedServiceIds.length === 0,
    `Failed to compile bus services: ${compiledBusRoutes.failedServiceIds.join(", ")}`,
  );
  assert(
    compiledBusRoutes.missingScheduledStops.length === 0,
    `Timetabled intermediate stops failed to resolve: ${compiledBusRoutes.missingScheduledStops.map((s) => `${s.serviceId}:${s.stopName}`).join(", ")}`,
  );
  const servicesById = new Map(compiledBusRoutes.services.map((s) => [s.id, s]));
  for (const def of busRouteDefs.SERVICES) {
    const service = servicesById.get(def.id);
    const cursor = new RouteCursor(busRuntime, service.edgeSlots[0].path, 0, service.exitSequence, 0, true);
    // Follow the same strict plan as a spawned NPC, including its exit from service.
    const driven = [];
    for (let i = 0; i < 2 * service.exitSequence.length; i++) {
      if (cursor.current.edge) driven.push(cursor.current.id);
      const remaining = cursor.remainingOnCurrent();
      cursor.ensureHorizon(remaining + 1);
      if (cursor.advance(remaining).ended) break;
    }
    assert(driven.join() === service.exitSequence.join(), `${def.id}: NPC cannot follow its complete route`);
    const expected = def.stopNames ?? Object.entries(def.stopOffsetsMin ?? {})
      .sort((a, b) => a[1] - b[1]).map(([name]) => name);
    if (expected.length) {
      assert(service.stops.map((s) => s.name).join() === expected.join(), `${def.id}: incorrect stop order`);
    }
    for (const stop of service.stops) {
      const edge = busRuntime.edgeById.get(stop.edgeId);
      assert(edge.lane === edge.laneCount - 1, `${def.id}: ${stop.name} is served from an inner lane`);
    }
    for (const platform of busRouteDefs.STOPS.filter((stop) => stop.services?.includes(def.id))) {
      assert(service.stops.some((stop) => stop.name === platform.name), `${def.id}: missed ${platform.name}`);
    }
  }

  // Compare the compiled street sequence with the Kyoto City Bus routes within this map.
  const checkStreets = (ids, streets) => {
    for (const id of ids) {
      const service = servicesById.get(id);
      assert(service, `Missing bus service: ${id}`);
      const names = service.exitSequence.map((edgeId) => busRuntime.edgeById.get(edgeId).name).filter(Boolean);
      const streetsDriven = names.filter((name, i) => name !== names[i - 1]);
      assert(streetsDriven.join() === streets.join(), `${id}: unexpected streets ${streetsDriven.join(" → ")}`);
    }
  };
  const omiya = ["千本通", "後院通", "大宮通"];
  const northSenbon = ["十条通り", "新千本通", "九条通り", "大宮通", "後院通", "千本通", "御池通"];
  checkStreets(["18-south"], ["御池通", ...omiya, "九条通り", "新千本通", "十条通り", "千本通", "伏見向日線"]);
  checkStreets(["18-north-tonomori"], ["伏見向日線"]);
  checkStreets(["18-north"], ["千本通", "中山稲荷線", "新千本通", ...northSenbon]);
  checkStreets(["toku18-south"], ["御池通", ...omiya, "九条通り", "新千本通", "十条通り", "千本通", "久世橋通"]);
  checkStreets(["toku18-north"], ["久世橋通", "新千本通", ...northSenbon]);
  checkStreets(["6-south", "206-south"], [...omiya, "七条通"]);
  checkStreets(["6-north", "206-north"], ["七条通", ...omiya.slice().reverse()]);
  checkStreets(["71-south", "207-south"], ["四条通", "大宮通", "九条通り"]);
  checkStreets(["71-north", "207-north"], ["九条通り", "大宮通", "四条通"]);
  checkStreets(["46-south", "201-south"], ["千本通", "後院通", "四条通"]);
  checkStreets(["46-north", "201-north"], ["四条通", "後院通", "千本通"]);
  checkStreets(["19-kujo-south"], ["九条通り", "京阪国道"]);
  checkStreets(["19-kujo-north"], ["京阪国道", "九条通り"]);
  checkStreets(["19-south"], ["十条通り", "千本通", "南インター竹田線", "京阪国道"]);
  checkStreets(["19-north"], ["京阪国道", "千本通", "中山稲荷線", "新千本通", "十条通り"]);
  // The westbound approach to the Kyoto-Minami interchange has no street name in the graph.
  for (const [id, ways] of [
    ["19-south", [621847405, 621847403, 116803129, 957148640, 276748895]],
    ["19-north", [276748895, 957148638, 957148643, 621847402]],
  ]) {
    const edges = servicesById.get(id).edgeSlots.map((slot) => Number(slot.edge.wayId));
    let previousIndex = -1;
    for (const way of ways) {
      previousIndex = edges.indexOf(way, previousIndex + 1);
      assert(previousIndex >= 0, `${id}: missed interchange approach ${way}`);
    }
  }
  checkStreets(["202-west", "202-east", "208-west", "208-east"], ["九条通り"]);
  checkStreets(["208-shichijo-east", "208-shichijo-west"], ["七条通"]);

  // Sample the full southbound NPC path against the independently built player path.
  for (const seg of servicesById.get("18-south").segments) {
    const points = seg.path.points;
    for (const [x, , z] of [points[0], points[Math.floor(points.length / 2)], points.at(-1)]) {
      assert(routeProjection(x, z).distance < 16, `18-south leaves the player route on ${seg.id}`);
    }
  }
  checkStreets(["42-north"], ["京阪国道", "九条通り", "大宮通", "東寺道"]);
  checkStreets(["42-south"], ["東寺道", "大宮通", "九条通り", "京阪国道"]);
  checkStreets(["42-jujo-east", "42-jujo-west"], ["十条通り"]);
  assert(Array.isArray(network.overlays?.roads?.channelizingIslands), "channelizingIslands overlay array is missing");
  assert(Array.isArray(network.overlays?.roads?.junctionGuideLines), "junctionGuideLines overlay array is missing");
  for (const island of network.overlays.roads.channelizingIslands) {
    assert(island.id && island.polygon?.length >= 3, `Invalid channelizing island: ${island?.id}`);
    for (const pt of island.polygon) assert(pt.every(Number.isFinite), `Non-finite island coordinate: ${island.id}`);
  }
  for (const guide of network.overlays.roads.junctionGuideLines) {
    assert(guide.id && guide.points?.length >= 2, `Invalid junction guide line: ${guide?.id}`);
    for (const pt of guide.points) assert(pt.every(Number.isFinite), `Non-finite guide coordinate: ${guide.id}`);
  }
  await import("./validate-lane-markings.mjs");
  await import("./validate-channelization.mjs");
}

console.log(JSON.stringify({
  status: "driving-network-ok",
  nodes: network.nodes.length,
  stops: network.stops.length,
  selectedSurfaces: network.selectedSurfaceIds.length,
  footprintMisses,
  activeLaneMisses,
  minimumSameDirectionSeparation: Number(minimumSameDirectionSeparation.toFixed(3)),
  minimumOpposingSeparation: Number(minimumOpposingSeparation.toFixed(3)),
  omiyaBridgeIntersections: omiyaBridgeIntersections.length,
  graphBridgeCrossings: graphBridgeCrossings.length,
  nijoRotaryRoads: network.overlays.nijoRotary.stationRoads.length,
  trafficGraphEdges: network.trafficGraph.edges.length,
  elevatedDeckHeightErrors,
  opposingCorridorOverlaps,
  unsafePhysicsEdges: unsafePhysicsEdges.length,
  medians: network.overlays.roads.medians.length,
  kujoWestboundMaxDistance: Number(Math.max(...kujoWestboundDistances).toFixed(3)),
  signalHeads,
  sharedSignalPoles,
  maxSignalArmLen: Number(maxSignalArmLen.toFixed(2)),
  roadSignalPoles,
}, null, 2));
