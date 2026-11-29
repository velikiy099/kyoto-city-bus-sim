"""Build modular Toji Temple Tsukijibei Five-Stripe Earthen Walls (築地塀・五本定規筋).

All 4 templates are rooted at (0, 0, 0), exterior street face on Blender `-Y` (Three.js `+Z`),
courtyard face on `+Y` (Three.js `-Z`), and include a 0.35m buried granite footing (z = -0.35..0.0)
so perimeter walls never float over slight terrain grade variations.
"""

import math
import bpy
from .geometry import MeshCollector, add_box, add_box_bounds, add_frustum


def _add_wall_roof_segment(mc: MeshCollector, x0: float, x1: float, half_d: float = 0.88, z_eave: float = 2.92, z_ridge: float = 3.74):
    """Add symmetrical concave double-pitched hongawara coping roof along X in [x0, x1]."""
    cx = (x0 + x1) * 0.5
    seg_len = abs(x1 - x0)
    ang = math.atan2(z_ridge - z_eave, half_d)
    slope_w = math.hypot(half_d, z_ridge - z_eave)

    # Dark horizontal timber wall plate + double eaves rafters strictly below tiles
    add_box_bounds(mc, "TimberDark", x0, x1, -0.42, 0.42, z_eave - 0.14, z_eave + 0.04, uv_scale=1.2)
    rafter_n = max(2, int(round(seg_len / 0.8)))
    for k in range(rafter_n):
        rx = x0 + 0.35 + (seg_len - 0.70) * (k / max(rafter_n - 1, 1)) if rafter_n > 1 else cx
        for s_y in (-1.0, 1.0):
            add_box(
                mc,
                "TimberDark",
                (rx, s_y * half_d * 0.52, (z_eave + z_ridge) * 0.5 - 0.11),
                (0.08, slope_w * 0.94, 0.09),
                rot_euler=(-s_y * ang, 0.0, 0.0),
                uv_scale=1.0,
            )

    # Pitched tile coping slabs & stacked main ridge (大棟)
    for s_y in (-1.0, 1.0):
        add_box(
            mc,
            "RoofTile",
            (cx, s_y * half_d * 0.50, (z_eave + z_ridge) * 0.5),
            (seg_len, slope_w + 0.06, 0.13),
            rot_euler=(-s_y * ang, 0.0, 0.0),
            uv_scale=1.5,
        )
    add_box(mc, "RoofTile", (cx, 0.0, z_ridge + 0.11), (seg_len, 0.36, 0.22), uv_scale=1.2)
    add_box(mc, "RoofTile", (cx, 0.0, z_ridge + 0.25), (seg_len, 0.24, 0.10), uv_scale=1.2)


def _add_wall_bay_core(mc: MeshCollector, with_buttress: bool):
    """Populate a 4.0m wide Tsukijibei wall bay x in [-2.0, +2.0] with 5-stripe plaster & coping roof."""
    # Buried granite plinth footing (z = -0.35 .. +0.46)
    add_box_bounds(mc, "Granite", -2.0, 2.0, -0.52, 0.52, -0.35, 0.46, uv_scale=1.4)

    # Stepped/battered 5-stripe earthen plaster core (total thickness ~0.82m, z = 0.45 .. 2.92)
    # Using uv_unit=True ensures the 5 white horizontal stripes stay crisp along the full bay height.
    add_box(mc, "TsukijiWall", (0.0, 0.0, 1.685), (3.88, 0.80, 2.47), uv_unit=True)

    # Dark vertical timber bay post at x = -2.0 (shared boundary between bays)
    add_box_bounds(mc, "TimberDark", -2.10, -1.90, -0.45, 0.45, -0.05, 2.95, uv_scale=1.4)

    _add_wall_roof_segment(mc, -2.0, 2.0)

    if with_buttress:
        # Angled dark wooden buttress strut (控柱) on exterior street face (-Y), matching step_129.png
        add_box(mc, "Granite", (-2.0, -0.92, -0.08), (0.34, 0.44, 0.54), uv_scale=0.8)
        p0_y, p0_z = -0.94, 0.12
        p1_y, p1_z = -0.42, 2.75
        dy, dz = p1_y - p0_y, p1_z - p0_z
        b_len = math.hypot(dy, dz)
        ang = math.atan2(dy, dz)  # tilts from (-Y, bottom) toward (+Y, top)
        add_box(
            mc,
            "TimberDark",
            (-2.0, (p0_y + p1_y) * 0.5, (p0_z + p1_z) * 0.5),
            (0.15, 0.15, b_len),
            rot_euler=(-ang, 0.0, 0.0),
            uv_scale=1.2,
        )


