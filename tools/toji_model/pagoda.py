"""Build the National Treasure Toji Five-Story Pagoda (国宝 教王護国寺五重塔, 1644)."""

import math
import bpy
from .geometry import (
    MeshCollector,
    add_box,
    add_box_bounds,
    add_cylinder,
    add_frustum,
    add_mitesaki_brackets,
    add_pagoda_roof,
)


def _add_pagoda_ground_story(mc: MeshCollector, z_floor: float, z_top: float):
    """Build 3x3 bay ground story (方三間初重) with wooden plank panels, closed central doors & brass fittings."""
    half = 4.75  # 9.50m total square width
    bays = [-half, -half / 3.0, half / 3.0, half]

    # Granite column base stones (礎石) & horizontal timber ground sill (地覆)
    for bx in bays:
        for by in bays:
            if abs(bx) < half - 0.1 and abs(by) < half - 0.1:
                continue
            add_cylinder(mc, "Granite", (bx, by, z_floor + 0.08), 0.34, 0.16, segments=10, uv_scale=0.8)
            add_cylinder(mc, "TimberDark", (bx, by, (z_floor + z_top) * 0.5), 0.27, z_top - z_floor, segments=10, uv_scale=1.2)
            # Brass base collar
            add_cylinder(mc, "Brass", (bx, by, z_floor + 0.22), 0.285, 0.12, segments=10, uv_scale=0.5)

    # Core ground-story dark enclosure so zero sky light leaks above doors/panels
    add_box(mc, "TimberDark", (0.0, 0.0, z_top - 0.14), (half * 1.94, half * 1.94, 0.28), uv_scale=1.5)
    add_box(mc, "TimberDark", (0.0, 0.0, (z_floor + z_top) * 0.5), (half * 1.80, half * 1.80, z_top - z_floor - 0.2), uv_scale=1.5)

    # All 4 faces: outer bays = recessed unpainted vertical-board plank panels (no plaster!)
    # Center bay = closed double wooden plank doors with brass corner fittings (金具)
    panel_offset = half - 0.16
    for q in range(4):
        ang = q * (math.pi * 0.5)
        ca, sa = math.cos(ang), math.sin(ang)

        def _place(lx, ly, lz, sx, sy, sz, mat_key):
            wx = lx * ca - ly * sa
            wy = lx * sa + ly * ca
            add_box(mc, mat_key, (wx, wy, lz), (sx, sy, sz), rot_euler=(0.0, 0.0, ang), uv_scale=1.2)

        # Horizontal nageshi beams (地長押・腰長押・内法長押・頭貫) spanning full width
        for z_b, bh, bd in (
            (z_floor + 0.24, 0.36, 0.28),
            (z_floor + 1.65, 0.30, 0.24),
            (z_top - 1.55, 0.32, 0.24),
            (z_top - 0.55, 0.34, 0.26),
        ):
            _place(0.0, half - 0.05, z_b, half * 2.04, bd, bh, "TimberDark")

        # Brass flower nail covers (釘隠) on nageshi at each column intersection
        for cx in bays:
            for z_k in (z_floor + 1.65, z_top - 1.55, z_top - 0.55):
                _place(cx, half + 0.10, z_k, 0.20, 0.05, 0.20, "Brass")

        # Recessed plank panels in left and right outer bays
        bay_w = (half * 2.0) / 3.0 - 0.42
        for side_x in (-half * 2.0 / 3.0, half * 2.0 / 3.0):
            _place(side_x, panel_offset, (z_floor + z_top) * 0.5 - 0.2, bay_w, 0.18, z_top - z_floor - 0.9, "TimberWarm")
            # Frame ribs inside outer bay
            _place(side_x, panel_offset + 0.08, (z_floor + z_top) * 0.5 - 0.1, bay_w - 0.35, 0.08, 2.1, "TimberWarm")

        # Closed double wooden plank doors in central bay (x = 0)
        door_h = z_top - z_floor - 1.45
        door_cz = z_floor + 0.38 + door_h * 0.5
        for dx_sign in (-1.0, 1.0):
            dx = dx_sign * 0.66
            _place(dx, panel_offset + 0.04, door_cz, 1.24, 0.16, door_h, "TimberWarm")
            # Authentic small brass corner L-brackets / fittings (金具) instead of solid bars
            for edge_x in (dx - 0.50, dx + 0.50):
                _place(edge_x, panel_offset + 0.125, door_cz - door_h * 0.44, 0.20, 0.04, 0.16, "Brass")
                _place(edge_x, panel_offset + 0.125, door_cz + door_h * 0.44, 0.20, 0.04, 0.16, "Brass")
        _place(0.0, panel_offset + 0.12, door_cz, 0.06, 0.07, door_h, "TimberDark")


