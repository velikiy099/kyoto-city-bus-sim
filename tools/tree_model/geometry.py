"""Procedural Kyoto tree and shrub mesh builders (branching trunks + cupped leaf-card crowns)."""

import math
import random
from dataclasses import dataclass

import bpy
import bmesh
from mathutils import Euler, Matrix, Vector


@dataclass(frozen=True)
class SpeciesSpec:
    name: str
    kind: str  # keyaki | kusunoki | ginkgo | cedar | shrub
    bark_mat: str
    foliage_mat: str
    height: float
    crown_radius: float
    seed: int


TREE_SPECS = (
    SpeciesSpec("TreeKeyaki", "keyaki", "TreeBarkBroadleaf", "TreeFoliageKeyaki", 7.2, 3.1, 1101),
    SpeciesSpec("TreeKusunoki", "kusunoki", "TreeBarkBroadleaf", "TreeFoliageKusunoki", 6.5, 3.0, 2202),
    SpeciesSpec("TreeGinkgo", "ginkgo", "TreeBarkBroadleaf", "TreeFoliageGinkgo", 7.8, 2.2, 3303),
    SpeciesSpec("TreeCedar", "cedar", "TreeBarkConifer", "TreeFoliageCedar", 8.4, 2.1, 4404),
    SpeciesSpec("Shrub", "shrub", "TreeBarkBroadleaf", "TreeFoliageShrub", 1.15, 1.2, 5505),
)


def _ortho_basis(tangent: Vector) -> tuple[Vector, Vector]:
    up = Vector((1.0, 0.0, 0.0)) if abs(tangent.z) > 0.92 else Vector((0.0, 0.0, 1.0))
    u = tangent.cross(up).normalized()
    v = tangent.cross(u).normalized()
    return u, v


def _add_tube(bm: bmesh.types.BMesh, uv_layer, nodes: list[tuple[Vector, float]], sides: int, cap_top: bool = True):
    """Append a tapered tube along `nodes = [(pos, radius), ...]` with cylindrical UVs."""
    rings = []
    arc_len = 0.0
    v_coords = []
    for idx, (pos, radius) in enumerate(nodes):
        if idx > 0:
            arc_len += (pos - nodes[idx - 1][0]).length
        if idx == 0:
            tan = (nodes[1][0] - pos).normalized()
        elif idx == len(nodes) - 1:
            tan = (pos - nodes[idx - 1][0]).normalized()
        else:
            tan = (nodes[idx + 1][0] - nodes[idx - 1][0]).normalized()
        u_axis, v_axis = _ortho_basis(tan)
        ring = []
        for s in range(sides):
            ang = (s / sides) * math.tau
            offset = (u_axis * math.cos(ang) + v_axis * math.sin(ang)) * radius
            ring.append(bm.verts.new(pos + offset))
        rings.append(ring)
        v_coords.append(arc_len * 0.65)

    for i in range(len(rings) - 1):
        r0, r1 = rings[i], rings[i + 1]
        v0, v1 = v_coords[i], v_coords[i + 1]
        for s in range(sides):
            sn = (s + 1) % sides
            u0 = s / sides
            u1 = (s + 1) / sides
            f = bm.faces.new((r0[s], r0[sn], r1[sn], r1[s]))
            f.loops[0][uv_layer].uv = (u0, v0)
            f.loops[1][uv_layer].uv = (u1, v0)
            f.loops[2][uv_layer].uv = (u1, v1)
            f.loops[3][uv_layer].uv = (u0, v1)

    if cap_top and len(rings) >= 2:
        top_pos = nodes[-1][0] + (nodes[-1][0] - nodes[-2][0]).normalized() * 0.04
        tip = bm.verts.new(top_pos)
        r_last = rings[-1]
        v_end = v_coords[-1] + 0.05
        for s in range(sides):
            sn = (s + 1) % sides
            f = bm.faces.new((r_last[s], r_last[sn], tip))
            f.loops[0][uv_layer].uv = (s / sides, v_coords[-1])
            f.loops[1][uv_layer].uv = ((s + 1) / sides, v_coords[-1])
            f.loops[2][uv_layer].uv = ((s + 0.5) / sides, v_end)


