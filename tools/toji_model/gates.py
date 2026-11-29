"""Build the Three Historical Gates of Toji Temple: NandaiMon, TodaiMon, KeigaMon.

Orientation & grounding conventions for all three gates:
- Street-facing exterior facade is on Blender `-Y` (Three.js `+Z`).
- Temple courtyard interior is on Blender `+Y` (Three.js `-Z`).
- Main kirizuma ridge runs along Blender `X`.
- Base sits strictly at `z = 0.0` (compatible with snapHierarchyToTerrain).
"""

import math
import bpy
from .geometry import (
    MeshCollector,
    add_box,
    add_box_bounds,
    add_cylinder,
    add_gable_infill,
    add_gegyo,
    add_kirizuma_roof,
    add_stone_lantern,
    add_toji_lantern,
)


def _add_8pillar_frame(
    mc: MeshCollector,
    mat_wood: str,
    x_cols,
    y_cols,
    z_base: float,
    z_top: float,
    col_radius: float,
    lintel_z: float,
    plate_z: float,
):
    """Build standard 3-bay 8-pillar (12 columns total) hakkyakumon structural timber grid."""
    col_h = z_top - z_base
    col_cz = z_base + col_h * 0.5
    for cx in x_cols:
        for cy in y_cols:
            # Stone pillar foundation (礎石)
            add_cylinder(mc, "Granite", (cx, cy, z_base + 0.08), col_radius * 1.45, 0.16, segments=10, uv_scale=0.8)
            add_cylinder(mc, mat_wood, (cx, cy, col_cz), col_radius, col_h, segments=12, uv_scale=1.5)

    w_span = x_cols[-1] - x_cols[0] + col_radius * 2.2
    d_span = y_cols[-1] - y_cols[0] + col_radius * 2.2

    # Longitudinal lintels & top wall plates along X for each column row
    for cy in y_cols:
        add_box(mc, mat_wood, (0.0, cy, lintel_z), (w_span, col_radius * 1.35, col_radius * 1.45), uv_scale=1.5)
        add_box(mc, mat_wood, (0.0, cy, plate_z), (w_span + 0.8, col_radius * 1.45, col_radius * 1.6), uv_scale=1.5)

    # Transverse tie beams along Y at every column line
    for cx in x_cols:
        add_box(mc, mat_wood, (cx, 0.0, lintel_z + 0.18), (col_radius * 1.25, d_span, col_radius * 1.35), uv_scale=1.5)
        add_box(mc, mat_wood, (cx, 0.0, plate_z + 0.25), (col_radius * 1.35, d_span + 0.5, col_radius * 1.45), uv_scale=1.5)


