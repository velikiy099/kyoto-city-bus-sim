"""Reusable bmesh architectural builders for Toji Temple Pagoda and Gates."""

import math
import bpy
import bmesh
from mathutils import Euler, Matrix, Vector


class MeshCollector:
    """Accumulates labeled architectural geometry into one bmesh per material."""

    def __init__(self, prefix: str, materials: dict):
        self.prefix = prefix
        self.materials = materials
        self.bmeshes: dict[str, bmesh.types.BMesh] = {}

    def bm(self, mat_key: str) -> bmesh.types.BMesh:
        if mat_key not in self.bmeshes:
            bm = bmesh.new()
            bm.loops.layers.uv.verify()
            self.bmeshes[mat_key] = bm
        return self.bmeshes[mat_key]

    def finalize_under(self, root_empty: bpy.types.Object) -> list[bpy.types.Object]:
        created = []
        for mat_key, bm in self.bmeshes.items():
            if len(bm.verts) == 0:
                bm.free()
                continue
            bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
            mesh_name = f"{self.prefix}_{mat_key}"
            me = bpy.data.meshes.new(mesh_name)
            bm.to_mesh(me)
            bm.free()
            me.materials.append(self.materials[mat_key])
            obj = bpy.data.objects.new(mesh_name, me)
            bpy.context.scene.collection.objects.link(obj)
            obj.parent = root_empty
            created.append(obj)
        return created


def _assign_box_uvs(bm: bmesh.types.BMesh, faces, uv_scale: float = 1.0):
    uv_layer = bm.loops.layers.uv.verify()
    inv = 1.0 / max(uv_scale, 1e-4)
    for f in faces:
        n = f.normal
        ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
        for loop in f.loops:
            co = loop.vert.co
            if az >= ax and az >= ay:
                u, v = co.x * inv, co.y * inv
            elif ax >= ay:
                u, v = co.y * inv, co.z * inv
            else:
                u, v = co.x * inv, co.z * inv
            loop[uv_layer].uv = (u, v)


def _transform_verts(verts, mat4: Matrix):
    for v in verts:
        v.co = mat4 @ v.co


def add_box(
    mc: MeshCollector,
    mat_key: str,
    center,
    size,
    rot_euler=(0.0, 0.0, 0.0),
    uv_scale: float = 1.5,
    uv_unit: bool = False,
):
    """Add an oriented box centered at `center` with `(sx, sy, sz)` dimensions."""
    bm = mc.bm(mat_key)
    sx, sy, sz = size
    ret = bmesh.ops.create_cube(bm, size=1.0)
    verts = ret["verts"]
    S = Matrix.Diagonal((sx, sy, sz, 1.0))
    R = Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    T = Matrix.Translation(Vector(center))
    _transform_verts(verts, T @ R @ S)
    bm.normal_update()
    vset = set(verts)
    faces = [f for f in bm.faces if all(v in vset for v in f.verts)]
    if uv_unit:
        uv_layer = bm.loops.layers.uv.verify()
        inv_m = (T @ R @ S).inverted()
        for f in faces:
            local_n = R.inverted() @ f.normal
            ax, ay, az = abs(local_n.x), abs(local_n.y), abs(local_n.z)
            for loop in f.loops:
                lc = inv_m @ loop.vert.co
                if az >= ax and az >= ay:
                    u, v = lc.x + 0.5, lc.y + 0.5
                elif ax >= ay:
                    u, v = lc.y + 0.5, lc.z + 0.5
                else:
                    u, v = lc.x + 0.5, lc.z + 0.5
                loop[uv_layer].uv = (u, v)
    else:
        _assign_box_uvs(bm, faces, uv_scale=uv_scale)
    return faces


def add_box_bounds(mc: MeshCollector, mat_key: str, x0, x1, y0, y1, z0, z1, uv_scale: float = 1.5):
    return add_box(
        mc,
        mat_key,
        ((x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5),
        (abs(x1 - x0), abs(y1 - y0), abs(z1 - z0)),
        uv_scale=uv_scale,
    )


def add_cylinder(
    mc: MeshCollector,
    mat_key: str,
    center,
    radius: float,
    height: float,
    segments: int = 12,
    rot_euler=(0.0, 0.0, 0.0),
    uv_scale: float = 1.5,
    cyl_uvs: bool = False,
):
    bm = mc.bm(mat_key)
    ret = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segments,
        radius1=radius,
        radius2=radius,
        depth=height,
    )
    verts = ret["verts"]
    R = Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    T = Matrix.Translation(Vector(center))
    _transform_verts(verts, T @ R)
    bm.normal_update()
    vset = set(verts)
    faces = [f for f in bm.faces if all(v in vset for v in f.verts)]
    if cyl_uvs:
        uv_layer = bm.loops.layers.uv.verify()
        inv_r = Matrix.Translation(Vector(center)) @ R
        inv_m = inv_r.inverted()
        for f in faces:
            for loop in f.loops:
                local = inv_m @ loop.vert.co
                ang = math.atan2(local.y, local.x) / (2.0 * math.pi) + 0.5
                v_coord = (local.z + height * 0.5) / max(height, 1e-4)
                loop[uv_layer].uv = (ang, v_coord)
    else:
        _assign_box_uvs(bm, faces, uv_scale=uv_scale)
    return faces


def add_frustum(
    mc: MeshCollector,
    mat_key: str,
    center,
    r_bot: float,
    r_top: float,
    height: float,
    segments: int = 12,
    rot_euler=(0.0, 0.0, 0.0),
    uv_scale: float = 1.5,
):
    bm = mc.bm(mat_key)
    ret = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segments,
        radius1=r_bot,
        radius2=r_top,
        depth=height,
    )
    verts = ret["verts"]
    R = Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    T = Matrix.Translation(Vector(center))
    _transform_verts(verts, T @ R)
    bm.normal_update()
    vset = set(verts)
    faces = [f for f in bm.faces if all(v in vset for v in f.verts)]
    _assign_box_uvs(bm, faces, uv_scale=uv_scale)
    return faces