def _add_pagoda_upper_story(mc: MeshCollector, half: float, z_floor: float, z_top: float, balcony_half: float):
    """Build upper story (2nd-5th): unpainted dark timber shaft, panel bays, and weathered timber balcony & railing (高欄)."""
    bays = [-half, -half / 3.0, half / 3.0, half]

    # Balcony deck (縁) + stepped under-deck apron
    add_box(mc, "TimberWarm", (0.0, 0.0, z_floor - 0.10), (balcony_half * 2.0, balcony_half * 2.0, 0.20), uv_scale=1.5)
    add_box(mc, "TimberDark", (0.0, 0.0, z_floor - 0.26), (balcony_half * 1.90, balcony_half * 1.90, 0.14), uv_scale=1.5)

    # Corner-crossed timber railings (高欄 / 擬宝珠のない和様跳高欄)
    rail_off = balcony_half - 0.12
    rail_len = balcony_half * 2.0 + 0.56  # classic projecting corner ends (跳ね出し)
    for q in range(4):
        ang = q * (math.pi * 0.5)
        ca, sa = math.cos(ang), math.sin(ang)

        def _rplace(lx, ly, lz, sx, sy, sz, mat_key="TimberWarm"):
            wx = lx * ca - ly * sa
            wy = lx * sa + ly * ca
            add_box(mc, mat_key, (wx, wy, lz), (sx, sy, sz), rot_euler=(0.0, 0.0, ang), uv_scale=1.0)

        # Lower & upper horizontal rails + top handrail
        _rplace(0.0, rail_off, z_floor + 0.24, rail_len, 0.11, 0.09)
        _rplace(0.0, rail_off, z_floor + 0.56, rail_len, 0.11, 0.09)
        _rplace(0.0, rail_off, z_floor + 0.88, rail_len + 0.18, 0.15, 0.12)
        # Baluster posts
        for p_idx in range(7):
            px = -rail_off + (2.0 * rail_off) * (p_idx / 6.0)
            _rplace(px, rail_off, z_floor + 0.46, 0.12, 0.12, 0.86)

    # Core timber enclosure & columns
    add_box(mc, "TimberDark", (0.0, 0.0, (z_floor + z_top) * 0.5), (half * 1.94, half * 1.94, z_top - z_floor), uv_scale=1.5)
    for bx in bays:
        for by in bays:
            if abs(bx) < half - 0.1 and abs(by) < half - 0.1:
                continue
            add_cylinder(mc, "TimberDark", (bx, by, (z_floor + z_top) * 0.5), 0.22, z_top - z_floor, segments=8, uv_scale=1.2)

    # Recessed warm timber central door panels and tie beams on all 4 faces
    for q in range(4):
        ang = q * (math.pi * 0.5)
        ca, sa = math.cos(ang), math.sin(ang)
        wx = 0.0 * ca - (half + 0.01) * sa
        wy = 0.0 * sa + (half + 0.01) * ca
        add_box(mc, "TimberWarm", (wx, wy, z_floor + (z_top - z_floor) * 0.45), (half * 0.62, 0.12, (z_top - z_floor) * 0.68), rot_euler=(0.0, 0.0, ang), uv_scale=1.0)
        bx = 0.0 * ca - (half + 0.02) * sa
        by = 0.0 * sa + (half + 0.02) * ca
        add_box(mc, "TimberDark", (bx, by, z_top - 0.45), (half * 2.02, 0.20, 0.24), rot_euler=(0.0, 0.0, ang), uv_scale=1.2)