def build_nandaimon(materials: dict) -> bpy.types.Object:
    """Build Toji Nandaimon (南大門, 1601, Kujo-dori street front at -Y)."""
    root = bpy.data.objects.new("NandaiMon", None)
    bpy.context.scene.collection.objects.link(root)
    mc = MeshCollector("NandaiMon", materials)

    # 1. Raised granite ashlar plinth + central front & rear stairs (total height 0.72m)
    plinth_h = 0.72
    add_box_bounds(mc, "Granite", -10.5, 10.5, -4.75, 4.75, 0.0, plinth_h - 0.12, uv_scale=2.0)
    add_box_bounds(mc, "Granite", -10.65, 10.65, -4.90, 4.90, plinth_h - 0.12, plinth_h, uv_scale=2.0)

    # Central wide granite staircase on street front (-Y) and courtyard side (+Y)
    for y_dir in (-1.0, 1.0):
        for s_idx in range(4):
            sh = plinth_h * (1.0 - (s_idx + 0.7) / 4.2)
            sy = y_dir * (4.85 + 0.34 * (s_idx + 0.5))
            add_box(mc, "Granite", (0.0, sy, sh * 0.5), (7.4, 0.36, sh), uv_scale=1.2)
        for cheek_x in (-3.85, 3.85):
            add_box(mc, "Granite", (cheek_x, y_dir * 5.45, plinth_h * 0.42), (0.36, 1.35, plinth_h * 0.84), uv_scale=1.0)

    # Wooden threshold sill (敷居) across central passage
    add_box_bounds(mc, "TimberDark", -3.3, 3.3, -0.30, 0.30, plinth_h, plinth_h + 0.24, uv_scale=1.2)

    # 2. 12 heavy round timber columns (bays: 5.6 + 6.4 + 5.6 = 17.6m; depth: 3.4 + 3.4 = 6.8m)
    x_cols = [-8.8, -3.2, 3.2, 8.8]
    y_cols = [-3.4, 0.0, 3.4]
    _add_8pillar_frame(
        mc,
        mat_wood="TimberDark",
        x_cols=x_cols,
        y_cols=y_cols,
        z_base=plinth_h,
        z_top=7.35,
        col_radius=0.33,
        lintel_z=5.35,
        plate_z=7.10,
    )

    # Daibutsu-yō style sashihijiki inserting bracket arms + white beam tips (木口白塗)
    for cx in x_cols:
        for cy in (-3.4, 3.4):
            y_dir = -1.0 if cy < 0 else 1.0
            for tier, dz, ext in ((0, 5.95, 0.85), (1, 6.55, 1.25), (2, 7.15, 1.65)):
                add_box(mc, "TimberDark", (cx, cy + y_dir * ext * 0.5, dz), (0.28, ext + 0.3, 0.24), uv_scale=1.0)
                add_box(mc, "WoodTip", (cx, cy + y_dir * (ext + 0.16), dz), (0.26, 0.05, 0.22), uv_scale=0.5)
    # Multi-tier intercolumnar brackets above central passage lintel
    for bx in (-2.0, -0.7, 0.7, 2.0, -6.0, 6.0):
        for cy in (-3.4, 0.0, 3.4):
            add_box(mc, "TimberDark", (bx, cy, 6.15), (0.85, 0.52, 0.42), uv_scale=1.0)
            add_box(mc, "TimberDark", (bx, cy, 6.68), (1.10, 0.68, 0.34), uv_scale=1.0)
        add_box(mc, "WoodTip", (bx, -3.82, 6.68), (0.24, 0.05, 0.22), uv_scale=0.5)
        add_box(mc, "WoodTip", (bx, 3.82, 6.68), (0.24, 0.05, 0.22), uv_scale=0.5)

    # Coffered ceiling grid inside central & side bays (格天井)
    add_box_bounds(mc, "TimberDark", -8.8, 8.8, -3.4, 3.4, 6.85, 7.05, uv_scale=2.0)

    # 3. Open side bays behind dark wooden slat fence + black spear-tipped iron rail
    for side_sign in (-1.0, 1.0):
        bx0, bx1 = (3.45, 8.55) if side_sign > 0 else (-8.55, -3.45)
        cx_bay = (bx0 + bx1) * 0.5
        for y_face in (-3.45, 3.45):
            # Lower wooden board dado + slat fence (dark weathered timber matching step_54.png)
            add_box(mc, "TimberDark", (cx_bay, y_face, plinth_h + 0.42), (4.9, 0.14, 0.84), uv_scale=1.2)
            for k in range(11):
                px = bx0 + 0.22 + k * 0.465
                add_box(mc, "TimberDark", (px, y_face, plinth_h + 1.08), (0.09, 0.10, 0.60), uv_scale=0.8)
            # Black iron picket railing on top (剣先鉄柵)
            add_box(mc, "Iron", (cx_bay, y_face, plinth_h + 1.44), (4.9, 0.06, 0.06), uv_scale=0.5)
            add_box(mc, "Iron", (cx_bay, y_face, plinth_h + 2.04), (4.9, 0.06, 0.06), uv_scale=0.5)
            for k in range(17):
                px = bx0 + 0.14 + k * 0.30
                add_box(mc, "Iron", (px, y_face, plinth_h + 1.80), (0.04, 0.04, 0.72), uv_scale=0.5)

    # 4. East & West gable exterior walls in dark horizontal clapboard (下見板張り, NO white plaster)
    for x_end in (-8.72, 8.72):
        add_box_bounds(mc, "Clapboard", x_end - 0.14, x_end + 0.14, -3.25, 3.25, plinth_h + 0.1, 7.15, uv_scale=1.6)

    # 5. Open central passage: heavy dark plank doors folded open inward + lanterns + plaque
    door_h = 4.35
    door_cz = plinth_h + 0.20 + door_h * 0.5
    for dx_sign in (-1.0, 1.0):
        # Door leaf folded back along Y into courtyard side of central pillars
        add_box(mc, "TimberWarm", (dx_sign * 3.05, 1.48, door_cz), (0.18, 2.35, door_h), uv_scale=1.4)
        add_box(mc, "TimberDark", (dx_sign * 3.05, 1.48, door_cz + door_h * 0.34), (0.22, 2.38, 0.20), uv_scale=1.0)
        add_box(mc, "TimberDark", (dx_sign * 3.05, 1.48, door_cz - door_h * 0.34), (0.22, 2.38, 0.20), uv_scale=1.0)

    # Two white '東寺' paper lanterns hanging on front central columns (-Y)
    for lx in (-3.2, 3.2):
        add_toji_lantern(mc, lx, -3.96, 3.25, radius=0.33, height=0.88)

    # Cedar '南大門' signboard plaque on left central pillar (aligned cleanly in XZ or YZ)
    add_box(mc, "Signboard", (-2.80, -3.45, 3.55), (0.44, 0.08, 1.05), uv_unit=True)

    # 6. Massive Kirizuma hongawara roof + verdigris green copper rain gutter + deep gable framing
    eval_slope = add_kirizuma_roof(
        mc,
        half_len_x=11.90,
        half_depth_y=6.45,
        z_eave=7.40,
        z_ridge=13.75,
        gable_lift_x=0.34,
        eave_sag_lift_y=0.45,
        rafter_count_per_side=22,
        include_wood_tips=True,
    )

    # Verdigris-green patinated copper rain gutter along the front (-Y) eaves edge
    gutter_pt = eval_slope(-1.0, 1.0, 0.0)
    add_box(mc, "BronzePatina", (0.0, gutter_pt.y - 0.14, gutter_pt.z - 0.18), (23.6, 0.22, 0.20), uv_scale=1.2)
    # Collector pipes angled inward under eaves to front corner columns + vertical downspouts hugging columns
    for side_x in (-1.0, 1.0):
        p_out = (side_x * 10.6, gutter_pt.y - 0.10, gutter_pt.z - 0.24)
        p_col = (side_x * 8.95, -3.55, 6.70)
        mid_c = tuple((p_out[k] + p_col[k]) * 0.5 for k in range(3))
        dx, dy, dz = p_col[0] - p_out[0], p_col[1] - p_out[1], p_col[2] - p_out[2]
        seg_len = math.sqrt(dx * dx + dy * dy + dz * dz)
        yaw = math.atan2(dy, dx)
        pitch = -math.atan2(dz, math.hypot(dx, dy))
        add_box(mc, "BronzePatina", mid_c, (seg_len, 0.13, 0.13), rot_euler=(0.0, pitch, yaw), uv_scale=0.8)
        add_cylinder(mc, "BronzePatina", (side_x * 8.95, -3.55, plinth_h + (6.70 - plinth_h) * 0.5), 0.075, 6.70 - plinth_h, segments=8, uv_scale=1.0)

    # Gable triangles at X = +-8.8m: dark curved rainbow beams (虹梁), struts, and 3 carved gegyo (懸魚)
    for x_sign in (-1.0, 1.0):
        gx = x_sign * 8.85
        # Lower & upper kōryō rainbow beams clipped strictly below roof slopes
        add_box(mc, "TimberDark", (gx, 0.0, 8.15), (0.34, 6.2, 0.44), uv_scale=1.2)
        add_box(mc, "TimberDark", (gx, 0.0, 9.95), (0.30, 3.6, 0.38), uv_scale=1.2)
        # Central king post (束) & kaerumata struts
        add_box(mc, "TimberDark", (gx, 0.0, 9.05), (0.28, 0.46, 1.45), uv_scale=1.0)
        add_box(mc, "TimberDark", (gx, 0.0, 11.15), (0.28, 0.42, 2.00), uv_scale=1.0)
        for py in (-1.85, 1.85):
            add_box(mc, "TimberDark", (gx, py, 9.05), (0.26, 0.36, 1.40), uv_scale=1.0)
            # Purlin projecting ends with white paint (木口白塗)
            add_box(mc, "TimberDark", (gx + x_sign * 1.4, py, 10.15), (2.8, 0.32, 0.34), uv_scale=1.0)
            add_box(mc, "WoodTip", (gx + x_sign * 2.82, py, 10.15), (0.05, 0.30, 0.32), uv_scale=0.5)
            # Side purlin gegyo pendants
            add_gegyo(mc, x_sign * 11.50, py, 10.05, width=0.68, height=0.86)
        # Ridge apex gegyo pendant under bargeboard apex
        apex_pt = eval_slope(1.0, 0.0, x_sign)
        add_gegyo(mc, x_sign * 11.65, 0.0, apex_pt.z - 0.15, width=0.92, height=1.25)
        # Watertight dark clapboard gable infill strictly below roof soffit
        add_gable_infill(
            mc,
            "Clapboard",
            x_center=x_sign * 8.70,
            thickness=0.22,
            half_y=3.20,
            z_base=7.10,
            eval_slope_fn=eval_slope,
            u_x_at_wall=x_sign * (8.70 / 11.90),
            inset_z=0.35,
            uv_scale=1.6,
        )

    mc.finalize_under(root)
    return root