def build_branch_mesh(name: str, branches: list[tuple[list[tuple[Vector, float]], int]], bark_mat) -> bpy.types.Object:
    """Create a Blender mesh object containing all trunk and limb tubes."""
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    for nodes, sides in branches:
        _add_tube(bm, uv_layer, nodes, sides=sides, cap_top=True)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)

    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    for poly in me.polygons:
        poly.use_smooth = True
    me.materials.append(bark_mat)

    obj = bpy.data.objects.new(name, me)
    bpy.context.collection.objects.link(obj)
    return obj


def _add_cupped_card(
    bm: bmesh.types.BMesh,
    uv_layer,
    center: Vector,
    rot_mat: Matrix,
    width: float,
    height: float,
    cup_depth: float,
    twist: float,
):
    """Add a 2x2 quad foliage card (9 verts, 4 quads = 8 tris) cupped slightly in local -Y."""
    grid = []
    for iy in range(3):
        v = iy / 2.0
        row = []
        for ix in range(3):
            u = ix / 2.0
            lx = (u - 0.5) * width
            lz = (v - 0.5) * height
            # Gentle dish curve + slight edge droop so cards look botanical from every angle.
            du = (u - 0.5) * 2.0
            dv = (v - 0.5) * 2.0
            arch = cup_depth * (1.0 - 0.65 * du * du - 0.55 * dv * dv)
            arch += twist * du * dv
            world_p = center + rot_mat @ Vector((lx, arch, lz))
            row.append((bm.verts.new(world_p), (u, v)))
        grid.append(row)

    for iy in range(2):
        for ix in range(2):
            v00, uv00 = grid[iy][ix]
            v10, uv10 = grid[iy][ix + 1]
            v11, uv11 = grid[iy + 1][ix + 1]
            v01, uv01 = grid[iy + 1][ix]
            f = bm.faces.new((v00, v10, v11, v01))
            f.loops[0][uv_layer].uv = uv00
            f.loops[1][uv_layer].uv = uv10
            f.loops[2][uv_layer].uv = uv11
            f.loops[3][uv_layer].uv = uv01


def build_foliage_mesh(
    name: str,
    cards: list[tuple[Vector, Euler, float, float, float, float]],
    crown_center: Vector,
    foliage_mat,
    radial_weight: float = 0.72,
) -> bpy.types.Object:
    """Create a foliage card canopy mesh with outward-blended spherical vertex normals."""
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    for center, euler, w, h, cup, twist in cards:
        _add_cupped_card(bm, uv_layer, center, euler.to_matrix(), w, h, cup, twist)

    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    for poly in me.polygons:
        poly.use_smooth = True

    up = Vector((0.0, 0.0, 1.0))
    up_weight = 1.0 - radial_weight
    v_normals = []
    for v in me.vertices:
        d = v.co - crown_center
        if d.length < 1e-4:
            d = Vector((0.0, 0.0, 1.0))
        else:
            # Slightly flatten vertical radial weighting so dome sides stay evenly lit.
            d = Vector((d.x, d.y, d.z * 0.85)).normalized()
        n = (d * radial_weight + up * up_weight).normalized()
        v_normals.append(n)
    me.normals_split_custom_set_from_vertices(v_normals)
    me.materials.append(foliage_mat)

    obj = bpy.data.objects.new(name, me)
    bpy.context.collection.objects.link(obj)
    return obj