def build_wall_bay(materials: dict) -> bpy.types.Object:
    """4.0m modular Tsukijibei wall bay without buttress (south & west/north perimeter)."""
    root = bpy.data.objects.new("TojiWallBay", None)
    bpy.context.scene.collection.objects.link(root)
    mc = MeshCollector("TojiWallBay", materials)
    _add_wall_bay_core(mc, with_buttress=False)
    mc.finalize_under(root)
    return root


def build_wall_bay_buttress(materials: dict) -> bpy.types.Object:
    """4.0m modular Tsukijibei wall bay WITH Omiya-dori angled exterior buttress strut."""
    root = bpy.data.objects.new("TojiWallBayButtress", None)
    bpy.context.scene.collection.objects.link(root)
    mc = MeshCollector("TojiWallBayButtress", materials)
    _add_wall_bay_core(mc, with_buttress=True)
    mc.finalize_under(root)
    return root


def build_wall_corner(materials: dict) -> bpy.types.Object:
    """90-degree mitered L-corner piece extending +1.0m along Three.js +X and +Z (Blender +X and -Y).

    At ry = 0 this forms the NW corner (exterior street faces at -X and +Y in Blender,
    i.e. West & North). Rotating by pi/2 gives SW, pi gives SE, -pi/2 gives NE.
    """
    root = bpy.data.objects.new("TojiWallCorner", None)
    bpy.context.scene.collection.objects.link(root)
    mc = MeshCollector("TojiWallCorner", materials)

    # Granite base L-block
    add_box_bounds(mc, "Granite", -0.52, 1.00, -0.52, 0.52, -0.35, 0.46, uv_scale=1.4)
    add_box_bounds(mc, "Granite", -0.52, 0.52, -1.00, 0.52, -0.35, 0.46, uv_scale=1.4)

    # 5-stripe earthen wall L-arms
    add_box(mc, "TsukijiWall", (0.28, 0.0, 1.685), (1.44, 0.80, 2.47), uv_unit=True)
    add_box(mc, "TsukijiWall", (0.0, -0.28, 1.685), (0.80, 1.44, 2.47), uv_unit=True)

    # Corner dark timber post + mitered outer corners
    add_box_bounds(mc, "TimberDark", -0.45, -0.25, 0.25, 0.45, -0.05, 2.95, uv_scale=1.4)

    # Arm X coping roof (x in [0.0..1.0]) + Arm -Y coping roof (y in [-1.0..0.0]) + miter hip cap
    _add_wall_roof_segment(mc, 0.0, 1.0)
    # Build Arm -Y roof cleanly by rotating a 1.0m segment + corner hip cap
    half_d = 0.88
    z_eave, z_ridge = 2.92, 3.74
    ang = math.atan2(z_ridge - z_eave, half_d)
    slope_w = math.hypot(half_d, z_ridge - z_eave)

    add_box_bounds(mc, "TimberDark", -0.42, 0.42, -1.00, 0.42, z_eave - 0.14, z_eave + 0.04, uv_scale=1.2)
    for s_x in (-1.0, 1.0):
        add_box(
            mc,
            "RoofTile",
            (s_x * half_d * 0.50, -0.50, (z_eave + z_ridge) * 0.5),
            (slope_w + 0.06, 1.00, 0.13),
            rot_euler=(0.0, s_x * ang, 0.0),
            uv_scale=1.5,
        )
    add_box(mc, "RoofTile", (0.0, -0.50, z_ridge + 0.11), (0.36, 1.00, 0.22), uv_scale=1.2)
    add_box(mc, "RoofTile", (0.0, -0.50, z_ridge + 0.25), (0.24, 1.00, 0.10), uv_scale=1.2)

    # Exact 4-sided square pyramidal hip cap at (0, 0) seamlessly matching both +-0.88m pitched roofs
    hip_r = half_d * math.sqrt(2.0) + 0.06
    add_frustum(
        mc,
        "RoofTile",
        (0.0, 0.0, (z_eave + z_ridge) * 0.5 + 0.02),
        hip_r,
        0.18,
        (z_ridge - z_eave) + 0.14,
        segments=4,
        rot_euler=(0.0, 0.0, math.pi * 0.25),
        uv_scale=1.4,
    )
    # Corner hip ridge (隅棟) descending cleanly from apex (0,0) toward outer corner (-half_d, +half_d)
    p_peak = (0.0, 0.0, z_ridge + 0.14)
    p_corner = (-half_d * 0.92, half_d * 0.92, z_eave + 0.12)
    dx_h = p_corner[0] - p_peak[0]
    dy_h = p_corner[1] - p_peak[1]
    dz_h = p_corner[2] - p_peak[2]
    hip_len = math.sqrt(dx_h * dx_h + dy_h * dy_h + dz_h * dz_h) + 0.08
    hip_yaw = math.atan2(dy_h, dx_h)
    hip_pitch = -math.atan2(dz_h, math.hypot(dx_h, dy_h))
    add_box(
        mc,
        "RoofTile",
        ((p_peak[0] + p_corner[0]) * 0.5, (p_peak[1] + p_corner[1]) * 0.5, (p_peak[2] + p_corner[2]) * 0.5),
        (hip_len, 0.24, 0.22),
        rot_euler=(0.0, hip_pitch, hip_yaw),
        uv_scale=1.2,
    )
    add_box(mc, "RoofTile", (-half_d * 0.92, half_d * 0.92, z_eave + 0.20), (0.30, 0.30, 0.36), rot_euler=(0.0, 0.0, -math.pi * 0.25), uv_scale=1.0)
    add_box(mc, "RoofTile", (0.0, 0.0, z_ridge + 0.18), (0.44, 0.44, 0.32), uv_scale=1.0)

    mc.finalize_under(root)
    return root