def build_todaimon(materials: dict) -> bpy.types.Object:
    """Build Toji Todaimon / Akazu-no-mon (東大門・不開門, Omiya-dori street front at -Y)."""
    root = bpy.data.objects.new("TodaiMon", None)
    bpy.context.scene.collection.objects.link(root)
    mc = MeshCollector("TodaiMon", materials)

    # 1. Low cut granite stone plinth/curb (height 0.40m)
    plinth_h = 0.40
    add_box_bounds(mc, "Granite", -6.8, 6.8, -3.75, 3.75, 0.0, plinth_h, uv_scale=1.8)

    # 2. 12 dark weathered round columns (bays: 3.6 + 4.4 + 3.6 = 11.6m; depth: 2.6 + 2.6 = 5.2m)
    x_cols = [-5.8, -2.2, 2.2, 5.8]
    y_cols = [-2.6, 0.0, 2.6]
    _add_8pillar_frame(
        mc,
        mat_wood="TimberDark",
        x_cols=x_cols,
        y_cols=y_cols,
        z_base=plinth_h,
        z_top=5.15,
        col_radius=0.25,
        lintel_z=3.85,
        plate_z=4.95,
    )

    # Traditional simple bracket clusters (出組) above columns
    for cx in x_cols:
        for cy in y_cols:
            add_box(mc, "TimberDark", (cx, cy, 4.72), (0.72, 0.64, 0.30), uv_scale=1.0)
            add_box(mc, "TimberDark", (cx, cy, 5.02), (0.92, 0.80, 0.24), uv_scale=1.0)

    # 3. Permanently CLOSED central heavy wooden plank doors (不開門) + iron strap hinges
    door_h = 3.25
    door_cz = plinth_h + 0.12 + door_h * 0.5
    add_box(mc, "TimberDark", (0.0, 0.0, plinth_h + 0.09), (4.5, 0.36, 0.18), uv_scale=1.0)
    for dx_sign in (-1.0, 1.0):
        add_box(mc, "TimberDark", (dx_sign * 1.02, 0.0, door_cz), (1.98, 0.18, door_h), uv_scale=1.2)
        for hz in (door_cz - 1.05, door_cz, door_cz + 1.05):
            add_box(mc, "Iron", (dx_sign * 1.02, -0.10, hz), (1.88, 0.04, 0.12), uv_scale=0.5)
            add_box(mc, "Iron", (dx_sign * 1.02, 0.10, hz), (1.88, 0.04, 0.12), uv_scale=0.5)
    add_box(mc, "TimberDark", (0.0, 0.0, door_cz), (0.14, 0.24, door_h + 0.1), uv_scale=1.0)

    # Side bays: enclosed dark recessed timber plank walls (consistent with photo step_29/step_129)
    for side_x in (-4.0, 4.0):
        add_box(mc, "TimberDark", (side_x, 0.0, plinth_h + 1.75), (3.4, 0.18, 3.4), uv_scale=1.2)
        # Exterior street-side low dark vertical picket fence in front of side bays (-Y)
        add_box(mc, "TimberDark", (side_x, -2.65, plinth_h + 0.65), (3.4, 0.08, 0.08), uv_scale=0.8)
        add_box(mc, "TimberDark", (side_x, -2.65, plinth_h + 1.25), (3.4, 0.08, 0.08), uv_scale=0.8)
        for p_idx in range(9):
            px = side_x - 1.5 + p_idx * 0.375
            add_box(mc, "TimberDark", (px, -2.65, plinth_h + 0.72), (0.07, 0.07, 1.38), uv_scale=0.8)

    # East/West side walls enclosed in dark timber siding
    for x_end in (-5.78, 5.78):
        add_box_bounds(mc, "TimberDark", x_end - 0.10, x_end + 0.10, -2.55, 2.55, plinth_h + 0.1, 4.95, uv_scale=1.4)

    # Courtyard side (+Y) bamboo barrier (結界) over gravel
    add_box(mc, "Bamboo", (0.0, 3.45, plinth_h + 0.72), (4.8, 0.09, 0.09), uv_scale=0.8)
    add_box(mc, "Bamboo", (0.0, 3.45, plinth_h + 0.42), (4.8, 0.07, 0.07), uv_scale=0.8)
    for bx in (-1.8, 1.8):
        add_box(mc, "TimberDark", (bx, 3.45, plinth_h + 0.44), (0.12, 0.56, 0.88), uv_scale=0.6)

    # Upper transom timber enclosure between lintel and roof plate (no empty sky gap)
    add_box(mc, "TimberDark", (0.0, 0.0, 4.42), (11.6, 0.24, 1.10), uv_scale=1.4)
    add_box_bounds(mc, "TimberDark", -5.8, 5.8, -2.6, 2.6, 4.92, 5.15, uv_scale=1.8)

    # 4. Kirizuma hongawara roof (shallower/lower profile than Nandaimon)
    eval_slope = add_kirizuma_roof(
        mc,
        half_len_x=7.90,
        half_depth_y=5.00,
        z_eave=5.20,
        z_ridge=9.35,
        gable_lift_x=0.22,
        eave_sag_lift_y=0.34,
        rafter_count_per_side=16,
        include_wood_tips=False,
    )

    # Gable triangles at X = +-5.8m (watertight dark timber infill + framing + apex gegyo)
    for x_sign in (-1.0, 1.0):
        gx = x_sign * 5.82
        add_gable_infill(
            mc,
            "TimberDark",
            x_center=gx,
            thickness=0.20,
            half_y=2.55,
            z_base=4.95,
            eval_slope_fn=eval_slope,
            u_x_at_wall=x_sign * (5.82 / 7.90),
            inset_z=0.32,
            uv_scale=1.4,
        )
        add_box(mc, "TimberDark", (gx, 0.0, 5.85), (0.24, 4.5, 0.30), uv_scale=1.2)
        add_box(mc, "TimberDark", (gx, 0.0, 7.05), (0.22, 2.5, 0.28), uv_scale=1.2)
        apex_pt = eval_slope(1.0, 0.0, x_sign)
        add_gegyo(mc, x_sign * 7.70, 0.0, apex_pt.z - 0.12, width=0.62, height=0.85)

    mc.finalize_under(root)
    return root


