import { Box3, Matrix4, Triangle, Vector3 } from "three";
import { orientedBoxesOverlap } from "./traffic/dynamics.js";

const CELL = 32;
const BLOCK_INDICES = 96 * 3;

// Spatially index the actual solids. One instanced draw call can contain trees along
// the entire route, and one PLATEAU draw call can contain thousands of buildings.
export function createCollisionWorld() {
  const cells = new Map();
  const moving = new Set();
  const blockCache = new WeakMap();
  const worldFromBus = new Matrix4(), busFromWorld = new Matrix4(), busFromMesh = new Matrix4();
  const meshFromBus = new Matrix4();
  const box = new Box3(), worldBox = new Box3(), blockBox = new Box3();
  const tri = new Triangle();
  const point = new Vector3();
  let visit = 0;

  function index(entry) {
    const { min, max } = entry.bounds;
    if (entry.bounds.isEmpty()) return;
    for (let x = Math.floor(min.x / CELL); x <= Math.floor(max.x / CELL); x++) {
      for (let z = Math.floor(min.z / CELL); z <= Math.floor(max.z / CELL); z++) {
        const key = x + "," + z;
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push(entry);
      }
    }
  }

  function addPrism(footprint, baseY, topY) {
    const bounds = new Box3();
    for (const [x, z] of footprint) bounds.expandByPoint(point.set(x, baseY, z));
    bounds.max.y = topY;
    index({ bounds, footprint });
  }

  // Mesh-local bounds and triangle blocks are shared by clones and instances.
  function addStaticObject(root) {
    root.updateWorldMatrix(true, true);
    const instance = new Matrix4();
    root.traverseVisible(mesh => {
      if (!mesh.isMesh || mesh.userData.driveSurface) return;
      const geometry = mesh.geometry;
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      const count = mesh.isInstancedMesh ? mesh.count : 1;
      for (let i = 0; i < count; i++) {
        const matrix = mesh.matrixWorld.clone();
        if (mesh.isInstancedMesh) {
          mesh.getMatrixAt(i, instance);
          matrix.multiply(instance);
        }
        index({ geometry, matrix, bounds: geometry.boundingBox.clone().applyMatrix4(matrix) });
      }
    });
  }

  function addMovingBox(object, dimensions) {
    const entry = { object, dimensions };
    moving.add(entry);
    return () => moving.delete(entry);
  }

  // A prism touches the rectangular bus footprint if any outline segment enters
  // it, or if the entire bus is inside the polygon. This also handles concavities.
  function prismHit(footprint, bus) {
    const c = Math.cos(bus.heading), s = Math.sin(bus.heading);
    let inside = false;
    const [px, pz] = footprint[footprint.length - 1];
    let ax = (px - bus.x) * c - (pz - bus.z) * s;
    let az = (px - bus.x) * s + (pz - bus.z) * c;
    for (const [x, z] of footprint) {
      const bx = (x - bus.x) * c - (z - bus.z) * s;
      const bz = (x - bus.x) * s + (z - bus.z) * c;
      const dx = bx - ax, dz = bz - az;
      if (Math.abs(ax + bx) <= 2 * bus.halfWidth + Math.abs(dx) &&
          Math.abs(az + bz) <= 2 * bus.halfLength + Math.abs(dz) &&
          Math.abs(ax * bz - az * bx) <= bus.halfWidth * Math.abs(dz) + bus.halfLength * Math.abs(dx)) return true;
      if ((az > 0) !== (bz > 0) && ax - az * dx / dz > 0) inside = !inside;
      ax = bx;
      az = bz;
    }
    return inside;
  }

  function geometryBlocks(geometry) {
    if (blockCache.has(geometry)) return blockCache.get(geometry);
    const pos = geometry.attributes.position;
    const indices = geometry.index;
    const end = indices?.count ?? pos.count;
    const blocks = [];
    for (let from = 0; from < end; from += BLOCK_INDICES) {
      const to = Math.min(from + BLOCK_INDICES, end);
      const bounds = new Box3();
      for (let i = from; i < to; i++) {
        bounds.expandByPoint(point.fromBufferAttribute(pos, indices ? indices.getX(i) : i));
      }
      blocks.push({ from, to, bounds });
    }
    blockCache.set(geometry, blocks);
    return blocks;
  }

  function meshHit(entry) {
    const { geometry, matrix } = entry;
    busFromMesh.multiplyMatrices(busFromWorld, matrix);
    // A bus placed wholly inside a box touches none of its surface triangles.
    if (geometry.type === "BoxGeometry") {
      meshFromBus.copy(busFromMesh).invert();
      if (geometry.boundingBox.containsPoint(point.setFromMatrixPosition(meshFromBus))) return true;
    }
    const pos = geometry.attributes.position;
    const indices = geometry.index;
    const vertex = (v, i) => v.fromBufferAttribute(pos, indices ? indices.getX(i) : i).applyMatrix4(busFromMesh);
    for (const block of geometryBlocks(geometry)) {
      if (!box.intersectsBox(blockBox.copy(block.bounds).applyMatrix4(busFromMesh))) continue;
      for (let i = block.from; i + 2 < block.to; i += 3) {
        vertex(tri.a, i);
        vertex(tri.b, i + 1);
        vertex(tri.c, i + 2);
        if (box.intersectsTriangle(tri)) return true;
      }
    }
    return false;
  }

  function intersects(bus) {
    worldFromBus.makeRotationY(bus.heading).setPosition(bus.x, bus.y, bus.z);
    busFromWorld.copy(worldFromBus).invert();
    box.max.set(bus.halfWidth, bus.height / 2, bus.halfLength);
    box.min.copy(box.max).negate();
    worldBox.copy(box).applyMatrix4(worldFromBus);
    visit++;
    for (let x = Math.floor(worldBox.min.x / CELL); x <= Math.floor(worldBox.max.x / CELL); x++) {
      for (let z = Math.floor(worldBox.min.z / CELL); z <= Math.floor(worldBox.max.z / CELL); z++) {
        const bucket = cells.get(x + "," + z);
        if (!bucket) continue;
        for (const entry of bucket) {
          if (entry.visit === visit) continue;
          entry.visit = visit;
          if (!entry.bounds.intersectsBox(worldBox)) continue;
          if (entry.footprint ? prismHit(entry.footprint, bus) : meshHit(entry)) return true;
        }
      }
    }
    for (const { object, dimensions } of moving) {
      object.updateWorldMatrix(true, false);
      const m = object.matrixWorld.elements;
      const height = dimensions.height * Math.hypot(m[4], m[5], m[6]);
      const other = {
        x: m[12], y: m[13] + height / 2, z: m[14], height,
        heading: Math.atan2(m[8], m[10]),
        halfWidth: dimensions.halfWidth * Math.hypot(m[0], m[1], m[2]),
        halfLength: dimensions.halfLength * Math.hypot(m[8], m[9], m[10]),
      };
      if (orientedBoxesOverlap(bus, other)) return true;
    }
    return false;
  }

  return { addPrism, addStaticObject, addMovingBox, intersects };
}