def _add_closed_grid_slab(
    mc: MeshCollector,
    mat_key: str,
    top_pts,
    bot_pts,
    uv_grid,
):
    """Build a watertight manifold slab from two `(nv, nu)` point grids + `(nv, nu)` UV grids."""
    bm = mc.bm(mat_key)
    uv_layer = bm.loops.layers.uv.verify()
    nv = len(top_pts)
    nu = len(top_pts[0])

    top_v = [[bm.verts.new(p) for p in row] for row in top_pts]
    bot_v = [[bm.verts.new(p) for p in row] for row in bot_pts]

    def _make_quad(v0, v1, v2, v3, uv0, uv1, uv2, uv3):
        f = bm.faces.new((v0, v1, v2, v3))
        for loop, uv in zip(f.loops, (uv0, uv1, uv2, uv3)):
            loop[uv_layer].uv = uv
        return f

    for j in range(nv - 1):
        for i in range(nu - 1):
            # Top face (normal upward)
            _make_quad(
                top_v[j][i],
                top_v[j][i + 1],
                top_v[j + 1][i + 1],
                top_v[j + 1][i],
                uv_grid[j][i],
                uv_grid[j][i + 1],
                uv_grid[j + 1][i + 1],
                uv_grid[j + 1][i],
            )
            # Bottom face (reverse winding)
            _make_quad(
                bot_v[j][i],
                bot_v[j + 1][i],
                bot_v[j + 1][i + 1],
                bot_v[j][i + 1],
                uv_grid[j][i],
                uv_grid[j + 1][i],
                uv_grid[j + 1][i + 1],
                uv_grid[j][i + 1],
            )

    # Perimeter walls closing the slab
    for i in range(nu - 1):
        _make_quad(
            top_v[0][i], bot_v[0][i], bot_v[0][i + 1], top_v[0][i + 1],
            uv_grid[0][i], uv_grid[0][i], uv_grid[0][i + 1], uv_grid[0][i + 1],
        )
        _make_quad(
            top_v[nv - 1][i + 1], bot_v[nv - 1][i + 1], bot_v[nv - 1][i], top_v[nv - 1][i],
            uv_grid[nv - 1][i + 1], uv_grid[nv - 1][i + 1], uv_grid[nv - 1][i], uv_grid[nv - 1][i],
        )
    for j in range(nv - 1):
        _make_quad(
            top_v[j + 1][0], bot_v[j + 1][0], bot_v[j][0], top_v[j][0],
            uv_grid[j + 1][0], uv_grid[j + 1][0], uv_grid[j][0], uv_grid[j][0],
        )
        _make_quad(
            top_v[j][nu - 1], bot_v[j][nu - 1], bot_v[j + 1][nu - 1], top_v[j + 1][nu - 1],
            uv_grid[j][nu - 1], uv_grid[j][nu - 1], uv_grid[j + 1][nu - 1], uv_grid[j + 1][nu - 1],
        )


