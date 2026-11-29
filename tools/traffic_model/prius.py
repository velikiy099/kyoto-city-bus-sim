"""Toyota Prius 50系後期 (ZVW51, 2018–2022) passenger car (`Sedan`).

Logical Y-up dimensions (+X left/curb, +Y up, +Z forward):
- Overall length : 4.54 m  (Z = -2.27 .. +2.27)
- Body width     : 1.76 m  (X = -0.88 .. +0.88; mirrors to +-0.96 m)
- Roof height    : 1.47 m  (shark-fin antenna to 1.53 m)
- Wheelbase      : 2.70 m  (Z_FRONT = +1.35, Z_REAR = -1.35)
- Ground contact : Y = 0.000 m on all 4 tires (R = 0.315 m)

Runtime hooks:
- Object name in BLEND / GLB: `Sedan`
- Body paint material swapped at runtime: `CarPaint`
- Translucent glass material matched by `lambertize.js`: `CarGlass`
"""
import math

import bpy
from mathutils import Euler, Matrix

from bus_model.geom import MeshBuilder, new_empty

Z_FRONT_AXLE = 1.35
Z_REAR_AXLE = -1.35
WHEEL_RADIUS = 0.315
WHEEL_WIDTH = 0.21
WHEEL_OUTER_X = 0.865
WHEEL_CENTER_X = WHEEL_OUTER_X - WHEEL_WIDTH * 0.5  # 0.760 m


def _add_loft(mb, stations, mat, smooth=True, cap_rear=True, cap_front=True):
    """Loft closed CCW-from-+Z rings ordered in increasing Z (rear -> front).

    All cross-section rings must have identical length and trace CCW around +Z
    so outward normals point away from the vehicle interior.
    """
    rings = []
    for st in stations:
        rings.append([mb.add_vert(p) for p in st])
    n = len(rings[0])
    for r0, r1 in zip(rings[:-1], rings[1:]):
        for i in range(n):
            j = (i + 1) % n
            mb.add_face([r0[i], r0[j], r1[j], r1[i]], mat, smooth=smooth)
    if cap_rear:
        mb.add_face(list(reversed(rings[0])), mat, smooth=False)
    if cap_front:
        mb.add_face(list(rings[-1]), mat, smooth=False)


def _body_ring(z, x_bot, y_bot, x_shd, y_shd, x_belt, y_belt, x_deck, y_deck):
    """10-point CCW cross-section ring (looking from +Z toward -Z)."""
    return [
        (-x_bot, y_bot, z),
        (x_bot, y_bot, z),
        (x_shd, y_shd, z),
        (x_belt, y_belt, z),
        (x_deck, y_deck, z),
        (-x_deck, y_deck, z),
        (-x_belt, y_belt, z),
        (-x_shd, y_shd, z),
    ]


def _add_wheel_arch_surround(mb, zc, r_arch, x_in, x_out, y_top_max, mat_paint, mat_trim):
    """Build curved fender arch spats (`CarPaint`) and inner dark arch rim (`CarTrim`) around `(zc, R)`."""
    n_seg = 12
    z_span = r_arch + 0.02
    z_a = zc - z_span
    z_b = zc + z_span
    y_bot_arch = 0.17

    for side in (-1.0, 1.0):
        xo = side * x_out
        xi = side * x_in
        pts_in = []
        pts_out = []
        for k in range(n_seg + 1):
            ang = math.pi * (1.0 - k / n_seg)  # pi (rear) -> 0 (front)
            pz = zc + math.cos(ang) * r_arch
            py = WHEEL_RADIUS + math.sin(ang) * r_arch
            if k == 0:
                pz = zc - r_arch
                py = y_bot_arch
            elif k == n_seg:
                pz = zc + r_arch
                py = y_bot_arch
            pts_in.append((xi, py, pz))
            # Outer squared surround frame point
            if k <= 3:
                oz, oy = z_a, y_bot_arch + (y_top_max - y_bot_arch) * (k / 3.0)
            elif k >= n_seg - 3:
                oz, oy = z_b, y_bot_arch + (y_top_max - y_bot_arch) * ((n_seg - k) / 3.0)
            else:
                t = (k - 3) / (n_seg - 6)
                oz = z_a + (z_b - z_a) * t
                oy = y_top_max
            pts_out.append((xo, oy, oz))

        for k in range(n_seg):
            # Inner dark wheelhouse lip
            lip_in = (xi, pts_in[k][1], pts_in[k][2])
            lip_in2 = (xi, pts_in[k + 1][1], pts_in[k + 1][2])
            lip_mid = (side * (x_out - 0.015), pts_in[k][1], pts_in[k][2])
            lip_mid2 = (side * (x_out - 0.015), pts_in[k + 1][1], pts_in[k + 1][2])
            # Painted fender flare face from arch opening out to body surface
            lip_edge = (side * (x_out - 0.005), pts_in[k][1], pts_in[k][2])
            lip_edge2 = (side * (x_out - 0.005), pts_in[k + 1][1], pts_in[k + 1][2])
            if side > 0:  # +X left side: liner faces inward toward wheel center, fender face points +X
                mb.quad(lip_in2, lip_in, lip_mid, lip_mid2, mat_trim, smooth=True)
                mb.quad(lip_edge2, lip_edge, pts_out[k], pts_out[k + 1], mat_paint, smooth=True)
            else:  # -X right side: liner faces inward toward wheel center, fender face points -X
                mb.quad(lip_in, lip_in2, lip_mid2, lip_mid, mat_trim, smooth=True)
                mb.quad(lip_edge, lip_edge2, pts_out[k + 1], pts_out[k], mat_paint, smooth=True)