def _scatter_card_cluster(
    cards: list,
    center: Vector,
    rng: random.Random,
    count: int,
    spread_xy: float,
    spread_z: float,
    size_range: tuple[float, float],
    pitch_bias: float = 0.0,
    droop_bias: float = 0.0,
):
    """Place multiple intersecting angled cupped cards around a branch tip."""
    for idx in range(count):
        ang = (idx / max(1, count)) * math.tau + rng.uniform(-0.45, 0.45)
        rad = rng.uniform(0.08, 1.0) * spread_xy
        pos = center + Vector((
            math.cos(ang) * rad,
            math.sin(ang) * rad,
            rng.uniform(-spread_z, spread_z),
        ))
        w = rng.uniform(size_range[0], size_range[1])
        h = w * rng.uniform(0.88, 1.12)
        pitch = math.radians(rng.uniform(-42.0, 42.0)) + pitch_bias + droop_bias * (rad / max(spread_xy, 0.1))
        roll = math.radians(rng.uniform(-24.0, 24.0))
        yaw = ang + rng.uniform(-0.7, 0.7)
        euler = Euler((pitch, roll, yaw), "XYZ")
        cup = w * rng.uniform(0.11, 0.18) * (-1.0 if idx % 2 else 1.0)
        twist = w * rng.uniform(-0.07, 0.07)
        cards.append((pos, euler, w, h, cup, twist))


def _build_keyaki(spec: SpeciesSpec, mats: dict) -> tuple[bpy.types.Object, bpy.types.Object]:
    """Vase-shaped Kyoto zelkova (~7.2 m tall) with sweeping ascending limbs and airy domed crown."""
    rng = random.Random(spec.seed)
    trunk = [
        (Vector((0.0, 0.0, -0.18)), 0.36),
        (Vector((0.0, 0.0, 0.05)), 0.25),
        (Vector((0.03, -0.02, 1.15)), 0.19),
        (Vector((0.07, 0.02, 2.35)), 0.16),
        (Vector((0.02, 0.04, 3.35)), 0.13),
    ]
    branches = [(trunk, 7)]
    crown_center = Vector((0.0, 0.0, 4.9))
    cards = []

    top_base = trunk[-1][0]
    limb_specs = [
        (0.15, 3.05, 6.4),
        (1.40, 2.85, 6.2),
        (2.68, 3.00, 6.5),
        (3.95, 2.75, 6.1),
        (5.18, 2.90, 6.3),
    ]
    for i, (ang, reach, tip_z) in enumerate(limb_specs):
        ang += rng.uniform(-0.15, 0.15)
        dir_xy = Vector((math.cos(ang), math.sin(ang), 0.0))
        p0 = trunk[3][0].lerp(top_base, 0.55 + (i % 2) * 0.4)
        p1 = p0 + dir_xy * (reach * 0.44) + Vector((0.0, 0.0, (tip_z - p0.z) * 0.48))
        p2 = p0 + dir_xy * (reach * 0.85) + Vector((0.0, 0.0, tip_z - p0.z))
        branches.append(([(p0, 0.115), (p1, 0.075), (p2, 0.038)], 4))
        _scatter_card_cluster(cards, p2, rng, count=7, spread_xy=1.05, spread_z=0.58, size_range=(1.75, 2.25), pitch_bias=0.18)

        # Secondary outer fork stub & cluster.
        sub_ang = ang + (0.48 if i % 2 == 0 else -0.48)
        sub_dir = Vector((math.cos(sub_ang), math.sin(sub_ang), 0.0))
        sp2 = p1 + sub_dir * 1.15 + Vector((0.0, 0.0, 0.72))
        branches.append(([(p1, 0.062), (sp2, 0.028)], 4))
        _scatter_card_cluster(cards, sp2, rng, count=4, spread_xy=0.72, spread_z=0.45, size_range=(1.55, 2.0), pitch_bias=0.28)

    # Upper central dome cluster.
    _scatter_card_cluster(cards, Vector((0.0, 0.0, 6.45)), rng, count=5, spread_xy=0.95, spread_z=0.42, size_range=(1.8, 2.25), pitch_bias=0.35)
    # 5*7 + 5*4 + 5 = 60 cards (480 tris) + trunk/limbs (~160 tris) ~= 640 tris total.
    trunk_obj = build_branch_mesh(f"{spec.name}_Trunk", branches, mats[spec.bark_mat])
    foliage_obj = build_foliage_mesh(f"{spec.name}_Foliage", cards, crown_center, mats[spec.foliage_mat])
    return trunk_obj, foliage_obj