def _add_sorin(mc: MeshCollector, z_base: float, z_peak: float):
    """Build bronze/verdigris sōrin spire (相輪: 露盤・伏鉢・請花・九輪・水煙・宝珠)."""
    # Square roban box (露盤) + recessed trim panels
    roban_h = 1.15
    add_box(mc, "BronzePatina", (0.0, 0.0, z_base + roban_h * 0.5), (2.42, 2.42, roban_h), uv_scale=1.0)
    add_box(mc, "BronzePatina", (0.0, 0.0, z_base + roban_h + 0.08), (2.58, 2.58, 0.16), uv_scale=1.0)

    # Inverted bowl (伏鉢) + lotus collar (請花)
    z_fuku = z_base + roban_h + 0.16
    add_frustum(mc, "BronzePatina", (0.0, 0.0, z_fuku + 0.34), 0.96, 0.62, 0.68, segments=14, uv_scale=0.8)
    add_frustum(mc, "BronzePatina", (0.0, 0.0, z_fuku + 0.84), 0.58, 0.78, 0.32, segments=14, uv_scale=0.8)

    # Central mast up to hōju
    z_mast_bot = z_fuku + 1.00
    mast_h = (z_peak - 0.80) - z_mast_bot
    add_cylinder(mc, "BronzePatina", (0.0, 0.0, z_mast_bot + mast_h * 0.5), 0.22, mast_h, segments=10, uv_scale=1.0)

    # Nine bronze rings (九輪)
    z_kurin_bot = z_mast_bot + 0.35
    z_kurin_top = z_mast_bot + mast_h * 0.68
    for k in range(9):
        t = k / 8.0
        zk = z_kurin_bot + (z_kurin_top - z_kurin_bot) * t
        rk = 0.62 - 0.12 * t
        add_cylinder(mc, "BronzePatina", (0.0, 0.0, zk), rk, 0.18, segments=14, uv_scale=0.6)

    # Flame-scroll suien fins (水煙) — 4 crossed thin solid blades
    z_suien_bot = z_kurin_top + 0.35
    suien_h = 2.05
    for ang in (0.0, math.pi * 0.5):
        add_box(mc, "BronzePatina", (0.0, 0.0, z_suien_bot + suien_h * 0.5), (0.98, 0.07, suien_h), rot_euler=(0.0, 0.0, ang), uv_scale=0.8)
        # Inner flame cutouts approximated with offset rings/bars silhouette
        add_box(mc, "BronzePatina", (0.0, 0.0, z_suien_bot + suien_h * 0.5), (1.16, 0.05, suien_h * 0.55), rot_euler=(0.0, 0.0, ang), uv_scale=0.8)

    # Dragon canopy (竜舎) + sacred jewel tip (宝珠) peaking cleanly at z_peak
    z_hoju_bot = z_peak - 1.35
    add_frustum(mc, "BronzePatina", (0.0, 0.0, z_hoju_bot + 0.22), 0.42, 0.34, 0.44, segments=12, uv_scale=0.6)
    add_frustum(mc, "BronzePatina", (0.0, 0.0, z_hoju_bot + 0.66), 0.34, 0.28, 0.44, segments=12, uv_scale=0.6)
    add_frustum(mc, "BronzePatina", (0.0, 0.0, z_hoju_bot + 1.11), 0.28, 0.02, 0.48, segments=12, uv_scale=0.6)