def _add_wheel(mb, side_sign, mats):
    """Build 16-segment tire + recessed hub + 5-twin-spoke silver alloy wheel centered at local `(0, 0, 0)`."""
    r_tire = WHEEL_RADIUS
    r_rim = 0.215
    r_ch = 0.024
    x_out = side_sign * (WHEEL_WIDTH * 0.5)
    x_in = -x_out
    n_seg = 16

    # Outer tire barrel & inner brake backing (`CarTire` / `CarTrim`)
    mb.cylinder((x_in, 0.0, 0.0), (x_out - side_sign * r_ch, 0.0, 0.0), r_tire, n_seg, mats["CarTire"], caps=True, cap_mat=mats["CarTrim"])
    # Outer tire shoulder chamfer + sidewall ring
    mb.cylinder(
        (x_out - side_sign * r_ch, 0.0, 0.0),
        (x_out, 0.0, 0.0),
        r_tire,
        n_seg,
        mats["CarTire"],
        caps=False,
        r1=r_tire - r_ch,
    )
    normal = (side_sign, 0.0, 0.0)
    mb.disc((x_out, 0.0, 0.0), normal, r_tire - r_ch, n_seg, mats["CarTire"], uv=False, r_in=r_rim)
    # Dark brake disc/well behind spokes
    mb.disc((x_out - side_sign * 0.022, 0.0, 0.0), normal, r_rim, n_seg, mats["CarTrim"], uv=False)
    # Alloy rim outer lip
    mb.disc((x_out - side_sign * 0.002, 0.0, 0.0), normal, r_rim, n_seg, mats["CarHub"], uv=False, r_in=r_rim - 0.024)
    # Center hub cap
    mb.disc((x_out - side_sign * 0.003, 0.0, 0.0), normal, 0.052, 12, mats["CarHub"], uv=False)
    mb.disc((x_out - side_sign * 0.001, 0.0, 0.0), normal, 0.024, 12, mats["CarTrim"], uv=False)
    # 5 twin-spokes
    for k in range(5):
        base_a = k * (2.0 * math.pi / 5.0) + 0.18
        for da in (-0.11, 0.11):
            a = base_a + da
            p0 = (x_out - side_sign * 0.008, 0.044 * math.sin(a), 0.044 * math.cos(a))
            p1 = (x_out - side_sign * 0.006, (r_rim - 0.020) * math.sin(a), (r_rim - 0.020) * math.cos(a))
            mb.beam(p0, p1, 0.014, 0.018, mats["CarHub"], up=(side_sign, 0.0, 0.0))