def add_pagoda_roof(
    mc: MeshCollector,
    inner_half: float,
    eave_half: float,
    z_top: float,
    z_eave: float,
    corner_lift: float = 0.52,
    corner_flare: float = 0.28,
    slab_thick: float = 0.16,
    rafter_count_per_side: int = 12,
    add_futaku: bool = True,
):
    """Build a curved 4-sided Edo Kyoto pagoda hongawara roof with hip ridges, onigawara, double rafters, and bronze wind bells."""
    nu = 7
    ns = 5
    tile_u_scale = 1.60
    tile_v_scale = 1.95

    def _eval_quad_pt(s: float, u_norm: float):
        # Watertight along diagonal x = +/- y because r_sq(s, u_norm) depends only on u_norm^2.
        r_sq = inner_half + (eave_half - inner_half) * s + corner_flare * (s ** 1.6) * (u_norm ** 2)
        x = u_norm * r_sq
        y = r_sq
        drop = (z_top - z_eave) * (1.0 - (1.0 - s) ** 1.55)
        lift = corner_lift * (s ** 1.75) * (u_norm ** 2)
        z = z_top - drop + lift
        return x, y, z

    for q in range(4):
        ang = q * (math.pi * 0.5)
        ca, sa = math.cos(ang), math.sin(ang)
        top_pts = []
        bot_pts = []
        uv_grid = []
        for j in range(ns):
            s = j / (ns - 1)
            row_t, row_b, row_uv = [], [], []
            for i in range(nu):
                u_norm = -1.0 + 2.0 * (i / (nu - 1))
                lx, ly, lz = _eval_quad_pt(s, u_norm)
                wx = lx * ca - ly * sa
                wy = lx * sa + ly * ca
                row_t.append(Vector((wx, wy, lz)))
                row_b.append(Vector((wx, wy, lz - slab_thick)))
                row_uv.append((lx / tile_u_scale, 1.0 - (s * (eave_half - inner_half)) / tile_v_scale))
            top_pts.append(row_t)
            bot_pts.append(row_b)
            uv_grid.append(row_uv)
        _add_closed_grid_slab(mc, "RoofTile", top_pts, bot_pts, uv_grid)

        # Curved diagonal hip ridge (隅棟) along u_norm = +1 edge (4 corners)
        pts_hip = []
        for j in range(ns):
            s = j / (ns - 1)
            lx, ly, lz = _eval_quad_pt(s, 1.0)
            wx = lx * ca - ly * sa
            wy = lx * sa + ly * ca
            pts_hip.append(Vector((wx, wy, lz + 0.10)))
        for j in range(ns - 1):
            p0, p1 = pts_hip[j], pts_hip[j + 1]
            mid = (p0 + p1) * 0.5
            seg = p1 - p0
            seg_len = seg.length + 0.08
            yaw = math.atan2(seg.y, seg.x)
            pitch = -math.atan2(seg.z, math.hypot(seg.x, seg.y))
            add_box(mc, "RoofTile", mid, (seg_len, 0.24, 0.22), rot_euler=(0.0, pitch, yaw), uv_scale=1.2)

        # Sculpted Onigawara at corner tip + dark corner fascia & wind bell (風鐸)
        tip = pts_hip[-1]
        tip_dir = (pts_hip[-1] - pts_hip[-2]).normalized()
        yaw_tip = math.atan2(tip_dir.y, tip_dir.x)
        add_box(mc, "RoofTile", tip + Vector((0, 0, 0.14)), (0.34, 0.34, 0.42), rot_euler=(0.0, -0.25, yaw_tip), uv_scale=1.0)
        add_box(mc, "RoofTile", tip + tip_dir * 0.14 + Vector((0, 0, 0.30)), (0.16, 0.36, 0.26), rot_euler=(0.0, -0.35, yaw_tip), uv_scale=1.0)

        # Eave wood fascia (茅負・木負) under outer rim along the side
        eave_pts = [top_pts[-1][i] for i in range(nu)]
        for i in range(nu - 1):
            p0, p1 = eave_pts[i], eave_pts[i + 1]
            mid = (p0 + p1) * 0.5 - Vector((0, 0, slab_thick + 0.05))
            seg = p1 - p0
            yaw = math.atan2(seg.y, seg.x)
            pitch = -math.atan2(seg.z, math.hypot(seg.x, seg.y))
            add_box(mc, "TimberDark", mid, (seg.length + 0.04, 0.18, 0.14), rot_euler=(0.0, pitch, yaw), uv_scale=1.2)

        # Exposed underside rafters (繁垂木) following the concave roof curve without piercing tiles
        for r_idx in range(rafter_count_per_side):
            u_norm = -0.88 + 1.76 * (r_idx / max(rafter_count_per_side - 1, 1))
            s_vals = (0.08, 0.54, 0.98)
            r_pts = []
            for s_v in s_vals:
                lx, ly, lz = _eval_quad_pt(s_v, u_norm)
                r_pts.append(Vector((lx * ca - ly * sa, lx * sa + ly * ca, lz - slab_thick - 0.13)))
            for seg_i in range(len(r_pts) - 1):
                p0, p1 = r_pts[seg_i], r_pts[seg_i + 1]
                seg = p1 - p0
                yaw = math.atan2(seg.y, seg.x)
                pitch = -math.atan2(seg.z, math.hypot(seg.x, seg.y))
                add_box(mc, "TimberDark", (p0 + p1) * 0.5, (seg.length + 0.03, 0.085, 0.095), rot_euler=(0.0, pitch, yaw), uv_scale=1.2)
            # Pale white-painted rafter tip (木口白塗) visible under the eaves edge
            end_seg = r_pts[-1] - r_pts[-2]
            end_yaw = math.atan2(end_seg.y, end_seg.x)
            end_pitch = -math.atan2(end_seg.z, math.hypot(end_seg.x, end_seg.y))
            add_box(mc, "WoodTip", r_pts[-1] - end_seg.normalized() * 0.02, (0.04, 0.082, 0.092), rot_euler=(0.0, end_pitch, end_yaw), uv_scale=0.5)

        if add_futaku:
            # Corner wind bell (風鐸) suspended from beam tip under corner eaves
            lx_c, ly_c, lz_c = _eval_quad_pt(0.93, 0.98)
            cx = lx_c * ca - ly_c * sa
            cy = lx_c * sa + ly_c * ca
            beam_z = lz_c - slab_thick - 0.16
            add_box(mc, "TimberDark", (cx, cy, beam_z), (0.28, 0.14, 0.14), rot_euler=(0.0, 0.0, ang + math.pi * 0.25), uv_scale=0.8)
            add_frustum(mc, "BronzePatina", (cx, cy, beam_z - 0.28), 0.13, 0.08, 0.34, segments=8)
            add_box(mc, "BronzePatina", (cx, cy, beam_z - 0.56), (0.08, 0.02, 0.24), rot_euler=(0.0, 0.0, ang + math.pi * 0.25), uv_scale=0.5)


