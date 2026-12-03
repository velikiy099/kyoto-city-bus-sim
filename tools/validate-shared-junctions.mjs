import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RoutePath } from "../src/route/path.js";
import { loadPipelineContext, resolveRoot } from "./lib/pipeline-context.mjs";

// Route 18 follows Ōmiya-dōri south at Shijō-Ōmiya. Compile a second
// service on the actual eastbound Shijō-dōri using exactly the same World input.
const { paths } = loadPipelineContext("kyoto-18");
const read = file => JSON.parse(readFileSync(file, "utf8"));
const original = read(resolveRoot(paths.drivingNetwork));
const roads = read(resolveRoot(paths.osmVisualSource)).roads;
const west = roads.find(road => road.id === 531353909).points;
const east = roads.find(road => road.id === 273924626).points;
assert.deepEqual(west.at(-1), east[0]);
const axis = new RoutePath([...west, ...east.slice(1)]);
const junctionS = axis.cum[west.length - 1];
const path = Array.from({ length: 111 }, (_, i) => axis.getPoint(junctionS - 110 + i * 2));
const temporary = mkdtempSync(join(tmpdir(), "kyoto-shared-junction-"));
try {
  const rawFile = join(temporary, "route.json"), output = join(temporary, "network.json");
  writeFileSync(rawFile, JSON.stringify({
    path, stops: [], turnIntersections: [], intersections: [], signals: [{ name: "四条大宮", s: 110 }],
    roadSections: [{ from: 0, to: 220, lanes: 4, lanesF: 2, lanesB: 2, wL: 6.4, wR: 6.4, center: "line" }],
  }));
  execFileSync(process.execPath, [resolveRoot("tools/world/build-driving-network.mjs"), "--route", rawFile, "--output", output]);
  const alternate = read(output);
  const baseline = original.overlays.roads, actual = alternate.overlays.roads;
  assert.ok(baseline.stopLines.length && baseline.junctionMarkings.some(j => j.markings.length));
  for (const [field, key] of [["stopLines", "id"], ["junctionMarkings", "node"], ["channelizingIslands", "id"], ["junctionGuideLines", "id"]]) {
    const expected = new Map(baseline[field].map(item => [item[key], item]));
    assert.equal(actual[field].length, expected.size, field);
    for (const item of actual[field]) {
      assert.deepEqual(item, expected.get(item[key]), `${field} changed at ${item[key]}`);
      expected.delete(item[key]);
    }
    assert.equal(expected.size, 0);
  }

  // Verify World laneMarkings (center & lane) match identically on every street segment
  // whose underlying trafficGraph edges are identical between both services.
  const segEdges = (graph) => {
    const map = new Map();
    for (const edge of graph.edges) {
      const k = `${edge.wayId}:${edge.segmentIndex}`;
      if (!map.has(k)) map.set(k, []);
      map.get(k).push({
        id: edge.id, direction: edge.direction, lane: edge.lane, laneCount: edge.laneCount,
        roadWidth: edge.roadWidth, from: edge.from, to: edge.to,
        insideSignalJunction: edge.insideSignalJunction, points: edge.points,
      });
    }
    for (const list of map.values()) list.sort((a, b) => a.id.localeCompare(b.id));
    return map;
  };
  const origSegs = segEdges(original.trafficGraph);
  const altSegs = segEdges(alternate.trafficGraph);
  const identicalSegKeys = new Set();
  for (const [k, altList] of altSegs) {
    const origList = origSegs.get(k);
    if (origList && JSON.stringify(origList) === JSON.stringify(altList)) {
      identicalSegKeys.add(k);
    }
  }
  const commonMarkings = (roads) => new Map(
    (roads.laneMarkings ?? [])
      .filter(m => !m.id.startsWith("bridge-") && (m.kind === "center" || m.kind === "lane") && identicalSegKeys.has(`${m.wayId}:${m.segmentIndex}`))
      .map(m => [m.id, m]),
  );
  const origCommonMarks = commonMarkings(baseline);
  const altCommonMarks = commonMarkings(actual);
  assert.ok(identicalSegKeys.size > 0 && origCommonMarks.size > 0, "Expected common World laneMarkings on identical shared segments");
  assert.equal(altCommonMarks.size, origCommonMarks.size, "Common World laneMarkings count mismatch");
  for (const [id, item] of altCommonMarks) {
    assert.deepEqual(item, origCommonMarks.get(id), `laneMarkings changed at ${id}`);
  }

  const originalEdges = new Map(original.trafficGraph.edges.map(e => [e.id, e]));
  let matched = 0;
  for (const edge of alternate.trafficGraph.edges) {
    const other = originalEdges.get(edge.id);
    if (!other) continue;
    for (const key of ["priorityRoad", "junctionControl", "roadWidth"]) assert.equal(edge[key], other[key], edge.id + " " + key);
    matched++;
  }
  assert.ok(matched > 0);
  const southbound = original.signals.find(signal => signal.name === "四条大宮");
  const [eastbound] = alternate.signals;
  for (const sig of [southbound, eastbound]) {
    assert.ok(Number.isFinite(sig.stopLineS) && sig.stopLineS < sig.s, "Bus must stop on its incoming approach");
    assert.ok(baseline.stopLines.some(line => line.id === sig.stopLineId), "Bus must use a painted World line");
  }
  assert.notEqual(eastbound.stopLineId, southbound.stopLineId, "The two services approach from different streets");
  console.log(`Shared ${baseline.stopLines.length} stop lines, ${baseline.junctionMarkings.length} junctions and ${matched} common approach controls. Both services selected their own stop line at Shijō-Ōmiya.`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
