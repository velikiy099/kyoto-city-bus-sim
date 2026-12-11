import assert from "node:assert/strict";
import fs from "node:fs";
import { loadPipelineContext, routeIdFromArgv } from "./lib/pipeline-context.mjs";
import { polylineClearOfPolygon } from "./lib/channelization-geometry.mjs";
import { profileLaneRange } from "./lib/lane-profiles.mjs";

const ctx = loadPipelineContext(routeIdFromArgv());
const network = JSON.parse(fs.readFileSync(ctx.resolveRoot(ctx.worldConfig.output.drivingNetwork), "utf8"));
const layouts = ctx.patches.intersections?.JUNCTION_LAYOUTS ?? [];
const profiles = ctx.patches.roads?.LANE_PROFILES ?? [];

const islands = network.overlays?.roads?.channelizingIslands ?? [];
const pavementArrows = network.overlays?.roads?.pavementArrows ?? [];
const guideLines = network.overlays?.roads?.junctionGuideLines ?? [];

const tessellateConnector2D = (points, divisions = 24) => {
  if (!Array.isArray(points) || points.length !== 4) {
    return (points ?? []).map(([x, , z]) => [x, z]);
  }
  const [a, cA, cB, b] = points;
  const out = [];
  for (let i = 0; i <= divisions; i++) {
    const t = i / divisions;
    const inv = 1 - t;
    const w0 = inv ** 3;
    const w1 = 3 * inv ** 2 * t;
    const w2 = 3 * inv * t ** 2;
    const w3 = t ** 3;
    out.push([
      w0 * a[0] + w1 * cA[0] + w2 * cB[0] + w3 * b[0],
      w0 * a[2] + w1 * cA[2] + w2 * cB[2] + w3 * b[2],
    ]);
  }
  return out;
};

// 1. Validate JUNCTION_LAYOUTS islands, guide lines, and vehicle clearances.
for (const layout of layouts) {
  const layoutIslands = islands.filter((item) => item.node === layout.node);
  assert.equal(
    layoutIslands.length,
    (layout.islands ?? []).length,
    `Missing compiled islands for junction ${layout.id} (${layout.node})`,
  );
  for (const island of layoutIslands) {
    assert(island.outlineQuads?.length >= 3, `Island ${island.id} has no outline quads`);
    assert(island.stripes?.length >= 1, `Island ${island.id} has no diagonal zebra stripes`);
  }

  const layoutGuides = guideLines.filter((item) => item.node === layout.node);
  assert.equal(
    layoutGuides.length,
    (layout.guideLines ?? []).length,
    `Missing compiled guide lines for junction ${layout.id}`,
  );

  const nodeConnectors = (network.trafficGraph?.connectors ?? []).filter((c) => c.node === layout.node);
  assert(nodeConnectors.length > 0, `No connectors found at junction ${layout.node}`);

  for (const island of layoutIslands) {
    const poly2D = island.polygon.map(([x, , z]) => [x, z]);
    for (const connector of nodeConnectors) {
      const pts2D = tessellateConnector2D(connector.points);
      const check = polylineClearOfPolygon(pts2D, poly2D, 1.15);
      assert(
        check.clear,
        `Connector ${connector.id} encroaches on island ${island.id} (minDist=${check.minDistance.toFixed(2)}m at ${JSON.stringify(check.worstPoint)})`,
      );
    }

    // Check main route bus path and active main lanes around this junction.
    const cx = poly2D.reduce((sum, p) => sum + p[0], 0) / poly2D.length;
    const cz = poly2D.reduce((sum, p) => sum + p[1], 0) / poly2D.length;
    const busPts = (network.path ?? []).filter(([x, z]) => Math.hypot(x - cx, z - cz) < 40);
    if (busPts.length >= 2) {
      const busCheck = polylineClearOfPolygon(busPts, poly2D, 1.15);
      assert(
        busCheck.clear,
        `Main bus path encroaches on island ${island.id} (minDist=${busCheck.minDistance.toFixed(2)}m)`,
      );
    }
  }
}

// 2. Validate LANE_PROFILES transitions, center-zebra polygons, and outer-lane stability.
for (const profile of profiles) {
  const wayId = Number(profile.wayId);
  if (profile.centerGapFill === "zebra") {
    const centerZebras = islands.filter(
      (item) => item.kind === "center-zebra" && item.id.startsWith(`center-zebra-way-${wayId}-`),
    );
    assert(centerZebras.length >= 1, `Missing center-zebra island for way ${wayId}`);
    for (const zebra of centerZebras) {
      assert(zebra.stripes?.length >= 4, `Center-zebra ${zebra.id} has too few stripes (${zebra.stripes?.length})`);
    }
  }

  const wayEdges = (network.trafficGraph?.edges ?? []).filter((e) => Number(e.wayId) === wayId);
  assert(wayEdges.length > 0, `Missing trafficGraph edges for profiled way ${wayId}`);
  const range = profileLaneRange(profile);
  const fwdCounts = new Set(wayEdges.filter((e) => e.direction > 0).map((e) => e.laneCount));
  const revCounts = new Set(wayEdges.filter((e) => e.direction < 0).map((e) => e.laneCount));
  assert(fwdCounts.has(range.minF) && fwdCounts.has(range.maxF), `Expected forward ${range.minF}..${range.maxF} lanes on way ${wayId}, got ${[...fwdCounts]}`);
  if (!range.oneWay) {
    assert(revCounts.has(range.minB) && revCounts.has(range.maxB), `Expected reverse ${range.minB}..${range.maxB} lanes on way ${wayId}, got ${[...revCounts]}`);
  } else {
    assert(revCounts.size === 0, `Expected one-way way ${wayId} to have 0 reverse edges, got ${[...revCounts]}`);
  }

  // Verify curb-aligned connectors exist at internal profile transition nodes.
  const curbConnectors = (network.trafficGraph?.connectors ?? []).filter(
    (c) => c.curbAligned && wayEdges.some((e) => e.id === c.from),
  );
  assert(curbConnectors.length >= 1, `Expected curb-aligned lane transitions on way ${wayId}, found ${curbConnectors.length}`);
}

const arrowSpecs = ctx.patches.roads?.PAVEMENT_ARROWS ?? [];
assert(pavementArrows.length === arrowSpecs.length && pavementArrows.length > 0, `Expected ${arrowSpecs.length} pavementArrows, got ${pavementArrows.length}`);
for (const arrow of pavementArrows) {
  assert(arrow.polygons?.length >= 1, `Pavement arrow ${arrow.id} has no polygons`);
  for (const poly of arrow.polygons) {
    assert(poly.length >= 3 && poly.every((pt) => pt.length === 3 && pt.every(Number.isFinite)), `Invalid polygon in pavement arrow ${arrow.id}`);
  }
}

console.log(JSON.stringify({
  status: "channelization-ok",
  junctionLayouts: layouts.length,
  laneProfiles: profiles.length,
  channelizingIslands: islands.length,
  pavementArrows: pavementArrows.length,
  junctionGuideLines: guideLines.length,
}, null, 2));
