"""Modular 3D props for Kyoto central median strips (`public/models/median-props.glb`).

All 9 templates are rooted at (0, 0, 0), grounded strictly at z = 0.0 (`min_y_up == 0.0`),
with road-forward facing Blender `-Y` (Three.js `+Z`) and across-road width along `X`.
"""

import math
import random
import bpy
import bmesh
from mathutils import Euler, Matrix, Vector

PROP_NAMES = [
    "MedianLightBrownDual",
    "MedianLightSilverDual",
    "MedianFenceBrown",
    "MedianGuardrailSilver",
    "MedianHedge",
    "MedianDelineatorOrange",
    "MedianDelineatorGreen",
    "MedianNoseZebra",
    "MedianSignKeepLeft",
]


class _PropCollector:
    def __init__(self, prefix: str, materials: dict):
        self.prefix = prefix
        self.materials = materials
        self.bmeshes: dict[str, bmesh.types.BMesh] = {}

    def bm(self, key: str) -> bmesh.types.BMesh:
        if key not in self.bmeshes:
            bm = bmesh.new()
            bm.loops.layers.uv.verify()
            self.bmeshes[key] = bm
        return self.bmeshes[key]

    def finalize_under(self, root: bpy.types.Object):
        for key, bm in self.bmeshes.items():
            if len(bm.verts) == 0:
                bm.free()
                continue
            bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
            name = f"{self.prefix}_{key}"
            me = bpy.data.meshes.new(name)
            bm.to_mesh(me)
            bm.free()
            me.materials.append(self.materials[key])
            obj = bpy.data.objects.new(name, me)
            bpy.context.scene.collection.objects.link(obj)
            obj.parent = root


def _box_uvs(bm, faces, scale: float = 1.0, uv_unit: bool = False, inv_m=None, R=None):
    uv_layer = bm.loops.layers.uv.verify()
    if uv_unit and inv_m is not None and R is not None:
        r_inv = R.inverted()
        for f in faces:
            ln = r_inv @ f.normal
            ax, ay, az = abs(ln.x), abs(ln.y), abs(ln.z)
            for lp in f.loops:
                lc = inv_m @ lp.vert.co
                if az >= ax and az >= ay:
                    lp[uv_layer].uv = (lc.x + 0.5, lc.y + 0.5)
                elif ax >= ay:
                    lp[uv_layer].uv = (lc.y + 0.5, lc.z + 0.5)
                else:
                    lp[uv_layer].uv = (lc.x + 0.5, lc.z + 0.5)
        return
    inv = 1.0 / max(scale, 1e-4)
    for f in faces:
        n = f.normal
        ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
        for lp in f.loops:
            co = lp.vert.co
            if az >= ax and az >= ay:
                lp[uv_layer].uv = (co.x * inv, co.y * inv)
            elif ax >= ay:
                lp[uv_layer].uv = (co.y * inv, co.z * inv)
            else:
                lp[uv_layer].uv = (co.x * inv, co.z * inv)


def _add_box(mc: _PropCollector, key: str, center, size, rot_euler=(0.0, 0.0, 0.0), uv_unit: bool = False):
    bm = mc.bm(key)
    ret = bmesh.ops.create_cube(bm, size=1.0)
    verts = ret["verts"]
    S = Matrix.Diagonal((size[0], size[1], size[2], 1.0))
    R = Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    T = Matrix.Translation(Vector(center))
    M = T @ R @ S
    for v in verts:
        v.co = M @ v.co
    bm.normal_update()
    vset = set(verts)
    faces = [f for f in bm.faces if all(v in vset for v in f.verts)]
    _box_uvs(bm, faces, uv_unit=uv_unit, inv_m=M.inverted(), R=R)