def add_kirizuma_roof(
    mc: MeshCollector,
    half_len_x: float,
    half_depth_y: float,
    z_eave: float,
    z_ridge: float,
    gable_lift_x: float = 0.28,
    eave_sag_lift_y: float = 0.42,
    slab_thick: float = 0.16,
    rafter_count_per_side: int = 18,
    include_wood_tips: bool = True,
):
    """Build a kirizuma (gabled) hongawara tile roof along X with concave slopes, stacked ridge, onigawara, bargeboards & rafters."""
    nx = 9
    ns = 6
    tile_u_scale = 1.60
    tile_v_scale = 1.95

    def _eval_slope_pt(side_sign: float, s: float, u_x: float):
        # u_x in [-1, 1] along X; s in [0, 1] from ridge (0) to eaves (1)
        x = u_x * half_len_x
        y = side_sign * (s * half_depth_y)
        drop = (z_ridge - z_eave) * (1.0 - (1.0 - s) ** 1.50)
        eave_upturn = eave_sag_lift_y * (s ** 1.65) * 0.35
        gable_upturn = gable_lift_x * (u_x ** 2) * (0.25 + 0.75 * s)
        z = z_ridge - drop + eave_upturn + gable_upturn
        return Vector((x, y, z))

    for side_sign in (-1.0, 1.0):
        top_pts, bot_pts, uv_grid = [], [], []
        for j in range(ns):
            s = j / (ns - 1)
            row_t, row_b, row_uv = [], [], []
            for i in range(nx):
                u_x = -1.0 + 2.0 * (i / (nx - 1))
                p = _eval_slope_pt(side_sign, s, u_x)
                row_t.append(p)
                row_b.append(p - Vector((0, 0, slab_thick)))
                row_uv.append((p.x / tile_u_scale, 1.0 - (s * half_depth_y) / tile_v_scale))
            top_pts.append(row_t)
            bot_pts.append(row_b)
            uv_grid.append(row_uv)
        _add_closed_grid_slab(mc, "RoofTile", top_pts, bot_pts, uv_grid)

        # Eave fascia beam under front & back edge
        for i in range(nx - 1):
            p0 = top_pts[-1][i] - Vector((0, 0, slab_thick + 0.05))
            p1 = top_pts[-1][i + 1] - Vector((0, 0, slab_thick + 0.05))
            seg = p1 - p0
            pitch = -math.atan2(seg.z, math.hypot(seg.x, seg.y))
            add_box(mc, "TimberDark", (p0 + p1) * 0.5, (seg.length + 0.04, 0.20, 0.14), rot_euler=(0.0, pitch, 0.0), uv_scale=1.2)

        # Underside double-tier rafters following concave roof curve in 3 sub-segments (zero poke-through)
        for r_idx in range(rafter_count_per_side):
            u_x = -0.94 + 1.88 * (r_idx / max(rafter_count_per_side - 1, 1))
            s_vals = (0.08, 0.38, 0.68, 0.99)
            r_pts = [_eval_slope_pt(side_sign, s_v, u_x) - Vector((0, 0, slab_thick + 0.13)) for s_v in s_vals]
            for seg_i in range(len(r_pts) - 1):
                p0, p1 = r_pts[seg_i], r_pts[seg_i + 1]
                seg = p1 - p0
                yaw = math.atan2(seg.y, seg.x)
                pitch = -math.atan2(seg.z, math.hypot(seg.x, seg.y))
                add_box(mc, "TimberDark", (p0 + p1) * 0.5, (seg.length + 0.04, 0.09, 0.105), rot_euler=(0.0, pitch, yaw), uv_scale=1.2)
            if include_wood_tips:
                end_seg = r_pts[-1] - r_pts[-2]
                end_yaw = math.atan2(end_seg.y, end_seg.x)
                end_pitch = -math.atan2(end_seg.z, math.hypot(end_seg.x, end_seg.y))
                add_box(mc, "WoodTip", r_pts[-1] - end_seg.normalized() * 0.02, (0.04, 0.086, 0.098), rot_euler=(0.0, end_pitch, end_yaw), uv_scale=0.5)

    # Stacked main ridge (大棟) along X with gentle gable upturn
    for i in range(nx - 1):
        u0 = -1.0 + 2.0 * (i / (nx - 1))
        u1 = -1.0 + 2.0 * ((i + 1) / (nx - 1))
        p0 = _eval_slope_pt(1.0, 0.0, u0)
        p1 = _eval_slope_pt(1.0, 0.0, u1)
        seg = p1 - p0
        pitch = -math.atan2(seg.z, seg.x)
        mid = (p0 + p1) * 0.5
        add_box(mc, "RoofTile", mid + Vector((0, 0, 0.20)), (seg.length + 0.05, 0.54, 0.34), rot_euler=(0.0, pitch, 0.0), uv_scale=1.2)
        add_box(mc, "RoofTile", mid + Vector((0, 0, 0.44)), (seg.length + 0.04, 0.36, 0.18), rot_euler=(0.0, pitch, 0.0), uv_scale=1.2)

    # Sculpted Onigawara at both ridge ends + bargeboards (破風板) & verge ridges (降棟) at +-X
    for x_sign in (-1.0, 1.0):
        rp = _eval_slope_pt(1.0, 0.0, x_sign)
        add_box(mc, "RoofTile", rp + Vector((x_sign * 0.12, 0.0, 0.48)), (0.42, 0.68, 0.88), uv_scale=1.0)
        add_box(mc, "RoofTile", rp + Vector((x_sign * 0.24, 0.0, 0.88)), (0.34, 0.48, 0.36), uv_scale=1.0)

        for side_sign in (-1.0, 1.0):
            for j in range(ns - 1):
                s0 = j / (ns - 1)
                s1 = (j + 1) / (ns - 1)
                q0 = _eval_slope_pt(side_sign, s0, x_sign)
                q1 = _eval_slope_pt(side_sign, s1, x_sign)
                seg = q1 - q0
                yaw = math.atan2(seg.y, seg.x)
                pitch = -math.atan2(seg.z, math.hypot(seg.x, seg.y))
                mid = (q0 + q1) * 0.5
                # Verge ridge (降棟)
                add_box(mc, "RoofTile", mid + Vector((-x_sign * 0.22, 0.0, 0.14)), (seg.length + 0.08, 0.28, 0.24), rot_euler=(0.0, pitch, yaw), uv_scale=1.2)
                # Thick gable bargeboard (破風板) directly underneath outer edge
                add_box(mc, "TimberDark", mid + Vector((-x_sign * 0.06, 0.0, -0.22)), (seg.length + 0.08, 0.16, 0.34), rot_euler=(0.0, pitch, yaw), uv_scale=1.2)
            corner_pt = _eval_slope_pt(side_sign, 1.0, x_sign)
            add_box(mc, "RoofTile", corner_pt + Vector((x_sign * 0.05, side_sign * 0.05, 0.22)), (0.34, 0.34, 0.44), uv_scale=1.0)

    # Return helper closure height evaluator for wall/gable infill fitting
    return _eval_slope_pt