def _build_kusunoki(spec: SpeciesSpec, mats: dict) -> tuple[bpy.types.Object, bpy.types.Object]:
    """Wide dense evergreen camphor dome (~6.5 m tall) common along Kyoto temples & boulevards."""
    rng = random.Random(spec.seed)
    trunk = [
        (Vector((0.0, 0.0, -0.18)), 0.42),
        (Vector((0.0, 0.0, 0.08)), 0.30),
        (Vector((-0.04, 0.03, 1.15)), 0.24),
        (Vector((0.02, -0.02, 2.25)), 0.19),
    ]
    branches = [(trunk, 7)]
    crown_center = Vector((0.0, 0.0, 4.25))
    cards = []

    top_base = trunk[-1][0]
    for i in range(5):
        ang = (i / 5.0) * math.tau + rng.uniform(-0.18, 0.18)
        dir_xy = Vector((math.cos(ang), math.sin(ang), 0.0))
        reach = rng.uniform(2.35, 2.75)
        tip_z = rng.uniform(4.55, 5.25)
        p0 = trunk[2][0].lerp(top_base, 0.45 + (i % 2) * 0.5)
        p1 = p0 + dir_xy * (reach * 0.48) + Vector((0.0, 0.0, (tip_z - p0.z) * 0.52))
        p2 = p0 + dir_xy * reach + Vector((0.0, 0.0, tip_z - p0.z))
        branches.append(([(p0, 0.135), (p1, 0.082), (p2, 0.042)], 4))
        _scatter_card_cluster(cards, p2, rng, count=8, spread_xy=1.05, spread_z=0.65, size_range=(1.75, 2.25), droop_bias=-0.22)

    # Lower skirt & rich rounded top dome layers.
    for i in range(4):
        ang = (i / 4.0) * math.tau + 0.35
        pos = Vector((math.cos(ang) * 1.45, math.sin(ang) * 1.45, 5.35 + rng.uniform(-0.2, 0.25)))
        _scatter_card_cluster(cards, pos, rng, count=4, spread_xy=0.75, spread_z=0.45, size_range=(1.65, 2.1), pitch_bias=0.25)
    _scatter_card_cluster(cards, Vector((0.0, 0.0, 5.65)), rng, count=6, spread_xy=0.95, spread_z=0.45, size_range=(1.75, 2.2), pitch_bias=0.32)

    # 5*8 + 4*4 + 6 = 62 cards (496 tris) + trunk (~140 tris) ~= 636 tris.
    trunk_obj = build_branch_mesh(f"{spec.name}_Trunk", branches, mats[spec.bark_mat])
    foliage_obj = build_foliage_mesh(f"{spec.name}_Foliage", cards, crown_center, mats[spec.foliage_mat])
    return trunk_obj, foliage_obj


