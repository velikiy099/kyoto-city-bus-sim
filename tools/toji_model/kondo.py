"""Build the National Treasure Toji Kondo / Golden Hall (国宝 教王護国寺金堂, 1603)."""

import math
import bpy
from .geometry import (
    MeshCollector,
    add_box,
    add_box_bounds,
    add_cylinder,
    add_irimoya_roof,
    add_kirizuma_roof,
    add_rect_hip_skirt,
)


def build_kondo(materials: dict) -> bpy.types.Object:
    """Build Toji Kondo (TojiKondo) at (0, 0, 0), south front at -Y, grounded flush at z = 0.0."""
    root = bpy.data.objects.new("TojiKondo", None)
    bpy.context.scene.collection.objects.link(root)
    mc = MeshCollector("TojiKondo", materials)

    # 1. Cut granite podium (基壇: 38.0m x 24.0m, z = 0.00..1.45m)
    podium_h = 1.45
    add_box_bounds(mc, "Granite", -19.0, 19.0, -12.0, 12.0, 0.0, podium_h - 0.14, uv_scale=2.2)
    add_box_bounds(mc, "Granite", -19.2, 19.2, -12.2, 12.2, podium_h - 0.14, podium_h, uv_scale=2.2)

    # Three front granite staircases aligned with door bays 2, 4 (center), and 6 on -Y
    bay_w = 4.88
    x_cols = [-17.08 + i * bay_w for i in range(8)]  # 7 bays: centers at -14.64, -9.76, -4.88, 0, 4.88, 9.76, 14.64
    y_cols = [-10.10 + j * 4.04 for j in range(6)]  # 5 bays: -10.10 .. +10.10

    for stair_x in (-9.76, 0.0, 9.76):
        sw = 4.3 if stair_x == 0.0 else 3.8
        for s_idx in range(5):
            sh = podium_h * (1.0 - (s_idx + 0.7) / 5.2)
            sy = -(12.15 + 0.34 * (s_idx + 0.5))
            add_box(mc, "Granite", (stair_x, sy, sh * 0.5), (sw, 0.36, sh), uv_scale=1.4)
        for cheek_dx in (-sw * 0.5 - 0.18, sw * 0.5 + 0.18):
            add_box(mc, "Granite", (stair_x + cheek_dx, -12.95, podium_h * 0.42), (0.34, 1.75, podium_h * 0.84), uv_scale=1.2)

    # Side staircases aligned with central side doorway on +-X
    for x_dir in (-1.0, 1.0):
        for s_idx in range(5):
            sh = podium_h * (1.0 - (s_idx + 0.7) / 5.2)
            sx = x_dir * (19.15 + 0.34 * (s_idx + 0.5))
            add_box(mc, "Granite", (sx, 0.0, sh * 0.5), (0.36, 3.6, sh), uv_scale=1.4)
        for cheek_dy in (-1.98, 1.98):
            add_box(mc, "Granite", (x_dir * 19.95, cheek_dy, podium_h * 0.42), (1.75, 0.34, podium_h * 0.84), uv_scale=1.2)

    # 2. Lower story / Mokoshi columns & solid dark interior core (z = 1.45 .. 8.30m)
    z_top_low = 8.30
    add_box_bounds(mc, "TimberDark", -16.8, 16.8, -9.85, 9.85, podium_h, z_top_low, uv_scale=2.0)

    for cx in x_cols:
        for cy in y_cols:
            if abs(cx) < 16.9 and abs(cy) < 9.9:
                continue
            add_cylinder(mc, "Granite", (cx, cy, podium_h + 0.08), 0.42, 0.16, segments=8, uv_scale=0.8)
            add_cylinder(mc, "TimberDark", (cx, cy, (podium_h + z_top_low) * 0.5), 0.30, z_top_low - podium_h, segments=10, uv_scale=1.5)

    # Horizontal longitudinal & transverse tie beams (長押・頭貫・貫)
    for z_b, bh in ((podium_h + 0.25, 0.30), (5.38, 0.38), (6.22, 0.22), (7.12, 0.22), (8.05, 0.34)):
        add_box(mc, "TimberDark", (0.0, -10.10, z_b), (34.4, 0.34, bh), uv_scale=1.6)
        add_box(mc, "TimberDark", (0.0, 10.10, z_b), (34.4, 0.34, bh), uv_scale=1.6)
        add_box(mc, "TimberDark", (-17.08, 0.0, z_b), (0.34, 20.4, bh), uv_scale=1.6)
        add_box(mc, "TimberDark", (17.08, 0.0, z_b), (0.34, 20.4, bh), uv_scale=1.6)

    # 3. White plaster frieze wrapping upper mokoshi zone (z = 5.45 .. 8.10m) on all 4 sides
    add_box_bounds(mc, "Plaster", -16.95, 16.95, -10.02, -9.85, 5.48, 8.05, uv_scale=1.8)
    add_box_bounds(mc, "Plaster", -16.95, 16.95, 9.85, 10.02, 5.48, 8.05, uv_scale=1.8)
    add_box_bounds(mc, "Plaster", -17.00, -16.82, -9.95, 9.95, 5.48, 8.05, uv_scale=1.8)
    add_box_bounds(mc, "Plaster", 16.82, 17.00, -9.95, 9.95, 5.48, 8.05, uv_scale=1.8)

    # Stepped kumimono bracket complexes along all 4 sides in the frieze zone (step_31, step_56_3)
    for bx in x_cols:
        for y_dir, fy in ((-1.0, -10.10), (1.0, 10.10)):
            add_box(mc, "TimberDark", (bx, fy + y_dir * 0.22, 6.65), (0.72, 0.56, 0.34), uv_scale=1.0)
            add_box(mc, "TimberDark", (bx, fy + y_dir * 0.42, 7.52), (0.95, 0.88, 0.44), uv_scale=1.0)
            add_box(mc, "WoodTip", (bx, fy + y_dir * 0.88, 7.52), (0.24, 0.05, 0.22), uv_scale=0.5)
    for by in y_cols:
        for x_dir, fx in ((-1.0, -17.08), (1.0, 17.08)):
            add_box(mc, "TimberDark", (fx + x_dir * 0.22, by, 6.65), (0.56, 0.72, 0.34), uv_scale=1.0)
            add_box(mc, "TimberDark", (fx + x_dir * 0.42, by, 7.52), (0.88, 0.95, 0.44), uv_scale=1.0)
            add_box(mc, "WoodTip", (fx + x_dir * 0.88, by, 7.52), (0.05, 0.24, 0.22), uv_scale=0.5)
    # Intercolumnar brackets centered in each bay
    for i in range(7):
        mx = (x_cols[i] + x_cols[i + 1]) * 0.5
        for y_dir, fy in ((-1.0, -10.10), (1.0, 10.10)):
            add_box(mc, "TimberDark", (mx, fy + y_dir * 0.20, 7.52), (0.58, 0.52, 0.38), uv_scale=1.0)
    for j in range(5):
        my = (y_cols[j] + y_cols[j + 1]) * 0.5
        for x_dir, fx in ((-1.0, -17.08), (1.0, 17.08)):
            add_box(mc, "TimberDark", (fx + x_dir * 0.20, my, 7.52), (0.52, 0.58, 0.38), uv_scale=1.0)

    # 4. Lower bay details: outward-open doorways (Lattice + plank doors) & Renji bar windows
    bay_lower_h = 5.35 - podium_h
    bay_mid_z = podium_h + bay_lower_h * 0.5
    win_h = 2.65
    win_cz = podium_h + 1.05 + win_h * 0.5

    def _add_door_bay(cx: float, cy: float, facing: str):
        # facing in ("-Y", "+Y", "-X", "+X")
        if facing in ("-Y", "+Y"):
            yd = -1.0 if facing == "-Y" else 1.0
            add_box(mc, "Lattice", (cx, cy - yd * 0.04, bay_mid_z + 0.05), (3.85, 0.14, bay_lower_h - 0.35), uv_unit=True)
            for dx_s in (-1.0, 1.0):
                ang = dx_s * yd * 1.15
                pivot_x = cx + dx_s * 1.88
                leaf_w = 1.65
                lx = pivot_x + math.sin(ang) * (leaf_w * 0.45) * dx_s * (-1.0 if yd < 0 else 1.0)
                ly = cy + yd * 0.72
                add_box(mc, "TimberWarm", (cx + dx_s * 1.98, ly, bay_mid_z + 0.05), (0.14, 1.45, bay_lower_h - 0.38), rot_euler=(0.0, 0.0, -dx_s * 0.22), uv_scale=1.2)
        else:
            xd = -1.0 if facing == "-X" else 1.0
            add_box(mc, "Lattice", (cx - xd * 0.04, cy, bay_mid_z + 0.05), (0.14, 3.35, bay_lower_h - 0.35), uv_unit=True)
            for dy_s in (-1.0, 1.0):
                add_box(mc, "TimberWarm", (cx + xd * 0.68, cy + dy_s * 1.68, bay_mid_z + 0.05), (1.35, 0.14, bay_lower_h - 0.38), rot_euler=(0.0, 0.0, dy_s * 0.22), uv_scale=1.2)

    def _add_renji_bay(cx: float, cy: float, facing: str):
        if facing in ("-Y", "+Y"):
            add_box(mc, "TimberDark", (cx, cy, podium_h + 0.55), (4.25, 0.18, 0.90), uv_scale=1.4)
            add_box(mc, "Renji", (cx, cy, win_cz), (4.05, 0.16, win_h), uv_unit=True)
        else:
            add_box(mc, "TimberDark", (cx, cy, podium_h + 0.55), (0.18, 3.45, 0.90), uv_scale=1.4)
            add_box(mc, "Renji", (cx, cy, win_cz), (0.16, 3.30, win_h), uv_unit=True)

    # South front (7 bays): doors at indices 1, 3 (center), 5; renji at 0, 2, 4, 6
    for i in range(7):
        mx = (x_cols[i] + x_cols[i + 1]) * 0.5
        if i in (1, 3, 5):
            _add_door_bay(mx, -10.02, "-Y")
        else:
            _add_renji_bay(mx, -10.02, "-Y")
        if i == 3:
            _add_door_bay(mx, 10.02, "+Y")
        else:
            _add_renji_bay(mx, 10.02, "+Y")

    # West & East sides (5 bays): door at center index 2; renji at 0, 1, 3, 4
    for j in range(5):
        my = (y_cols[j] + y_cols[j + 1]) * 0.5
        for fx, fdir in ((-17.00, "-X"), (17.00, "+X")):
            if j == 2:
                _add_door_bay(fx, my, fdir)
            else:
                _add_renji_bay(fx, my, fdir)

    # 5. Lower Mokoshi pent roof (z = 8.05 .. 11.45m) with raised central bay cutout on -Y!
    add_rect_hip_skirt(
        mc,
        hip_hx=13.0,
        hip_hy=7.2,
        eave_hx=21.8,
        eave_hy=14.2,
        z_top=11.45,
        z_eave=8.05,
        corner_lift=0.68,
        corner_flare=0.45,
        slab_thick=0.16,
        rafter_count_x=22,
        rafter_count_y=14,
        add_futaku=True,
        front_cut_half_x=3.05,
    )

    # Iconic raised central bay feature (切り上げ屋根) above bay 4 (-Y front)
    add_box_bounds(mc, "Plaster", -3.05, 3.05, -10.02, -7.2, 8.00, 10.25, uv_scale=1.6)
    # Brackets & central upper double-leaf shutter window (蔀戸小窓)
    add_box(mc, "TimberDark", (0.0, -10.12, 8.20), (6.4, 0.34, 0.30), uv_scale=1.2)
    add_box(mc, "TimberWarm", (0.0, -10.06, 9.05), (3.45, 0.18, 1.45), uv_scale=1.0)
    add_box(mc, "TimberDark", (0.0, -10.08, 9.05), (0.14, 0.22, 1.50), uv_scale=1.0)
    for cx_c in (-2.44, 2.44):
        add_box(mc, "TimberDark", (cx_c, -10.45, 9.45), (0.72, 0.90, 0.45), uv_scale=1.0)
        add_box(mc, "WoodTip", (cx_c, -10.92, 9.45), (0.24, 0.05, 0.22), uv_scale=0.5)
    add_box(mc, "TimberDark", (0.0, -10.38, 9.55), (0.62, 0.72, 0.42), uv_scale=1.0)

    # Raised central canopy roof (step_31, step_56_1): curved front canopy spanning x=[-3.85..+3.85]
    # Uses half kirizuma/pent slope angled forward from z=11.95 (y=-7.2) down to z=10.15 (y=-13.8)
    for i in range(6):
        u0 = -1.0 + 2.0 * (i / 6.0)
        u1 = -1.0 + 2.0 * ((i + 1) / 6.0)
        xm = 3.85 * (u0 + u1) * 0.5
        seg_w = 3.85 * (u1 - u0)
        add_box(mc, "RoofTile", (xm, -10.50, 11.08), (seg_w + 0.04, 6.6, 0.18), rot_euler=(0.27, 0.0, 0.0), uv_scale=1.5)
    # Fascia, rafters & corner upturned onigawara on central raised canopy
    add_box(mc, "TimberDark", (0.0, -13.68, 10.06), (7.75, 0.22, 0.18), uv_scale=1.2)
    for rx in (-3.2, -1.9, -0.65, 0.65, 1.9, 3.2):
        add_box(mc, "TimberDark", (rx, -10.50, 10.86), (0.10, 6.5, 0.12), rot_euler=(0.27, 0.0, 0.0), uv_scale=1.2)
    for x_s in (-1.0, 1.0):
        add_box(mc, "RoofTile", (x_s * 3.75, -10.50, 11.20), (0.24, 6.6, 0.20), rot_euler=(0.27, 0.0, 0.0), uv_scale=1.0)
        add_box(mc, "RoofTile", (x_s * 3.75, -13.72, 10.42), (0.34, 0.34, 0.44), uv_scale=1.0)

    # 6. Upper core shaft (上層身舎: 26.0m x 14.4m, z = 11.15 .. 15.10m) with brackets & pale beam ends
    add_box_bounds(mc, "TimberDark", -12.9, 12.9, -7.1, 7.1, 11.15, 15.10, uv_scale=2.0)
    for bx in (-12.9, -8.6, -4.3, 0.0, 4.3, 8.6, 12.9):
        for y_dir, fy in ((-1.0, -7.1), (1.0, 7.1)):
            add_box(mc, "TimberDark", (bx, fy + y_dir * 0.48, 14.45), (0.72, 1.05, 0.56), uv_scale=1.0)
            add_box(mc, "WoodTip", (bx, fy + y_dir * 1.02, 14.45), (0.24, 0.05, 0.22), uv_scale=0.5)
    for by in (-7.1, -3.55, 0.0, 3.55, 7.1):
        for x_dir, fx in ((-1.0, -12.9), (1.0, 12.9)):
            add_box(mc, "TimberDark", (fx + x_dir * 0.48, by, 14.45), (1.05, 0.72, 0.56), uv_scale=1.0)
            add_box(mc, "WoodTip", (fx + x_dir * 1.02, by, 14.45), (0.05, 0.24, 0.22), uv_scale=0.5)

    # 7. Monumental Upper Irimoya Roof (z = 14.70 .. 24.85m)
    add_irimoya_roof(
        mc,
        eave_hx=19.2,
        eave_hy=12.0,
        hip_hx=11.4,
        hip_hy=4.8,
        z_eave=14.70,
        z_hip_top=18.90,
        z_ridge=23.95,
        corner_lift=0.72,
        corner_flare=0.45,
    )

    mc.finalize_under(root)
    return root