def add_gable_infill(
    mc: MeshCollector,
    mat_key: str,
    x_center: float,
    thickness: float,
    half_y: float,
    z_base: float,
    eval_slope_fn,
    u_x_at_wall: float,
    inset_z: float = 0.24,
    uv_scale: float = 1.6,
):
    """Build a watertight gable infill slab strictly clipped underneath a curved kirizuma roof."""
    bm = mc.bm(mat_key)
    before = set(bm.faces)
    ny = 9
    top_pts = [[], []]
    bot_pts = [[], []]
    uv_grid = [[], []]
    roof_half_d = abs(eval_slope_fn(1.0, 1.0, u_x_at_wall).y)
    for i in range(ny):
        y = -half_y + 2.0 * half_y * (i / (ny - 1))
        s = min(abs(y) / max(roof_half_d, 1e-4), 1.0)
        roof_z = eval_slope_fn(1.0 if y >= 0 else -1.0, s, u_x_at_wall).z - inset_z
        z_top = max(roof_z, z_base + 0.05)
        top_pts[0].append(Vector((x_center - thickness * 0.5, y, z_top)))
        top_pts[1].append(Vector((x_center + thickness * 0.5, y, z_top)))
        bot_pts[0].append(Vector((x_center - thickness * 0.5, y, z_base)))
        bot_pts[1].append(Vector((x_center + thickness * 0.5, y, z_base)))
        uv_grid[0].append((y / uv_scale, z_top / uv_scale))
        uv_grid[1].append((y / uv_scale, z_top / uv_scale))
    _add_closed_grid_slab(mc, mat_key, top_pts, bot_pts, uv_grid)
    bm.normal_update()
    new_faces = [f for f in bm.faces if f not in before]
    _assign_box_uvs(bm, new_faces, uv_scale=uv_scale)


def add_mitesaki_brackets(
    mc: MeshCollector,
    radius_shaft: float,
    z_base: float,
    z_top: float,
    bay_positions_1d,
):
    """Add three-stepped projecting kumimono (三手先組物) around a square pagoda story."""
    span = z_top - z_base
    step_h = span / 3.2
    for q in range(4):
        ang = q * (math.pi * 0.5)
        ca, sa = math.cos(ang), math.sin(ang)
        for bx in bay_positions_1d:
            is_corner = abs(bx) > radius_shaft * 0.85
            for tier in range(3):
                proj = 0.28 + tier * 0.30
                cz = z_base + (tier + 0.5) * step_h
                ly = radius_shaft + proj
                wx = bx * ca - ly * sa
                wy = bx * sa + ly * ca
                arm_w = 0.72 if is_corner else 0.56
                add_box(mc, "TimberDark", (wx, wy, cz), (arm_w, 0.32, step_h * 0.78), rot_euler=(0.0, 0.0, ang), uv_scale=1.0)
                add_box(mc, "TimberDark", (wx, wy, cz - step_h * 0.22), (0.28, 0.36, step_h * 0.45), rot_euler=(0.0, 0.0, ang), uv_scale=0.8)
            # Projecting tail rafter (尾垂木) + pale wood tip (木口白塗)
            tip_ly = radius_shaft + 1.06
            tx = bx * ca - tip_ly * sa
            ty = bx * sa + tip_ly * ca
            add_box(mc, "TimberDark", (tx, ty, z_top - 0.14), (0.18, 0.58, 0.20), rot_euler=(0.0, 0.0, ang), uv_scale=0.8)
            cap_ly = radius_shaft + 1.36
            cx = bx * ca - cap_ly * sa
            cy = bx * sa + cap_ly * ca
            add_box(mc, "WoodTip", (cx, cy, z_top - 0.14), (0.16, 0.05, 0.18), rot_euler=(0.0, 0.0, ang), uv_scale=0.5)


def add_gegyo(mc: MeshCollector, x: float, y: float, z_top: float, width: float = 0.72, height: float = 0.92):
    """Carved wooden gable pendant (懸魚) oriented in YZ plane at +-X gable ends."""
    add_box(mc, "TimberDark", (x, y, z_top - height * 0.36), (0.14, width * 0.52, height * 0.72), uv_scale=0.8)
    add_box(mc, "TimberDark", (x, y, z_top - height * 0.58), (0.12, width, height * 0.34), uv_scale=0.8)
    add_box(mc, "TimberDark", (x, y, z_top - height * 0.85), (0.10, width * 0.38, height * 0.28), uv_scale=0.8)


def add_toji_lantern(mc: MeshCollector, x: float, y: float, z_center: float, radius: float = 0.28, height: float = 0.78):
    """White ribbed cylindrical '東寺' paper lantern with wooden roof hood."""
    # Wooden mounting bracket & tiny gabled hood
    add_box(mc, "TimberDark", (x, y, z_center + height * 0.5 + 0.14), (radius * 2.5, radius * 2.5, 0.08), uv_scale=0.6)
    add_box(mc, "RoofTile", (x - radius * 0.6, y, z_center + height * 0.5 + 0.26), (radius * 1.6, radius * 2.6, 0.07), rot_euler=(0.0, -0.45, 0.0), uv_scale=0.6)
    add_box(mc, "RoofTile", (x + radius * 0.6, y, z_center + height * 0.5 + 0.26), (radius * 1.6, radius * 2.6, 0.07), rot_euler=(0.0, 0.45, 0.0), uv_scale=0.6)
    # Cylindrical paper body (rotated so UV u=0.25 aligns toward -Y front)
    add_cylinder(
        mc,
        "Lantern",
        (x, y, z_center),
        radius=radius,
        height=height,
        segments=16,
        rot_euler=(0.0, 0.0, math.pi),
        cyl_uvs=True,
    )