def _add_cyl(mc: _PropCollector, key: str, center, r1: float, r2: float, height: float, segs: int = 10, rot_euler=(0.0, 0.0, 0.0), cyl_uvs: bool = False):
    bm = mc.bm(key)
    ret = bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=segs, radius1=r1, radius2=r2, depth=height)
    verts = ret["verts"]
    R = Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    T = Matrix.Translation(Vector(center))
    M = T @ R
    for v in verts:
        v.co = M @ v.co
    bm.normal_update()
    vset = set(verts)
    faces = [f for f in bm.faces if all(v in vset for v in f.verts)]
    if cyl_uvs:
        uv_layer = bm.loops.layers.uv.verify()
        inv_m = M.inverted()
        for f in faces:
            for lp in f.loops:
                lc = inv_m @ lp.vert.co
                ang = math.atan2(lc.y, lc.x) / (2.0 * math.pi) + 0.5
                v_c = (lc.z + height * 0.5) / max(height, 1e-4)
                lp[uv_layer].uv = (ang, v_c)
    else:
        _box_uvs(bm, faces)


def _build_dual_streetlight(name: str, metal_key: str, pole_h: float, arm_span: float, materials: dict) -> bpy.types.Object:
    """Kyoto tapered dual-arm steel median streetlight with curved arms & LED luminaires."""
    root = bpy.data.objects.new(name, None)
    bpy.context.scene.collection.objects.link(root)
    mc = _PropCollector(name, materials)

    # Bolted steel base flange + tapered shaft
    _add_box(mc, metal_key, (0.0, 0.0, 0.04), (0.34, 0.34, 0.08))
    _add_cyl(mc, metal_key, (0.0, 0.0, 0.08 + (pole_h - 0.55) * 0.5), 0.11, 0.065, pole_h - 0.55, segs=10)
    _add_cyl(mc, metal_key, (0.0, 0.0, pole_h - 0.42), 0.072, 0.055, 0.16, segs=10)

    # Curved twin arms reaching +-arm_span*0.5 along X
    half_s = arm_span * 0.5
    for sx in (-1.0, 1.0):
        pts = [
            Vector((0.0, 0.0, pole_h - 0.45)),
            Vector((sx * half_s * 0.38, 0.0, pole_h - 0.12)),
            Vector((sx * half_s * 0.78, 0.0, pole_h + 0.06)),
            Vector((sx * half_s, 0.0, pole_h + 0.08)),
        ]
        for i in range(len(pts) - 1):
            p0, p1 = pts[i], pts[i + 1]
            seg = p1 - p0
            pitch = -math.atan2(seg.z, abs(seg.x)) * sx
            _add_cyl(mc, metal_key, (p0 + p1) * 0.5, 0.045 - i * 0.005, 0.040 - i * 0.005, seg.length + 0.04, segs=8, rot_euler=(0.0, math.pi * 0.5 + pitch, 0.0))

        # Sleek flat LED luminaire head + bright glowing underside diffuser
        hx = sx * (half_s + 0.16)
        hz = pole_h + 0.08
        _add_box(mc, metal_key, (hx, 0.0, hz + 0.04), (0.56, 0.28, 0.08))
        _add_box(mc, "LampGlow", (hx, 0.0, hz - 0.01), (0.44, 0.20, 0.03))

    mc.finalize_under(root)
    return root


def _build_fence_brown(materials: dict) -> bpy.types.Object:
    """2.0m Kyoto dark-brown pedestrian median guardrail fence (y in [-1..+1])."""
    root = bpy.data.objects.new("MedianFenceBrown", None)
    bpy.context.scene.collection.objects.link(root)
    mc = _PropCollector("MedianFenceBrown", materials)

    # End posts (grounded flush at 0.0)
    for py in (-0.96, 0.96):
        _add_box(mc, "MetalBrown", (0.0, py, 0.44), (0.065, 0.065, 0.88))
        _add_box(mc, "MetalBrown", (0.0, py, 0.89), (0.075, 0.075, 0.03))

    # Top & lower horizontal rails + vertical picket spindles
    _add_box(mc, "MetalBrown", (0.0, 0.0, 0.83), (0.055, 2.00, 0.05))
    _add_box(mc, "MetalBrown", (0.0, 0.0, 0.16), (0.045, 2.00, 0.04))
    for k in range(9):
        vy = -0.80 + k * 0.20
        _add_box(mc, "MetalBrown", (0.0, vy, 0.495), (0.026, 0.026, 0.67))

    mc.finalize_under(root)
    return root