def build_keigamon(materials: dict) -> bpy.types.Object:
    """Build Toji Keigamon (慶賀門, Kamakura period, active eastern gate on Omiya-dori at -Y)."""
    root = bpy.data.objects.new("KeigaMon", None)
    bpy.context.scene.collection.objects.link(root)
    mc = MeshCollector("KeigaMon", materials)

    # 1. Flush granite stone paving apron at street level (height 0.14m)
    plinth_h = 0.14
    add_box_bounds(mc, "Granite", -7.0, 7.0, -4.4, 3.8, 0.0, plinth_h, uv_scale=1.8)

    # 2. 12 warm dark-brown weathered timber columns (bays: 3.8 + 4.4 + 3.8 = 12.0m; depth: 2.7 + 2.7 = 5.4m)
    x_cols = [-6.0, -2.2, 2.2, 6.0]
    y_cols = [-2.7, 0.0, 2.7]
    _add_8pillar_frame(
        mc,
        mat_wood="TimberWarm",
        x_cols=x_cols,
        y_cols=y_cols,
        z_base=plinth_h,
        z_top=5.10,
        col_radius=0.24,
        lintel_z=3.85,
        plate_z=4.90,
    )

    # Bracket clusters (出組)
    for cx in x_cols:
        for cy in y_cols:
            add_box(mc, "TimberDark", (cx, cy, 4.70), (0.72, 0.62, 0.28), uv_scale=1.0)
            add_box(mc, "TimberDark", (cx, cy, 4.98), (0.94, 0.78, 0.24), uv_scale=1.0)

    # 3. Solid WHITE lime plaster (白漆喰) side-bay walls framed by exposed dark timber posts & tie-beams (真壁)
    for side_x in (-4.1, 4.1):
        add_box(mc, "Plaster", (side_x, 0.0, plinth_h + 2.38), (3.55, 0.24, 4.65), uv_scale=1.8)
        # Exposed horizontal tie-beams (貫) & vertical muntin frame on both faces of plaster
        for hz in (plinth_h + 0.35, plinth_h + 2.25, 3.85):
            add_box(mc, "TimberDark", (side_x, 0.0, hz), (3.65, 0.30, 0.18), uv_scale=1.0)
        add_box(mc, "TimberDark", (side_x, 0.0, plinth_h + 2.38), (0.18, 0.30, 4.65), uv_scale=1.0)

    # East & West exterior end walls in white plaster + dark timber framing
    for x_end in (-5.95, 5.95):
        add_box_bounds(mc, "Plaster", x_end - 0.12, x_end + 0.12, -2.65, 2.65, plinth_h + 0.15, 4.88, uv_scale=1.8)
        for hz in (plinth_h + 0.35, plinth_h + 2.25):
            add_box(mc, "TimberDark", (x_end, 0.0, hz), (0.30, 5.3, 0.18), uv_scale=1.0)

    # 4. Open central passage: folded wooden plank doors, indigo noren curtain, two '東寺' lanterns & stone lanterns
    door_h = 3.55
    door_cz = plinth_h + 0.08 + door_h * 0.5
    for dx_sign in (-1.0, 1.0):
        add_box(mc, "TimberDark", (dx_sign * 2.02, 1.05, door_cz), (0.14, 1.85, door_h), uv_scale=1.2)

    # Indigo noren curtain draped across upper central bay (-Y front entrance)
    add_box(mc, "Noren", (0.0, -2.55, 3.22), (4.15, 0.06, 1.05), uv_unit=True)
    # Recessed dark timber upper transom frieze & gatehouse ceiling soffit (closes upper sky slit)
    add_box(mc, "TimberDark", (0.0, 0.0, 4.40), (4.4, 0.24, 1.10), uv_scale=1.4)
    add_box_bounds(mc, "TimberDark", -6.0, 6.0, -2.7, 2.7, 4.88, 5.10, uv_scale=1.8)

    # Two white cylindrical '東寺' paper lanterns hung from front central columns
    for lx in (-2.2, 2.2):
        add_toji_lantern(mc, lx, -3.18, 2.45, radius=0.28, height=0.76)

    # Two carved granite stone lanterns (石灯籠) flanking the approach on the -Y apron
    for lx in (-3.15, 3.15):
        add_stone_lantern(mc, lx, -3.75, plinth_h, scale=1.02)

    # 5. Kirizuma hongawara roof + white plaster gable infill + circular metal bosses (六葉) along bargeboards
    eval_slope = add_kirizuma_roof(
        mc,
        half_len_x=7.90,
        half_depth_y=4.95,
        z_eave=5.15,
        z_ridge=9.25,
        gable_lift_x=0.26,
        eave_sag_lift_y=0.38,
        rafter_count_per_side=16,
        include_wood_tips=False,
    )

    for x_sign in (-1.0, 1.0):
        gx = x_sign * 5.95
        # Watertight white plaster gable infill strictly underneath curved roof slope (zero poke-through!)
        add_gable_infill(
            mc,
            "Plaster",
            x_center=gx,
            thickness=0.22,
            half_y=2.65,
            z_base=4.88,
            eval_slope_fn=eval_slope,
            u_x_at_wall=x_sign * (5.95 / 7.90),
            inset_z=0.30,
            uv_scale=1.6,
        )
        add_box(mc, "TimberDark", (gx, 0.0, 5.75), (0.28, 4.5, 0.28), uv_scale=1.2)
        add_box(mc, "TimberDark", (gx, 0.0, 6.95), (0.28, 2.6, 0.26), uv_scale=1.2)
        add_box(mc, "TimberDark", (gx, 0.0, 6.65), (0.28, 0.28, 1.75), uv_scale=1.0)

        # Apex gegyo pendant + distinctive circular brass bosses mounted cleanly on outer face of bargeboards
        apex_pt = eval_slope(1.0, 0.0, x_sign)
        add_gegyo(mc, x_sign * 7.72, 0.0, apex_pt.z - 0.12, width=0.62, height=0.82)
        for side_sign in (-1.0, 1.0):
            for s_boss in (0.28, 0.62, 0.92):
                bp = eval_slope(side_sign, s_boss, x_sign)
                add_cylinder(
                    mc,
                    "Brass",
                    (x_sign * 7.93, bp.y, bp.z - 0.22),
                    0.11,
                    0.06,
                    segments=10,
                    rot_euler=(0.0, math.pi * 0.5, 0.0),
                    uv_scale=0.5,
                )

    mc.finalize_under(root)
    return root


def build_all_gates(materials: dict) -> list[bpy.types.Object]:
    """Build all three gates at (0,0,0) in root collection."""
    return [
        build_nandaimon(materials),
        build_todaimon(materials),
        build_keigamon(materials),
    ]