def add_stone_lantern(mc: MeshCollector, x: float, y: float, z_base: float, scale: float = 1.0):
    """Carved Kyoto granite stone lantern (石灯籠) seated flush on z_base."""
    s = scale
    # Stepped base (基礎)
    add_box(mc, "Granite", (x, y, z_base + 0.14 * s), (1.10 * s, 1.10 * s, 0.28 * s), uv_scale=0.8)
    add_cylinder(mc, "Granite", (x, y, z_base + 0.38 * s), 0.40 * s, 0.20 * s, segments=6, uv_scale=0.8)
    # Tapered shaft (竿)
    add_frustum(mc, "Granite", (x, y, z_base + 0.96 * s), 0.22 * s, 0.18 * s, 0.96 * s, segments=8, uv_scale=0.8)
    # Middle platform (中台)
    add_frustum(mc, "Granite", (x, y, z_base + 1.54 * s), 0.26 * s, 0.42 * s, 0.20 * s, segments=6, uv_scale=0.8)
    # Firebox (火袋)
    add_cylinder(mc, "Granite", (x, y, z_base + 1.82 * s), 0.30 * s, 0.36 * s, segments=6, uv_scale=0.8)
    # Umbrella roof (笠)
    add_frustum(mc, "Granite", (x, y, z_base + 2.13 * s), 0.54 * s, 0.16 * s, 0.26 * s, segments=6, uv_scale=0.8)
    # Jewel finial (宝珠)
    add_frustum(mc, "Granite", (x, y, z_base + 2.34 * s), 0.12 * s, 0.02 * s, 0.18 * s, segments=8, uv_scale=0.5)