def _build_guardrail_silver(materials: dict) -> bpy.types.Object:
    """2.0m galvanized silver steel double-sided highway W-beam guardrail (Route 1)."""
    root = bpy.data.objects.new("MedianGuardrailSilver", None)
    bpy.context.scene.collection.objects.link(root)
    mc = _PropCollector("MedianGuardrailSilver", materials)

    # Grounded central steel posts & blockout brackets
    for py in (-0.96, 0.96):
        _add_box(mc, "MetalSilver", (0.0, py, 0.39), (0.10, 0.10, 0.78))
        _add_box(mc, "MetalSilver", (0.0, py, 0.60), (0.28, 0.08, 0.26))
        _add_box(mc, "ReflectAmber", (0.0, py, 0.795), (0.06, 0.06, 0.035))

    # Double-sided W-beam profile (3 corrugated horizontal ribs on each side x = +-0.15)
    for sx in (-1.0, 1.0):
        _add_box(mc, "MetalSilver", (sx * 0.16, 0.0, 0.69), (0.04, 2.02, 0.07))
        _add_box(mc, "MetalSilver", (sx * 0.13, 0.0, 0.60), (0.04, 2.02, 0.10))
        _add_box(mc, "MetalSilver", (sx * 0.16, 0.0, 0.51), (0.04, 2.02, 0.07))

    mc.finalize_under(root)
    return root


def _build_hedge(materials: dict) -> bpy.types.Object:
    """2.0m x 1.20m x 0.62m chamfered Kyoto box-trimmed evergreen hedge block."""
    root = bpy.data.objects.new("MedianHedge", None)
    bpy.context.scene.collection.objects.link(root)
    mc = _PropCollector("MedianHedge", materials)

    bm = mc.bm("Hedge")
    # Build subdivided box then chamfer top/side edges + add gentle organic leaf-surface wobble
    ret = bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.scale(bm, vec=(1.20, 2.04, 0.62), verts=ret["verts"])
    bmesh.ops.translate(bm, vec=(0.0, 0.0, 0.31), verts=ret["verts"])
    bmesh.ops.subdivide_edges(bm, edges=list(bm.edges), cuts=2, use_grid_fill=True)

    # Chamfer outer upper shoulders slightly and add subtle deterministic organic irregularity
    rng = random.Random(4242)
    for v in bm.verts:
        if v.co.z > 0.50:
            # Slight rounded crown & shoulder taper
            ax = abs(v.co.x) / 0.60
            ay = abs(v.co.y) / 1.02
            v.co.z -= 0.06 * (ax ** 2)
            v.co.x *= 0.92
            v.co.z += rng.uniform(-0.025, 0.025)
        elif v.co.z > 0.05:
            v.co.x += rng.uniform(-0.02, 0.02)
            v.co.z += rng.uniform(-0.015, 0.015)
        v.co.z = max(0.0, v.co.z)

    bm.normal_update()
    _box_uvs(bm, list(bm.faces), scale=1.2)
    mc.finalize_under(root)
    return root


def _build_delineator(name: str, color_key: str, height: float, radius: float, materials: dict) -> bpy.types.Object:
    """Flexible traffic delineator post with two crisp white reflective collar bands."""
    root = bpy.data.objects.new(name, None)
    bpy.context.scene.collection.objects.link(root)
    mc = _PropCollector(name, materials)

    _add_cyl(mc, color_key, (0.0, 0.0, 0.02), radius * 2.1, radius * 1.9, 0.04, segs=10)
    _add_cyl(mc, color_key, (0.0, 0.0, 0.04 + (height - 0.04) * 0.5), radius, radius * 0.85, height - 0.04, segs=10)
    for bz in (height * 0.68, height * 0.84):
        _add_cyl(mc, "ReflectWhite", (0.0, 0.0, bz), radius * 0.94, radius * 0.92, 0.06, segs=10)

    mc.finalize_under(root)
    return root


