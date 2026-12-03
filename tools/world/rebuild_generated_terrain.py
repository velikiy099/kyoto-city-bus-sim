#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import math
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
_CONFIG: dict = {}
_PLATEAU: dict = {}
_REBUILD: dict = {}
GRID_SPACING = 6.0
PADDING = 900.0
SOURCE_CELL = 16.0
INDEX_CELL = 32.0
ROUTE_INDEX_CELL = 24.0
MAX_NEIGHBORS = 16


def configure(config_path: Path):
    global _CONFIG, _PLATEAU, _REBUILD, GRID_SPACING, PADDING, SOURCE_CELL, INDEX_CELL, ROUTE_INDEX_CELL, MAX_NEIGHBORS
    _CONFIG = json.loads(config_path.read_text(encoding="utf-8"))
    _PLATEAU = _CONFIG["plateau"]
    _REBUILD = _CONFIG["terrainRebuild"]
    GRID_SPACING = float(_PLATEAU["terrainGridSpacingMeters"])
    PADDING = float(_PLATEAU["terrainGridPaddingMeters"])
    SOURCE_CELL = float(_REBUILD["sourceCellMeters"])
    INDEX_CELL = float(_REBUILD["indexCellMeters"])
    ROUTE_INDEX_CELL = float(_REBUILD["routeIndexCellMeters"])
    MAX_NEIGHBORS = int(_REBUILD["maxNeighbors"])


def load(path: Path):
    with path.open(encoding="utf-8") as fh:
        return json.load(fh)


def route_profile_sampler(samples):
    def sample(s: float) -> float:
        if s <= samples[0][0]:
            return float(samples[0][1])
        if s >= samples[-1][0]:
            return float(samples[-1][1])
        lo, hi = 0, len(samples) - 1
        while hi - lo > 1:
            mid = (lo + hi) // 2
            if samples[mid][0] <= s:
                lo = mid
            else:
                hi = mid
        s0, y0 = samples[lo]
        s1, y1 = samples[hi]
        t = 0.0 if s1 == s0 else (s - s0) / (s1 - s0)
        return y0 + (y1 - y0) * t
    return sample


class RouteIndex:
    def __init__(self, points, elevations):
        self.points = points
        self.elevations = elevations
        self.grid = defaultdict(list)
        for i, (x, z) in enumerate(points):
            self.grid[(math.floor(x / ROUTE_INDEX_CELL), math.floor(z / ROUTE_INDEX_CELL))].append(i)

    def nearest(self, x: float, z: float):
        gx, gz = math.floor(x / ROUTE_INDEX_CELL), math.floor(z / ROUTE_INDEX_CELL)
        candidates = []
        for radius in range(0, 10):
            candidates.clear()
            for ix in range(gx - radius, gx + radius + 1):
                for iz in range(gz - radius, gz + radius + 1):
                    candidates.extend(self.grid.get((ix, iz), ()))
            if candidates:
                break
        if not candidates:
            candidates = range(len(self.points))
        best = min(candidates, key=lambda i: (self.points[i][0] - x) ** 2 + (self.points[i][1] - z) ** 2)
        px, pz = self.points[best]
        return self.elevations[best], math.hypot(px - x, pz - z), best