def add_rect_hip_skirt(
    mc: MeshCollector,
    hip_hx: float,
    hip_hy: float,
    eave_hx: float,
    eave_hy: float,
    z_top: float,
    z_eave: float,
    corner_lift: float = 0.65,
    corner_flare: float = 0.42,
    slab_thick: float = 0.16,
    rafter_count_x: int = 18,
    rafter_count_y: int = 12,
    add_futaku: bool = True,
    front_cut_half_x: float = 0.0,
):
    """Build a watertight 4-sided rectangular hipped roof skirt with concave sag, corner lift,
    hip ridges, onigawara, segmented rafters, and optional central front-bay cutout (for Kondo mokoshi).
    """
    ns = 6
    tile_u_scale = 1.65
    tile_v_scale = 2.0

    def _eval_face_pt(side_tag: str, s: float, u_norm: float):
        # u_norm in [-1, 1]; corner diagonal at u_norm = +-1 stays exact across faces.
        rx = hip_hx + (eave_hx - hip_hx) * s + corner_flare * (s ** 1.6) * (u_norm ** 2)
        ry = hip_hy + (eave_hy - hip_hy) * s + corner_flare * (s ** 1.6) * (u_norm ** 2)
        drop = (z_top - z_eave) * (1.0 - (1.0 - s) ** 1.55)
        lift = corner_lift * (s ** 1.75) * (u_norm ** 2)
        z = z_top - drop + lift
        if side_tag == "+Y":
            return Vector((u_norm * rx, ry, z)), u_norm * rx
        if side_tag == "-Y":
            return Vector((-u_norm * rx, -ry, z)), -u_norm * rx
        if side_tag == "+X":
            return Vector((rx, -u_norm * ry, z)), -u_norm * ry
        return Vector((-rx, u_norm * ry, z)), u_norm * ry  # "-X"

    def _build_slab_from_eval(side_tag: str, u_list: list[float], r_cnt: int):
        nu = len(u_list)
        top_pts, bot_pts, uv_grid = [], [], []
        slope_dist = eave_hy - hip_hy if "Y" in side_tag else eave_hx - hip_hx
        for j in range(ns):
            s = j / (ns - 1)
            row_t, row_b, row_uv = [], [], []
            for u_n in u_list:
                pt, u_coord = _eval_face_pt(side_tag, s, u_n)
                row_t.append(pt)
                row_b.append(pt - Vector((0, 0, slab_thick)))
                row_uv.append((u_coord / tile_u_scale, 1.0 - (s * slope_dist) / tile_v_scale))
            top_pts.append(row_t)
            bot_pts.append(row_b)
            uv_grid.append(row_uv)
        _add_closed_grid_slab(mc, "RoofTile", top_pts, bot_pts, uv_grid)

        # Eaves fascia beam
        for i in range(nu - 1):
            p0 = top_pts[-1][i] - Vector((0, 0, slab_thick + 0.06))
            p1 = top_pts[-1][i + 1] - Vector((0, 0, slab_thick + 0.06))
            seg = p1 - p0
            yaw = math.atan2(seg.y, seg.x)
            pitch = -math.atan2(seg.z, math.hypot(seg.x, seg.y))
            add_box(mc, "TimberDark", (p0 + p1) * 0.5, (seg.length + 0.04, 0.20, 0.14), rot_euler=(0.0, pitch, yaw), uv_scale=1.2)

        # Segmented underside rafters strictly below tiles
        u0_span, u1_span = u_list[0], u_list[-1]
        for r_idx in range(r_cnt):
            frac = r_idx / max(r_cnt - 1, 1)
            u_r = u0_span * (1.0 - frac) + u1_span * frac
            s_vals = (0.08, 0.38, 0.68, 0.98)
            r_pts = [_eval_face_pt(side_tag, sv, u_r)[0] - Vector((0, 0, slab_thick + 0.13)) for sv in s_vals]
            for seg_i in range(len(r_pts) - 1):
                p0, p1 = r_pts[seg_i], r_pts[seg_i + 1]
                seg = p1 - p0
                yaw = math.atan2(seg.y, seg.x)
                pitch = -math.atan2(seg.z, math.hypot(seg.x, seg.y))
                add_box(mc, "TimberDark", (p0 + p1) * 0.5, (seg.length + 0.03, 0.09, 0.10), rot_euler=(0.0, pitch, yaw), uv_scale=1.2)
            end_seg = r_pts[-1] - r_pts[-2]
            end_yaw = math.atan2(end_seg.y, end_seg.x)
            end_pitch = -math.atan2(end_seg.z, math.hypot(end_seg.x, end_seg.y))
            add_box(mc, "WoodTip", r_pts[-1] - end_seg.normalized() * 0.02, (0.04, 0.086, 0.096), rot_euler=(0.0, end_pitch, end_yaw), uv_scale=0.5)

    for side_tag, r_cnt in (("+Y", rafter_count_x), ("+X", rafter_count_y), ("-X", rafter_count_y)):
        nu_f = 9 if "Y" in side_tag else 7
        u_list = [-1.0 + 2.0 * (i / (nu_f - 1)) for i in range(nu_f)]
        _build_slab_from_eval(side_tag, u_list, r_cnt)

    if front_cut_half_x <= 0.01:
        u_list = [-1.0 + 2.0 * (i / 8.0) for i in range(9)]
        _build_slab_from_eval("-Y", u_list, rafter_count_x)
    else:
        # Build Left (-X) and Right (+X) wings around the elevated central front bay on -Y
        # Convert front_cut_half_x into u_norm cleanly at outer/inner using cut lines clamped at +-front_cut_half_x
        def _build_cut_wing(sign_x: float):
            # sign_x = -1 (left wing: u_norm = +1 corner to cut) or +1 (right wing: -1 corner to cut)
            nu_w = 5
            top_pts, bot_pts, uv_grid = [], [], []
            slope_dist = eave_hy - hip_hy
            for j in range(ns):
                s = j / (ns - 1)
                rx_corner = hip_hx + (eave_hx - hip_hx) * s + corner_flare * (s ** 1.6)
                x_corner = sign_x * rx_corner
                x_cut = sign_x * front_cut_half_x
                row_t, row_b, row_uv = [], [], []
                for i in range(nu_w):
                    t = i / (nu_w - 1)
                    if sign_x < 0:
                        # Left wing runs from x_corner (u_norm=+1 on -Y) -> x_cut
                        x_val = x_corner * (1.0 - t) + x_cut * t
                    else:
                        # Right wing runs from x_cut -> x_corner (u_norm=-1 on -Y)
                        x_val = x_cut * (1.0 - t) + x_corner * t
                    u_eq = min(max(abs(x_val) / max(hip_hx + (eave_hx - hip_hx) * s, 1e-4), 0.0), 1.0)
                    ry = hip_hy + (eave_hy - hip_hy) * s + corner_flare * (s ** 1.6) * (u_eq ** 2)
                    drop = (z_top - z_eave) * (1.0 - (1.0 - s) ** 1.55)
                    lift = corner_lift * (s ** 1.75) * (u_eq ** 2)
                    z_val = z_top - drop + lift
                    row_t.append(Vector((x_val, -ry, z_val)))
                    row_b.append(Vector((x_val, -ry, z_val - slab_thick)))
                    row_uv.append((x_val / tile_u_scale, 1.0 - (s * slope_dist) / tile_v_scale))
                top_pts.append(row_t)
                bot_pts.append(row_b)
                uv_grid.append(row_uv)
            _add_closed_grid_slab(mc, "RoofTile", top_pts, bot_pts, uv_grid)
            # Wing rafters & fascia
            for i in range(nu_w - 1):
                p0 = top_pts[-1][i] - Vector((0, 0, slab_thick + 0.06))
                p1 = top_pts[-1][i + 1] - Vector((0, 0, slab_thick + 0.06))
                seg = p1 - p0
                pitch = -math.atan2(seg.z, math.hypot(seg.x, seg.y))
                add_box(mc, "TimberDark", (p0 + p1) * 0.5, (seg.length + 0.04, 0.20, 0.14), rot_euler=(0.0, pitch, 0.0), uv_scale=1.2)
            # Cut-edge tile barge / onigawara trim at x = sign_x * front_cut_half_x
            edge_idx = -1 if sign_x < 0 else 0
            for j in range(ns - 1):
                p0, p1 = top_pts[j][edge_idx], top_pts[j + 1][edge_idx]
                seg = p1 - p0
                pitch = -math.atan2(seg.z, math.hypot(seg.x, seg.y))
                yaw = math.atan2(seg.y, seg.x)
                add_box(mc, "RoofTile", (p0 + p1) * 0.5 + Vector((0, 0, 0.11)), (seg.length + 0.05, 0.22, 0.20), rot_euler=(0.0, pitch, yaw), uv_scale=1.0)
            tip_cut = top_pts[-1][edge_idx]
            add_box(mc, "RoofTile", tip_cut + Vector((0, -0.06, 0.24)), (0.28, 0.28, 0.38), uv_scale=1.0)
            # Wing rafters cleanly below tiles
            sub_cnt = max(4, rafter_count_x // 3)
            for r_idx in range(sub_cnt):
                t = r_idx / (sub_cnt - 1)
                p_pts = []
                for j in (0, 2, 4, ns - 1):
                    p_pts.append(top_pts[j][0] * (1.0 - t) + top_pts[j][-1] * t - Vector((0, 0, slab_thick + 0.13)))
                for seg_i in range(len(p_pts) - 1):
                    p0, p1 = p_pts[seg_i], p_pts[seg_i + 1]
                    seg = p1 - p0
                    yaw = math.atan2(seg.y, seg.x)
                    pitch = -math.atan2(seg.z, math.hypot(seg.x, seg.y))
                    add_box(mc, "TimberDark", (p0 + p1) * 0.5, (seg.length + 0.03, 0.09, 0.10), rot_euler=(0.0, pitch, yaw), uv_scale=1.2)
                end_seg = p_pts[-1] - p_pts[-2]
                add_box(mc, "WoodTip", p_pts[-1] - end_seg.normalized() * 0.02, (0.04, 0.086, 0.096), rot_euler=(0.0, -math.atan2(end_seg.z, math.hypot(end_seg.x, end_seg.y)), math.atan2(end_seg.y, end_seg.x)), uv_scale=0.5)

        _build_cut_wing(-1.0)
        _build_cut_wing(1.0)

    # 4 curved diagonal hip ridges (隅棟), corner onigawara, and bronze wind bells (風鐸)
    for side_tag in ("+Y", "+X", "-Y", "-X"):
        pts_hip = [_eval_face_pt(side_tag, j / (ns - 1), 1.0)[0] + Vector((0, 0, 0.11)) for j in range(ns)]
        for j in range(ns - 1):
            p0, p1 = pts_hip[j], pts_hip[j + 1]
            seg = p1 - p0
            yaw = math.atan2(seg.y, seg.x)
            pitch = -math.atan2(seg.z, math.hypot(seg.x, seg.y))
            add_box(mc, "RoofTile", (p0 + p1) * 0.5, (seg.length + 0.08, 0.26, 0.24), rot_euler=(0.0, pitch, yaw), uv_scale=1.2)
        tip = pts_hip[-1]
        tip_dir = (pts_hip[-1] - pts_hip[-2]).normalized()
        yaw_tip = math.atan2(tip_dir.y, tip_dir.x)
        add_box(mc, "RoofTile", tip + Vector((0, 0, 0.16)), (0.38, 0.38, 0.48), rot_euler=(0.0, -0.25, yaw_tip), uv_scale=1.0)
        add_box(mc, "RoofTile", tip + tip_dir * 0.16 + Vector((0, 0, 0.34)), (0.18, 0.38, 0.28), rot_euler=(0.0, -0.35, yaw_tip), uv_scale=1.0)

        if add_futaku:
            bell_pt = _eval_face_pt(side_tag, 0.93, 0.98)[0]
            bell_z = bell_pt.z - slab_thick - 0.16
            add_frustum(mc, "BronzePatina", (bell_pt.x, bell_pt.y, bell_z - 0.30), 0.15, 0.09, 0.38, segments=8)
            add_box(mc, "BronzePatina", (bell_pt.x, bell_pt.y, bell_z - 0.60), (0.09, 0.025, 0.26), rot_euler=(0.0, 0.0, yaw_tip), uv_scale=0.5)


def add_irimoya_roof(
    mc: MeshCollector,
    eave_hx: float,
    eave_hy: float,
    hip_hx: float,
    hip_hy: float,
    z_eave: float,
    z_hip_top: float,
    z_ridge: float,
    corner_lift: float = 0.72,
    corner_flare: float = 0.45,
):
    """Build a monumental Kyoto irimoya (hip-and-gable) hongawara roof with gegyo + rokuyo ornaments."""
    # Lower 4-sided sweeping hipped skirt
    add_rect_hip_skirt(
        mc,
        hip_hx=hip_hx,
        hip_hy=hip_hy,
        eave_hx=eave_hx,
        eave_hy=eave_hy,
        z_top=z_hip_top,
        z_eave=z_eave,
        corner_lift=corner_lift,
        corner_flare=corner_flare,
        slab_thick=0.18,
        rafter_count_x=20,
        rafter_count_y=12,
        add_futaku=True,
    )

    # Upper kirizuma gable crown sitting over the hipped skirt
    crown_hx = hip_hx + 0.55
    crown_hy = hip_hy + 0.30
    eval_crown = add_kirizuma_roof(
        mc,
        half_len_x=crown_hx,
        half_depth_y=crown_hy,
        z_eave=z_hip_top - 0.10,
        z_ridge=z_ridge,
        gable_lift_x=0.35,
        eave_sag_lift_y=0.38,
        slab_thick=0.18,
        rafter_count_per_side=16,
        include_wood_tips=True,
    )

    # East & West gable end timber walls, carved gegyo pendants & bright circular rokuyo bosses
    for x_sign in (-1.0, 1.0):
        gx = x_sign * (hip_hx - 0.85)
        add_gable_infill(
            mc,
            "TimberDark",
            x_center=gx,
            thickness=0.28,
            half_y=hip_hy * 0.92,
            z_base=z_hip_top - 0.25,
            eval_slope_fn=eval_crown,
            u_x_at_wall=x_sign * ((hip_hx - 0.85) / crown_hx),
            inset_z=0.32,
            uv_scale=1.5,
        )
        apex_pt = eval_crown(1.0, 0.0, x_sign)
        add_gegyo(mc, x_sign * (crown_hx - 0.16), 0.0, apex_pt.z - 0.18, width=1.05, height=1.45)
        # Bright off-white/silver circular rokuyo boss on the gegyo (step_56_shot_3)
        add_cylinder(
            mc,
            "WoodTip",
            (x_sign * (crown_hx - 0.06), 0.0, apex_pt.z - 0.68),
            0.22,
            0.08,
            segments=10,
            rot_euler=(0.0, math.pi * 0.5, 0.0),
            uv_scale=0.5,
        )