def build(mats):
    """Build the Toyota Prius 50系後期 (`Sedan`) object at Blender location `(7, 0, 0)`."""
    mb = MeshBuilder()

    # 1. Underbody floor pan & recessed dark inner wheel wells (`CarTrim`)
    mb.box((-0.60, 0.165, -2.14), (0.60, 0.58, 2.14), mats["CarTrim"])
    for zc in (Z_REAR_AXLE, Z_FRONT_AXLE):
        mb.box((-0.85, 0.24, zc - 0.39), (-0.59, 0.675, zc + 0.39), mats["CarTrim"])
        mb.box((0.59, 0.24, zc - 0.39), (0.85, 0.675, zc + 0.39), mats["CarTrim"])

    # 2. Lower body sections (front overhang, center doors/rocker, rear overhang) in `CarPaint`
    # Center section between wheel arches (Z = -0.955 .. +0.955)
    _add_loft(
        mb,
        [
            _body_ring(-0.955, 0.78, 0.165, 0.875, 0.36, 0.880, 0.675, 0.875, 0.695),
            _body_ring(0.000, 0.78, 0.160, 0.880, 0.36, 0.880, 0.675, 0.875, 0.695),
            _body_ring(0.955, 0.78, 0.165, 0.875, 0.36, 0.880, 0.675, 0.875, 0.695),
        ],
        mats["CarPaint"],
        smooth=True,
    )
    # Matte black lower rocker molding strip along doors
    for sx in (-1.0, 1.0):
        x0, x1 = sorted((sx * 0.85, sx * 0.888))
        mb.box((x0, 0.160, -0.95), (x1, 0.215, 0.95), mats["CarTrim"])

    # Front bumper & overhang ahead of front arch (Z = +1.745 .. +2.27)
    _add_loft(
        mb,
        [
            _body_ring(1.745, 0.76, 0.170, 0.865, 0.34, 0.865, 0.62, 0.840, 0.695),
            _body_ring(2.040, 0.72, 0.180, 0.830, 0.34, 0.825, 0.56, 0.785, 0.635),
            _body_ring(2.210, 0.60, 0.205, 0.740, 0.34, 0.730, 0.49, 0.670, 0.545),
            _body_ring(2.270, 0.48, 0.250, 0.560, 0.34, 0.550, 0.42, 0.480, 0.470),
        ],
        mats["CarPaint"],
        smooth=True,
    )

    # Rear bumper & overhang behind rear arch (Z = -2.27 .. -1.745)
    _add_loft(
        mb,
        [
            _body_ring(-2.270, 0.50, 0.280, 0.640, 0.42, 0.660, 0.76, 0.630, 0.880),
            _body_ring(-2.190, 0.68, 0.230, 0.785, 0.40, 0.790, 0.82, 0.760, 0.945),
            _body_ring(-1.980, 0.75, 0.210, 0.845, 0.38, 0.855, 0.78, 0.830, 0.910),
            _body_ring(-1.745, 0.77, 0.195, 0.865, 0.38, 0.870, 0.72, 0.855, 0.695),
        ],
        mats["CarPaint"],
        smooth=True,
    )

    # Sculpted fender arch surrounds around front and rear wheel openings
    _add_wheel_arch_surround(mb, Z_FRONT_AXLE, 0.375, 0.61, 0.875, 0.695, mats["CarPaint"], mats["CarTrim"])
    _add_wheel_arch_surround(mb, Z_REAR_AXLE, 0.375, 0.61, 0.875, 0.695, mats["CarPaint"], mats["CarTrim"])

    # 3. Continuous sculpted upper beltline, hood, and quarter shoulders (Z = -2.20 .. +2.18)
    _add_loft(
        mb,
        [
            _body_ring(-2.20, 0.75, 0.86, 0.775, 0.96, 0.755, 1.03, 0.68, 1.05),
            _body_ring(-1.74, 0.84, 0.68, 0.870, 0.86, 0.855, 1.01, 0.78, 1.03),
            _body_ring(-0.95, 0.86, 0.68, 0.880, 0.86, 0.865, 0.98, 0.79, 1.00),
            _body_ring(0.00, 0.86, 0.68, 0.880, 0.85, 0.865, 0.95, 0.79, 0.96),
            _body_ring(1.05, 0.86, 0.68, 0.875, 0.84, 0.855, 0.91, 0.77, 0.92),
            _body_ring(1.42, 0.85, 0.68, 0.865, 0.79, 0.840, 0.84, 0.74, 0.86),
            _body_ring(1.80, 0.82, 0.66, 0.835, 0.72, 0.805, 0.75, 0.70, 0.77),
            _body_ring(2.14, 0.68, 0.56, 0.710, 0.60, 0.680, 0.62, 0.58, 0.64),
        ],
        mats["CarPaint"],
        smooth=True,
    )

    # 4. Dark interior cabin core (`CarInteriorDark`) behind translucent `CarGlass`
    mb.box((-0.58, 0.80, -1.25), (0.58, 1.06, 0.72), mats["CarInteriorDark"])
    # Dashboard cowl + right-hand steering wheel (kept strictly inside raked windshield)
    mb.box((-0.56, 0.88, 0.44), (0.56, 1.03, 0.78), mats["CarInteriorDark"])
    mb.torus((-0.34, 1.04, 0.44), (0.0, 0.35, -0.94), 0.135, 0.016, 14, 6, mats["CarTrim"])
    # Front & rear seatbacks + headrests (kept strictly below roof cap)
    for sz, top_y in ((0.05, 1.29), (-0.75, 1.24)):
        for sx in (-0.30, 0.30):
            mb.obox((sx, 1.08, sz), (0.38, 0.36, 0.12), mats["CarInteriorDark"], rot=Euler((-0.18, 0.0, 0.0)))
            mb.box((sx - 0.09, top_y - 0.08, sz - 0.07), (sx + 0.09, top_y, sz + 0.03), mats["CarInteriorDark"])

    # 5. Greenhouse glazing (`CarGlass`) + black window sashes (`CarTrim`) + `CarPaint` roof & pillars
    # Glass core loft (slightly recessed inside A/B/C pillars and roof rails)
    _add_loft(
        mb,
        [
            _body_ring(-2.12, 0.64, 1.03, 0.64, 1.04, 0.63, 1.06, 0.58, 1.07),
            _body_ring(-1.35, 0.74, 1.00, 0.72, 1.10, 0.66, 1.24, 0.59, 1.28),
            _body_ring(-0.55, 0.78, 0.96, 0.75, 1.14, 0.66, 1.38, 0.60, 1.43),
            _body_ring(0.05, 0.78, 0.93, 0.75, 1.14, 0.66, 1.42, 0.60, 1.45),
            _body_ring(0.38, 0.77, 0.92, 0.74, 1.12, 0.65, 1.38, 0.59, 1.41),
            _body_ring(1.16, 0.74, 0.90, 0.74, 0.92, 0.72, 0.93, 0.68, 0.94),
        ],
        mats["CarGlass"],
        smooth=True,
    )

    # Painted Roof Cap (`CarPaint`, Z = -1.25 .. +0.42)
    _add_loft(
        mb,
        [
            _body_ring(-1.26, 0.62, 1.27, 0.63, 1.29, 0.58, 1.335, 0.45, 1.355),
            _body_ring(-0.60, 0.63, 1.40, 0.64, 1.42, 0.59, 1.450, 0.46, 1.465),
            _body_ring(0.00, 0.63, 1.425, 0.64, 1.445, 0.59, 1.468, 0.46, 1.475),
            _body_ring(0.40, 0.62, 1.38, 0.63, 1.40, 0.58, 1.425, 0.45, 1.435),
        ],
        mats["CarPaint"],
        smooth=True,
    )

    # Signature Shark-Fin Antenna on rear roof (`CarPaint`)
    _add_loft(
        mb,
        [
            [(-0.032, 1.355, -1.16), (0.032, 1.355, -1.16), (0.012, 1.525, -1.16), (-0.012, 1.525, -1.16)],
            [(-0.018, 1.380, -0.96), (0.018, 1.380, -0.96), (0.006, 1.420, -0.96), (-0.006, 1.420, -0.96)],
        ],
        mats["CarPaint"],
        smooth=False,
    )

    # A-Pillars (`CarPaint` outer + `CarTrim` inner bezel) & C-Pillar lower sills
    for sx in (-1.0, 1.0):
        mb.beam((sx * 0.76, 0.92, 1.15), (sx * 0.615, 1.405, 0.39), 0.055, 0.045, mats["CarPaint"], up=(sx * 0.5, 0.8, 0.0))
        # Black B-pillar & window sash bar
        mb.beam((sx * 0.77, 0.94, -0.02), (sx * 0.635, 1.435, -0.04), 0.085, 0.035, mats["CarTrim"], up=(sx, 0.2, 0.0))
        # Signature Prius floating black C-pillar garnish flush along rear quarter window sill
        mb.beam((sx * 0.70, 1.08, -1.35), (sx * 0.64, 1.065, -2.06), 0.042, 0.055, mats["CarTrim"], up=(sx * 0.2, 0.98, 0.0))
        # Roof side trim drip strip (`CarTrim`)
        mb.beam((sx * 0.625, 1.40, 0.39), (sx * 0.62, 1.30, -1.24), 0.024, 0.022, mats["CarTrim"], up=(0, 1, 0))
        # Upper rear hatch side pillar frame (`CarTrim`)
        mb.beam((sx * 0.62, 1.29, -1.24), (sx * 0.60, 1.08, -2.14), 0.048, 0.036, mats["CarTrim"], up=(0, 1, 0))
        # Front/rear door shut lines + flush door handles
        mb.box((sx * 0.878, 0.24, -0.022), (sx * 0.882, 0.94, -0.018), mats["CarTrim"])
        mb.box((sx * 0.868, 0.26, 0.942), (sx * 0.873, 0.90, 0.947), mats["CarTrim"])
        mb.box((sx * 0.868, 0.80, 0.06), (sx * 0.892, 0.835, 0.24), mats["CarPaint"])
        mb.box((sx * 0.862, 0.82, -0.78), (sx * 0.886, 0.855, -0.60), mats["CarPaint"])

    # Side mirrors on front door shoulders (`CarPaint` upper shell + `CarTrim` lower & stalk + `CarChrome` mirror)
    for sx in (-1.0, 1.0):
        mb.beam((sx * 0.84, 0.91, 0.70), (sx * 0.92, 0.96, 0.64), 0.045, 0.032, mats["CarTrim"], up=(0, 1, 0))
        x_m0, x_m1 = sorted((sx * 0.86, sx * 0.975))
        mb.box((x_m0, 0.935, 0.56), (x_m1, 0.985, 0.675), mats["CarTrim"])
        mb.box((x_m0, 0.985, 0.56), (x_m1, 1.035, 0.675), mats["CarPaint"])
        # Mirror face facing -Z
        mb.rect((sx * 0.918, 0.985, 0.558), (-1, 0, 0), (0, 1, 0), 0.105, 0.088, mats["CarChrome"])

    # Windshield wipers (`CarTrim`)
    for wx0, wx1 in ((-0.52, 0.02), (0.04, 0.56)):
        mb.beam((wx0, 0.945, 1.11), (wx1, 0.965, 1.05), 0.024, 0.018, mats["CarTrim"], up=(0, 1, 0))

    # 6. 50系後期 Front Fascia (Horizontal LED headlamps, Toyota emblem, wide grille, plate)
    # Center black emblem bezel + Toyota Hybrid Emblem
    mb.box((-0.095, 0.50, 2.215), (0.095, 0.595, 2.274), mats["CarTrim"])
    mb.rect((0.0, 0.548, 2.277), (1, 0, 0), (0, 1, 0), 0.135, 0.092, mats["ToyotaEmblem"])

    # Wide trapezoidal lower front intake grille (`CarTrim`) + horizontal louvers protruding flush from bumper nose
    mb.box((-0.47, 0.25, 2.210), (0.47, 0.44, 2.275), mats["CarTrim"])
    for gy in (0.28, 0.34, 0.40):
        mb.box((-0.45, gy, 2.266), (0.45, gy + 0.016, 2.280), mats["CarChrome" if gy == 0.40 else "CarTrim"])
    # Front Japanese white license plate (`京都 330 せ 50-51`)
    mb.box((-0.172, 0.275, 2.265), (0.172, 0.448, 2.283), mats["CarTrim"])
    mb.rect((0.0, 0.362, 2.286), (1, 0, 0), (0, 1, 0), 0.33, 0.165, mats["PlateWhite"])

    # Horizontal sharp 50系後期 LED headlamps (tucked flush into bumper/hood slope) & lower fog/DRL accents
    for sx in (-1.0, 1.0):
        hx0, hx1 = sorted((sx * 0.40, sx * 0.77))
        mb.obox((0.5 * (hx0 + hx1), 0.548, 2.075), (0.35, 0.068, 0.14), mats["CarTrim"], rot=Euler((0.20, sx * -0.34, 0.0)))
        mb.obox((0.5 * (hx0 + hx1), 0.550, 2.098), (0.32, 0.046, 0.115), mats["CarLight"], rot=Euler((0.20, sx * -0.34, 0.0)))
        # Outer amber turn accent recessed into fender corner
        mb.obox((sx * 0.755, 0.562, 1.995), (0.070, 0.030, 0.085), mats["CarAmber"], rot=Euler((0.18, sx * -0.48, 0.0)))
        # Vertical bumper fog/DRL trim pocket proud of bumper cheek
        mb.obox((sx * 0.66, 0.32, 2.145), (0.11, 0.15, 0.06), mats["CarTrim"], rot=Euler((0.0, sx * -0.55, 0.0)))
        mb.obox((sx * 0.67, 0.32, 2.155), (0.032, 0.11, 0.05), mats["CarLight"], rot=Euler((0.0, sx * -0.55, 0.0)))

    # 7. 50系後期 Rear Fascia (Split hatch glass, Kammback spoiler, horizontal tail lamps, diffuser, plate)
    # Matte-black Kammback rear spoiler deck + center high-mount LED brake lamp
    mb.box((-0.72, 1.035, -2.265), (0.72, 1.080, -2.145), mats["CarTrim"])
    mb.box((-0.18, 1.050, -2.269), (0.18, 1.072, -2.255), mats["CarRed"])
    # Vertical lower rear hatch glass beneath spoiler (`CarGlass`)
    mb.box((-0.66, 0.885, -2.245), (0.66, 1.035, -2.165), mats["CarGlass"])

    # Horizontal 50系後期 rear combination lamps (`CarRed` + clear reverse/turn bar `CarLight`)
    for sx in (-1.0, 1.0):
        tx0, tx1 = sorted((sx * 0.28, sx * 0.76))
        mb.obox((0.5 * (tx0 + tx1), 0.835, -2.235), (0.46, 0.088, 0.095), mats["CarTrim"], rot=Euler((0.0, sx * 0.14, 0.0)))
        mb.obox((0.5 * (tx0 + tx1), 0.838, -2.250), (0.43, 0.064, 0.085), mats["CarRed"], rot=Euler((0.0, sx * 0.14, 0.0)))
        # Inner white reverse/signal lens bar
        rx0, rx1 = sorted((sx * 0.32, sx * 0.55))
        mb.obox((0.5 * (rx0 + rx1), 0.822, -2.260), (0.21, 0.026, 0.065), mats["CarLight"], rot=Euler((0.0, sx * 0.14, 0.0)))
        # Lower bumper reflector
        rf0, rf1 = sorted((sx * 0.50, sx * 0.65))
        mb.box((rf0, 0.31, -2.275), (rf1, 0.345, -2.240), mats["CarRed"])

    # Rear center dark bezel + Toyota Hybrid Emblem (proud of rear bumper Z = -2.270)
    mb.box((-0.085, 0.78, -2.274), (0.085, 0.875, -2.220), mats["CarTrim"])
    mb.rect((0.0, 0.828, -2.277), (-1, 0, 0), (0, 1, 0), 0.125, 0.086, mats["ToyotaEmblem"])

    # Rear Japanese white license plate (`京都 330 せ 50-51`) proud of rear bumper Z = -2.270
    mb.box((-0.172, 0.495, -2.276), (0.172, 0.668, -2.235), mats["CarTrim"])
    mb.rect((0.0, 0.582, -2.279), (-1, 0, 0), (0, 1, 0), 0.33, 0.165, mats["PlateWhite"])

    # Lower rear matte-black diffuser
    mb.box((-0.60, 0.22, -2.276), (0.60, 0.325, -2.14), mats["CarTrim"])

    # 8. Build `Sedan` hierarchy: root Empty -> `SedanBody` + 4 `SedanWheelPivot*` -> `SedanWheel*`
    root = new_empty("Sedan", location=(7.0, 0.0, 0.0), parent=None, size=0.4)
    body_obj = mb.build("SedanBody", parent=root, smooth_angle=math.radians(38.0))
    body_obj.location = (0.0, 0.0, 0.0)

    wheel_specs = (
        ("FL", +1.0, Z_FRONT_AXLE),
        ("FR", -1.0, Z_FRONT_AXLE),
        ("RL", +1.0, Z_REAR_AXLE),
        ("RR", -1.0, Z_REAR_AXLE),
    )
    for code, sx, zc in wheel_specs:
        pivot = new_empty(
            f"SedanWheelPivot{code}",
            location=(sx * WHEEL_CENTER_X, WHEEL_RADIUS, zc),
            parent=root,
            size=0.22,
        )
        mb_w = MeshBuilder()
        _add_wheel(mb_w, sx, mats)
        w_obj = mb_w.build(f"SedanWheel{code}", parent=pivot, smooth_angle=math.radians(38.0))
        w_obj.location = (0.0, 0.0, 0.0)
        w_obj.rotation_euler = (0.0, 0.0, 0.0)

    return root