def build_pagoda(materials: dict) -> bpy.types.Object:
    """Build Toji Five-Story Pagoda (TojiPagoda) at origin, grounded flush at z=0, height=54.80m."""
    root = bpy.data.objects.new("TojiPagoda", None)
    bpy.context.scene.collection.objects.link(root)

    mc = MeshCollector("TojiPagoda", materials)

    # 1. Cut granite podium (基壇: 14.4m sq, z = 0.00..1.35m) + 4 central staircases
    podium_h = 1.35
    add_box_bounds(mc, "Granite", -7.2, 7.2, -7.2, 7.2, 0.0, podium_h - 0.14, uv_scale=2.0)
    add_box_bounds(mc, "Granite", -7.35, 7.35, -7.35, 7.35, podium_h - 0.14, podium_h, uv_scale=2.0)

    # Perimeter low fence bollards/rails matching courtyard view
    for q in range(4):
        ang = q * (math.pi * 0.5)
        ca, sa = math.cos(ang), math.sin(ang)
        # 5 granite steps on each face
        for s_idx in range(5):
            step_y = 7.2 + 0.28 * (s_idx + 0.5)
            step_h = podium_h * (1.0 - (s_idx + 1) / 5.5)
            wx = 0.0 * ca - step_y * sa
            wy = 0.0 * sa + step_y * ca
            add_box(mc, "Granite", (wx, wy, step_h * 0.5), (2.7, 0.30, step_h), rot_euler=(0.0, 0.0, ang), uv_scale=1.0)
        # Side stair cheek walls
        for cheek_x in (-1.52, 1.52):
            cy = 7.90
            wx = cheek_x * ca - cy * sa
            wy = cheek_x * sa + cy * ca
            add_box(mc, "Granite", (wx, wy, podium_h * 0.38), (0.32, 1.50, podium_h * 0.76), rot_euler=(0.0, 0.0, ang), uv_scale=1.0)

    # 2. Story 1 (初重) + Tier 1 Roof
    _add_pagoda_ground_story(mc, podium_h, 7.65)
    add_mitesaki_brackets(mc, 4.75, 7.15, 8.85, [-4.75, -1.58, 1.58, 4.75])
    add_pagoda_roof(
        mc,
        inner_half=4.55,
        eave_half=9.25,  # 18.50m total eaves width (matches PLATEAU 18.79m)
        z_top=12.60,
        z_eave=8.40,
        corner_lift=0.60,
        corner_flare=0.30,
        rafter_count_per_side=11,
    )

    # 3. Stories 2..5 (minimal Edo taper / 逓減)
    tiers = [
        # half, z_flr, z_top, bal_half, inner_roof, eave_half, roof_top, roof_eave, lift
        (4.40, 11.75, 16.50, 5.05, 4.15, 8.65, 20.80, 17.15, 0.56),
        (4.08, 20.00, 24.40, 4.70, 3.85, 8.05, 28.25, 24.95, 0.52),
        (3.75, 27.50, 31.65, 4.35, 3.55, 7.45, 35.15, 32.15, 0.48),
        # 5th roof slopes all the way into inner_half=1.10 directly beneath bronze roban (2.42m sq)
        (3.45, 34.45, 38.45, 4.02, 1.10, 6.90, 43.30, 38.90, 0.46),
    ]
    for half, z_flr, z_top, bal_half, inner_roof, eave_half, r_top, r_eave, lift in tiers:
        _add_pagoda_upper_story(mc, half, z_flr, z_top, bal_half)
        bays = [-half, -half / 3.0, half / 3.0, half]
        add_mitesaki_brackets(mc, half, z_top - 0.45, r_eave + 0.40, bays)
        add_pagoda_roof(
            mc,
            inner_half=inner_roof,
            eave_half=eave_half,
            z_top=r_top,
            z_eave=r_eave,
            corner_lift=lift,
            corner_flare=0.25,
            rafter_count_per_side=9,
        )

    # 4. Sōrin bronze/verdigris spire (z = 42.90 .. 54.80m)
    _add_sorin(mc, 42.90, 54.80)

    mc.finalize_under(root)
    return root