def build_wall_end(materials: dict) -> bpy.types.Object:
    """Clean gable termination cap with end timber post, bargeboard, and ridge onigawara at x = 0."""
    root = bpy.data.objects.new("TojiWallEnd", None)
    bpy.context.scene.collection.objects.link(root)
    mc = MeshCollector("TojiWallEnd", materials)

    # Granite end block + dark timber end post + tapered plaster gable infill (clipped below bargeboards)
    add_box_bounds(mc, "Granite", -0.14, 0.14, -0.54, 0.54, -0.35, 0.46, uv_scale=1.2)
    add_box_bounds(mc, "TimberDark", -0.11, 0.11, -0.45, 0.45, -0.05, 2.95, uv_scale=1.2)
    add_box(mc, "Plaster", (0.0, 0.0, 3.06), (0.12, 0.54, 0.28), uv_scale=1.2)
    add_box(mc, "Plaster", (0.0, 0.0, 3.28), (0.12, 0.26, 0.22), uv_scale=1.2)

    # Gable bargeboards + ridge onigawara cap
    half_d = 0.88
    z_eave, z_ridge = 2.92, 3.74
    ang = math.atan2(z_ridge - z_eave, half_d)
    slope_w = math.hypot(half_d, z_ridge - z_eave)
    for s_y in (-1.0, 1.0):
        add_box(
            mc,
            "TimberDark",
            (0.0, s_y * half_d * 0.50, (z_eave + z_ridge) * 0.5 - 0.06),
            (0.16, slope_w + 0.08, 0.22),
            rot_euler=(-s_y * ang, 0.0, 0.0),
            uv_scale=1.2,
        )
    add_box(mc, "RoofTile", (0.0, 0.0, z_ridge + 0.22), (0.26, 0.44, 0.48), uv_scale=1.0)

    mc.finalize_under(root)
    return root


def build_all_walls(materials: dict) -> list[bpy.types.Object]:
    """Build all four modular Tsukijibei wall assets centered at (0, 0, 0)."""
    return [
        build_wall_bay(materials),
        build_wall_bay_buttress(materials),
        build_wall_corner(materials),
        build_wall_end(materials),
    ]