def aggregate_sources(terrain_doc, buildings_doc, transport_doc):
    # key -> sumX, sumY, sumZ, sumWeight, sourceMask
    cells = defaultdict(lambda: [0.0, 0.0, 0.0, 0.0, 0])

    def put(x, y, z, weight, mask):
        if not all(map(math.isfinite, (x, y, z))):
            return
        key = (math.floor(x / SOURCE_CELL), math.floor(z / SOURCE_CELL))
        item = cells[key]
        item[0] += x * weight
        item[1] += y * weight
        item[2] += z * weight
        item[3] += weight
        item[4] |= mask

    for tri in terrain_doc.get("triangles", []):
        for x, y, z in tri:
            put(float(x), float(y), float(z), float(_REBUILD["aggregation"]["demWeight"]), 1)

    # Building GroundSurface/baseHeight is useful outside the aggressively cropped DEM strip.
    for building in buildings_doc.get("features", []):
        base = float(building.get("baseHeight", 0.0))
        footprint = building.get("footprint") or []
        center = building.get("center")
        if center:
            put(float(center[0]), base, float(center[1]), float(_REBUILD["aggregation"]["buildingCenterWeight"]), 2)
        # Sparse footprint samples keep broad blocks from flattening into a single center point.
        step = max(1, len(footprint) // int(_REBUILD["aggregation"]["buildingFootprintSampleDivisor"]))
        for x, z in footprint[::step]:
            put(float(x), base, float(z), float(_REBUILD["aggregation"]["buildingFootprintWeight"]), 2)

    for feature in transport_doc.get("features", []):
        polygon = feature.get("polygon") or []
        if not polygon:
            continue
        # Transportation surfaces are often planar and reliable enough as weak elevation samples.
        step = max(1, len(polygon) // int(_REBUILD["aggregation"]["transportSampleDivisor"]))
        for x, y, z in polygon[::step]:
            put(float(x), float(y), float(z), float(_REBUILD["aggregation"]["transportWeight"]), 4)

    samples = []
    for sx, sy, sz, sw, mask in cells.values():
        if sw > 0:
            samples.append([sx / sw, sy / sw, sz / sw, mask])
    return samples


def build_grid(route, profile, sources):
    path = route["path"]
    route_step = float(_REBUILD["routeStepMeters"])
    profile_at = route_profile_sampler(profile["samples"])
    route_elevations = [profile_at(i * route_step) for i in range(len(path))]
    route_index = RouteIndex(path, route_elevations)

    # Convert source heights to residuals from the closest route elevation. This preserves
    # real cross slopes locally while making long-distance extrapolation stable.
    sample_grid = defaultdict(list)
    residual_samples = []
    for x, y, z, mask in sources:
        baseline, route_distance, _ = route_index.nearest(x, z)
        residual = max(-float(_REBUILD["residualClampMeters"]), min(float(_REBUILD["residualClampMeters"]), y - baseline))
        idx = len(residual_samples)
        residual_samples.append((x, z, residual, route_distance, mask))
        sample_grid[(math.floor(x / INDEX_CELL), math.floor(z / INDEX_CELL))].append(idx)

    min_x = min(p[0] for p in path) - PADDING
    max_x = max(p[0] for p in path) + PADDING
    min_z = min(p[1] for p in path) - PADDING
    max_z = max(p[1] for p in path) + PADDING
    width = math.ceil((max_x - min_x) / GRID_SPACING) + 1
    height = math.ceil((max_z - min_z) / GRID_SPACING) + 1
    step_x = (max_x - min_x) / (width - 1)
    step_z = (max_z - min_z) / (height - 1)

    def nearby(x, z):
        gx, gz = math.floor(x / INDEX_CELL), math.floor(z / INDEX_CELL)
        found = []
        for radius in range(0, 7):
            found.clear()
            for ix in range(gx - radius, gx + radius + 1):
                for iz in range(gz - radius, gz + radius + 1):
                    found.extend(sample_grid.get((ix, iz), ()))
            if len(found) >= MAX_NEIGHBORS:
                break
        return found

    values = [0.0] * (width * height)
    route_distances = [0.0] * (width * height)
    source_distances = [9999.0] * (width * height)
    for iz in range(height):
        z = min_z + iz * step_z
        for ix in range(width):
            x = min_x + ix * step_x
            k = iz * width + ix
            baseline, route_distance, _ = route_index.nearest(x, z)
            route_distances[k] = route_distance
            ids = nearby(x, z)
            nearest = []
            for idx in ids:
                sx, sz, residual, sample_route_distance, mask = residual_samples[idx]
                d2 = (sx - x) ** 2 + (sz - z) ** 2
                nearest.append((d2, residual, sample_route_distance, mask))
            nearest.sort(key=lambda item: item[0])
            nearest = nearest[:MAX_NEIGHBORS]
            if not nearest:
                values[k] = baseline
                continue
            source_distance = math.sqrt(nearest[0][0])
            source_distances[k] = source_distance
            weighted = 0.0
            weights = 0.0
            for d2, residual, sample_route_distance, mask in nearest:
                # DEM samples dominate; building/transport samples only extend coverage.
                quality = float(_REBUILD["sourceQualityWeights"]["dem"]) if mask & 1 else (float(_REBUILD["sourceQualityWeights"]["building"]) if mask & 2 else float(_REBUILD["sourceQualityWeights"]["transport"]))
                w = quality / (d2 + float(_REBUILD["idwEpsilon"]))
                weighted += residual * w
                weights += w
            residual = weighted / weights if weights else 0.0

            # Keep measured influence through the intended 420 m corridor, then decay
            # smoothly so the terrain continues without a cliff into the far field.
            if source_distance <= _REBUILD["influence"]["nearFieldMeters"]:
                influence = 1.0
            elif source_distance <= _REBUILD["influence"]["corridorMeters"]:
                influence = 1.0 - float(_REBUILD["influence"]["corridorFalloff"]) * ((source_distance - _REBUILD["influence"]["nearFieldMeters"]) / _REBUILD["influence"]["corridorRangeMeters"]) ** 2
            else:
                influence = float(_REBUILD["influence"]["decayBase"]) * math.exp(-(source_distance - _REBUILD["influence"]["corridorMeters"]) / float(_REBUILD["influence"]["decayMeters"]))
            # Close to the route, the generated route elevation is the exact road/terrain
            # constraint. Blend out over 28 m to avoid roads floating above the terrain.
            route_constraint = max(0.0, min(1.0, route_distance / float(_REBUILD["routeConstraintMeters"])))
            values[k] = baseline + residual * influence * route_constraint

    def smooth_once(src):
        dst = src.copy()
        for iz in range(1, height - 1):
            for ix in range(1, width - 1):
                k = iz * width + ix
                avg = (src[k - 1] + src[k + 1] + src[k - width] + src[k + width]) * 0.25
                # More smoothing in extrapolated areas, less where DEM points are close.
                alpha = float(_REBUILD["smoothing"]["nearAlpha"]) if source_distances[k] < _REBUILD["smoothing"]["nearSourceMeters"] else float(_REBUILD["smoothing"]["farAlpha"])
                dst[k] = src[k] * (1 - alpha) + avg * alpha
        return dst

    for _ in range(int(_REBUILD["smoothing"]["passes"])):
        values = smooth_once(values)

    # Reapply route constraint after smoothing and limit implausible cell-to-cell slopes.
    for iz in range(height):
        z = min_z + iz * step_z
        for ix in range(width):
            x = min_x + ix * step_x
            k = iz * width + ix
            baseline, route_distance, _ = route_index.nearest(x, z)
            if route_distance < _REBUILD["routeConstraintMeters"]:
                blend = 1.0 - route_distance / float(_REBUILD["routeConstraintMeters"])
                values[k] = values[k] * (1 - blend) + baseline * blend

    max_delta = float(_REBUILD["slopeClamp"]["maxCellDeltaMeters"])
    for _ in range(int(_REBUILD["slopeClamp"]["passes"])):
        for iz in range(height):
            for ix in range(width):
                k = iz * width + ix
                if ix:
                    values[k] = max(values[k - 1] - max_delta, min(values[k - 1] + max_delta, values[k]))
                if iz:
                    values[k] = max(values[k - width] - max_delta, min(values[k - width] + max_delta, values[k]))
        for iz in range(height - 1, -1, -1):
            for ix in range(width - 1, -1, -1):
                k = iz * width + ix
                if ix < width - 1:
                    values[k] = max(values[k + 1] - max_delta, min(values[k + 1] + max_delta, values[k]))
                if iz < height - 1:
                    values[k] = max(values[k + width] - max_delta, min(values[k + width] + max_delta, values[k]))

    grid = {
        "version": 2,
        "origin": [round(min_x, 3), round(min_z, 3)],
        "spacing": [round(step_x, 5), round(step_z, 5)],
        "width": width,
        "height": height,
        "heights": [round(v, 3) for v in values],
        "connected": True,
        "sourceInfluenceCorridorMeters": 420,
        "sourceCoverageNote": "surviving DEM vertices plus PLATEAU building-base and transportation elevations",
        "extrapolationPaddingMeters": PADDING,
        "interpolation": "route-constrained-idw-residual-with-decaying-extrapolation",
        "sourceSampleCount": len(sources),
    }
    return grid


def parse_args():
    default_public = ROOT / "public/world/routes/kyoto-18/generated"
    default_runtime_dir = ROOT / "src/world/declarative/generated/kyoto-18"
    parser = argparse.ArgumentParser(description="Rebuild connected terrain grid from PLATEAU terrain/buildings/transport")
    parser.add_argument("--config", type=Path, default=ROOT / "data/regions/kyoto/region.json")
    parser.add_argument("--route", type=Path, default=ROOT / "src/data/generated/kyoto-18/route-data.json")
    parser.add_argument("--profile", type=Path, default=default_runtime_dir / "route-elevation.json")
    parser.add_argument("--terrain", type=Path, default=default_public / "plateau-terrain.json")
    parser.add_argument("--buildings", type=Path, default=default_public / "plateau-buildings.json")
    parser.add_argument("--transportation", type=Path, default=default_public / "plateau-transportation.json")
    parser.add_argument("--output-public", type=Path, default=None)
    parser.add_argument("--output-runtime", type=Path, default=default_runtime_dir / "terrain-grid.json")
    parser.add_argument("--manifest", type=Path, default=ROOT / "public/world/routes/kyoto-18/world-manifest.json")
    return parser.parse_args()


def main():
    args = parse_args()
    configure(args.config)
    output_public = args.output_public or args.terrain
    route = load(args.route)
    profile = load(args.profile)
    terrain_doc = load(args.terrain)
    if not terrain_doc.get("triangles") and terrain_doc.get("grid"):
        grid = terrain_doc["grid"]
        args.output_runtime.parent.mkdir(parents=True, exist_ok=True)
        args.output_runtime.write_text(json.dumps(grid, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
        print(json.dumps({"status": "already-connected", "vertices": len(grid.get("heights", []))}, ensure_ascii=False))
        return
    buildings_doc = load(args.buildings)
    transport_doc = load(args.transportation)
    sources = aggregate_sources(terrain_doc, buildings_doc, transport_doc)
    grid = build_grid(route, profile, sources)

    source = terrain_doc.get("source", {})
    output = {
        "version": 3,
        "generatedAt": terrain_doc.get("generatedAt"),
        "source": source,
        "grid": grid,
    }
    output_public.write_text(json.dumps(output, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    args.output_runtime.parent.mkdir(parents=True, exist_ok=True)
    args.output_runtime.write_text(json.dumps(grid, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    manifest = load(args.manifest)
    for layer in manifest.get("layers", []):
        if layer.get("id") == "terrain":
            layer["geometry"] = "connected-grid"
            layer["featureCount"] = (grid["width"] - 1) * (grid["height"] - 1) * 2
    policies = manifest.setdefault("policies", {})
    policies["terrainPolicy"] = "plateau-connected-grid-route-constrained-420m-with-decaying-extrapolation"
    policies["roadVisualPolicy"] = "osm-route-network-projected-on-plateau-terrain"
    policies["buildingPolicy"] = "plateau-footprint-and-height-ground-snapped"
    args.manifest.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"width": grid["width"], "height": grid["height"], "vertices": len(grid["heights"]), "sources": len(sources)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