def _build_ginkgo(spec: SpeciesSpec, mats: dict) -> tuple[bpy.types.Object, bpy.types.Object]:
    """Upright pyramidal avenue ginkgo (~7.8 m tall) with tiered ascending boughs."""
    rng = random.Random(spec.seed)
    trunk = [
        (Vector((0.0, 0.0, -0.18)), 0.30),
        (Vector((0.0, 0.0, 0.06)), 0.21),
        (Vector((-0.02, 0.02, 1.55)), 0.16),
        (Vector((0.02, -0.02, 3.05)), 0.13),
        (Vector((0.01, 0.02, 4.60)), 0.10),
        (Vector((0.0, 0.0, 6.20)), 0.065),
        (Vector((0.0, 0.0, 7.15)), 0.032),
    ]
    branches = [(trunk, 6)]
    crown_center = Vector((0.0, 0.0, 4.95))
    cards = []

    tiers = [
        (2.85, 1.45, 0.65, 2, 6),
        (4.15, 1.32, 0.78, 2, 6),
        (5.45, 1.05, 0.90, 2, 5),
    ]
    for tier_idx, (base_z, reach, rise, limb_n, cards_per_limb) in enumerate(tiers):
        for k in range(limb_n):
            ang = tier_idx * 1.15 + (k / limb_n) * math.tau + rng.uniform(-0.22, 0.22)
            dir_xy = Vector((math.cos(ang), math.sin(ang), 0.0))
            p0 = Vector((0.0, 0.0, base_z))
            p1 = p0 + dir_xy * (reach * 0.55) + Vector((0.0, 0.0, rise * 0.45))
            p2 = p0 + dir_xy * reach + Vector((0.0, 0.0, rise))
            branches.append(([(p0, 0.082), (p1, 0.052), (p2, 0.028)], 4))
            _scatter_card_cluster(cards, p2, rng, count=cards_per_limb, spread_xy=0.78, spread_z=0.55, size_range=(1.45, 1.9), pitch_bias=0.22)

    # Central mid-crown fill & apex tuft.
    _scatter_card_cluster(cards, Vector((0.0, 0.0, 4.95)), rng, count=8, spread_xy=0.95, spread_z=0.75, size_range=(1.45, 1.85), pitch_bias=0.18)
    _scatter_card_cluster(cards, Vector((0.0, 0.0, 6.85)), rng, count=12, spread_xy=0.82, spread_z=0.68, size_range=(1.35, 1.8), pitch_bias=0.35)
    # 2*6 + 2*6 + 2*5 + 8 + 12 = 54 cards (432 tris) + trunk/limbs (~170 tris) ~= 602 tris.
    trunk_obj = build_branch_mesh(f"{spec.name}_Trunk", branches, mats[spec.bark_mat])
    foliage_obj = build_foliage_mesh(f"{spec.name}_Foliage", cards, crown_center, mats[spec.foliage_mat])
    return trunk_obj, foliage_obj


def _build_cedar(spec: SpeciesSpec, mats: dict) -> tuple[bpy.types.Object, bpy.types.Object]:
    """Tall Japanese cedar/hinoki (~8.4 m tall) with straight reddish trunk & layered coniferous tiers."""
    rng = random.Random(spec.seed)
    trunk = [
        (Vector((0.0, 0.0, -0.18)), 0.30),
        (Vector((0.0, 0.0, 0.08)), 0.21),
        (Vector((0.01, -0.01, 1.60)), 0.165),
        (Vector((-0.01, 0.01, 3.20)), 0.135),
        (Vector((0.01, 0.0, 4.80)), 0.105),
        (Vector((0.0, 0.0, 6.40)), 0.070),
        (Vector((0.0, 0.0, 7.65)), 0.032),
    ]
    branches = [(trunk, 6)]
    crown_center = Vector((0.0, 0.0, 5.25))
    cards = []

    tiers = [
        (2.90, 1.32, 0.22, 2, 6),
        (4.25, 1.12, 0.25, 2, 5),
        (5.55, 0.88, 0.28, 2, 5),
    ]
    for tier_idx, (base_z, reach, rise, limb_n, cards_per_limb) in enumerate(tiers):
        for k in range(limb_n):
            ang = tier_idx * 1.35 + (k / limb_n) * math.tau + rng.uniform(-0.2, 0.2)
            dir_xy = Vector((math.cos(ang), math.sin(ang), 0.0))
            p0 = Vector((0.0, 0.0, base_z))
            p1 = p0 + dir_xy * (reach * 0.55) + Vector((0.0, 0.0, rise * 0.4))
            p2 = p0 + dir_xy * reach + Vector((0.0, 0.0, rise))
            branches.append(([(p0, 0.068), (p1, 0.044), (p2, 0.022)], 4))
            _scatter_card_cluster(cards, p2, rng, count=cards_per_limb, spread_xy=0.66, spread_z=0.52, size_range=(1.4, 1.85), droop_bias=-0.30)

    # Central conical boughs + upper spire tiers so the trunk integrates naturally.
    _scatter_card_cluster(cards, Vector((0.0, 0.0, 3.95)), rng, count=6, spread_xy=0.95, spread_z=0.70, size_range=(1.45, 1.85), droop_bias=-0.28)
    _scatter_card_cluster(cards, Vector((0.0, 0.0, 5.45)), rng, count=6, spread_xy=0.80, spread_z=0.65, size_range=(1.35, 1.75), droop_bias=-0.25)
    _scatter_card_cluster(cards, Vector((0.0, 0.0, 6.75)), rng, count=8, spread_xy=0.68, spread_z=0.60, size_range=(1.25, 1.65), droop_bias=-0.20)
    _scatter_card_cluster(cards, Vector((0.0, 0.0, 7.65)), rng, count=6, spread_xy=0.42, spread_z=0.48, size_range=(1.0, 1.35), pitch_bias=0.25)
    # 12 + 10 + 10 + 6 + 6 + 8 + 6 = 58 cards (464 tris) + trunk/limbs (~170 tris) ~= 634 tris.
    trunk_obj = build_branch_mesh(f"{spec.name}_Trunk", branches, mats[spec.bark_mat])
    foliage_obj = build_foliage_mesh(f"{spec.name}_Foliage", cards, crown_center, mats[spec.foliage_mat])
    return trunk_obj, foliage_obj