def _build_nose_zebra(materials: dict) -> bpy.types.Object:
    """1.05m yellow-and-black diagonal hazard-striped nose bollard with amber cap."""
    root = bpy.data.objects.new("MedianNoseZebra", None)
    bpy.context.scene.collection.objects.link(root)
    mc = _PropCollector("MedianNoseZebra", materials)

    _add_cyl(mc, "MetalSilver", (0.0, 0.0, 0.03), 0.105, 0.095, 0.06, segs=10)
    _add_cyl(mc, "Zebra", (0.0, 0.0, 0.52), 0.072, 0.070, 0.92, segs=12, cyl_uvs=True)
    _add_cyl(mc, "ReflectAmber", (0.0, 0.0, 1.015), 0.068, 0.045, 0.07, segs=10)

    mc.finalize_under(root)
    return root


def _build_sign_keep_left(materials: dict) -> bpy.types.Object:
    """2.15m median nose pole with front-facing (-Y) circular blue keep-left arrow sign & chevron plate."""
    root = bpy.data.objects.new("MedianSignKeepLeft", None)
    bpy.context.scene.collection.objects.link(root)
    mc = _PropCollector("MedianSignKeepLeft", materials)

    # Grounded steel base & pole
    _add_cyl(mc, "MetalSilver", (0.0, 0.0, 0.02), 0.085, 0.085, 0.04, segs=10)
    _add_cyl(mc, "MetalSilver", (0.0, 0.0, 1.075), 0.034, 0.034, 2.07, segs=10)

    # Silver backing disc at z = 1.80m
    _add_cyl(mc, "MetalSilver", (0.0, -0.042, 1.80), 0.305, 0.305, 0.022, segs=20, rot_euler=(math.pi * 0.5, 0.0, 0.0))

    # Front KeepLeftSign disc with explicit planar UVs facing -Y (driver looking toward +Y sees keep-left arrow ↙)
    bm = mc.bm("KeepLeftSign")
    ret = bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=20, radius1=0.298, radius2=0.298, depth=0.012)
    verts = ret["verts"]
    R = Euler((math.pi * 0.5, 0.0, 0.0), "XYZ").to_matrix().to_4x4()
    T = Matrix.Translation(Vector((0.0, -0.056, 1.80)))
    M = T @ R
    for v in verts:
        v.co = M @ v.co
    bm.normal_update()
    uv_layer = bm.loops.layers.uv.verify()
    vset = set(verts)
    for f in bm.faces:
        if all(v in vset for v in f.verts):
            for lp in f.loops:
                u = 0.5 + (lp.vert.co.x / 0.596)
                v_c = 0.5 + ((lp.vert.co.z - 1.80) / 0.596)
                lp[uv_layer].uv = (u, v_c)

    # Lower black-and-yellow chevron plate facing -Y at z = 1.02m
    _add_box(mc, "MetalSilver", (0.0, -0.040, 1.02), (0.23, 0.015, 0.35))
    _add_box(mc, "ChevronPlate", (0.0, -0.052, 1.02), (0.22, 0.010, 0.34), uv_unit=True)

    mc.finalize_under(root)
    return root


def build_all_median_props(materials: dict) -> list[bpy.types.Object]:
    """Build all 9 median prop templates centered at (0, 0, 0)."""
    return [
        _build_dual_streetlight("MedianLightBrownDual", "MetalBrown", pole_h=8.2, arm_span=3.2, materials=materials),
        _build_dual_streetlight("MedianLightSilverDual", "MetalSilver", pole_h=8.5, arm_span=3.4, materials=materials),
        _build_fence_brown(materials),
        _build_guardrail_silver(materials),
        _build_hedge(materials),
        _build_delineator("MedianDelineatorOrange", "OrangePost", height=0.82, radius=0.045, materials=materials),
        _build_delineator("MedianDelineatorGreen", "GreenPost", height=0.80, radius=0.042, materials=materials),
        _build_nose_zebra(materials),
        _build_sign_keep_left(materials),
    ]