def _build_shrub(spec: SpeciesSpec, mats: dict) -> tuple[bpy.types.Object, bpy.types.Object]:
    """Low wide multi-mound leafy Kyoto roadside/riverbank shrub (~1.15 m tall, ~2.4 m wide)."""
    rng = random.Random(spec.seed)
    mound_centers = [
        (Vector((0.0, 0.0, 0.52)), 0.72, 0.42),
        (Vector((0.55, 0.25, 0.44)), 0.55, 0.34),
        (Vector((-0.58, 0.22, 0.42)), 0.52, 0.34),
        (Vector((0.18, -0.52, 0.40)), 0.52, 0.32),
        (Vector((-0.25, -0.45, 0.38)), 0.48, 0.30),
    ]
    branches = []
    cards = []
    for idx, (mc, spread_xy, spread_z) in enumerate(mound_centers):
        base = Vector((mc.x * 0.45, mc.y * 0.45, -0.14))
        mid = Vector((mc.x * 0.75, mc.y * 0.75, mc.z * 0.55))
        if idx < 4:
            branches.append(([(base, 0.055), (mid, 0.036), (mc, 0.020)], 4))
        n_cards = 8 if idx == 0 else 5
        _scatter_card_cluster(cards, mc, rng, count=n_cards, spread_xy=spread_xy, spread_z=spread_z, size_range=(0.82, 1.12), pitch_bias=0.15)

    # 4 stems * 2 seg * 4 sides ~= 64 tris + 28 cards * 8 = 224 tris -> ~288 tris total.
    trunk_obj = build_branch_mesh(f"{spec.name}_Trunk", branches, mats[spec.bark_mat])
    foliage_obj = build_foliage_mesh(f"{spec.name}_Foliage", cards, Vector((0.0, 0.0, 0.38)), mats[spec.foliage_mat], radial_weight=0.76)
    return trunk_obj, foliage_obj


_BUILDERS = {
    "keyaki": _build_keyaki,
    "kusunoki": _build_kusunoki,
    "ginkgo": _build_ginkgo,
    "cedar": _build_cedar,
    "shrub": _build_shrub,
}


def build_all_trees(mats: dict) -> list[bpy.types.Object]:
    """Build all 4 tree species and Shrub parented under named Empty roots at origin."""
    roots = []
    for spec in TREE_SPECS:
        root = bpy.data.objects.new(spec.name, None)
        root.empty_display_type = "PLAIN_AXES"
        root.empty_display_size = 0.5
        root.location = (0.0, 0.0, 0.0)
        bpy.context.collection.objects.link(root)

        trunk_obj, foliage_obj = _BUILDERS[spec.kind](spec, mats)
        trunk_obj.parent = root
        foliage_obj.parent = root
        roots.append(root)
    return roots
