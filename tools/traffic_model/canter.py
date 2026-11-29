"""Mitsubishi Fuso Canter 9代目 (2020–現行 FEB/FEC ワイドキャブ・ロング アルミバン) (`Truck`).

Logical Y-up dimensions (+X left/curb, +Y up, +Z forward):
- Overall length : 6.56 m  (Z = -3.28 .. +3.28)
- Cab width      : 2.00 m  (X = -1.00 .. +1.00; mirrors to +-1.17 m)
- Cargo box width: 2.14 m  (X = -1.07 .. +1.07)
- Overall height : 2.88 m  (cargo roof Y = 2.88 m; cab roof Y = 2.18 m + deflector to 2.85 m)
- Wheelbase      : 3.80 m  (Z_FRONT = +2.20, Z_REAR = -1.60)
- Ground contact : Y = 0.000 m on single front + dual rear tires (R = 0.37 m)

Runtime hooks:
- Object name in BLEND / GLB: `Truck`
- Cab paint material swapped at runtime: `TruckCab`
- Translucent glass material matched by `lambertize.js`: `CarGlass`
"""
import math

import bpy
from mathutils import Euler

from bus_model.geom import MeshBuilder, new_empty
from .prius import _add_loft

Z_FRONT_AXLE = 2.20
Z_REAR_AXLE = -1.60
WHEEL_RADIUS = 0.37


def _add_canter_wheel(mb, x_outer, width, side_sign, mats, is_rear_outer=False):
    """Build a 16-segment commercial steel wheel (`CarTire` + ventilated `CarHub`) around local Y=Z=0."""
    r_tire = WHEEL_RADIUS
    r_rim = 0.225
    r_ch = 0.025
    x_in = x_outer - side_sign * width
    n_seg = 16

    mb.cylinder((x_in, 0.0, 0.0), (x_outer - side_sign * r_ch, 0.0, 0.0), r_tire, n_seg, mats["CarTire"], caps=True, cap_mat=mats["CarTrim"])
    mb.cylinder(
        (x_outer - side_sign * r_ch, 0.0, 0.0),
        (x_outer, 0.0, 0.0),
        r_tire,
        n_seg,
        mats["CarTire"],
        caps=False,
        r1=r_tire - r_ch,
    )
    normal = (side_sign, 0.0, 0.0)
    mb.disc((x_outer, 0.0, 0.0), normal, r_tire - r_ch, n_seg, mats["CarTire"], uv=False, r_in=r_rim)

    if is_rear_outer:
        # Deep-dish inverted dual-wheel commercial steel rim + visible 6-lug rotation detail
        dish_in = x_outer - side_sign * 0.095
        mb.hollow_cylinder((dish_in, 0.0, 0.0), (x_outer - side_sign * 0.005, 0.0, 0.0), r_rim, r_rim - 0.016, n_seg, mats["CarHub"])
        mb.disc((dish_in, 0.0, 0.0), normal, r_rim - 0.014, n_seg, mats["CarChrome"], uv=False)
        # Protruding rear axle hub + 6 visible lug studs so rotation stands out clearly
        mb.cylinder((dish_in, 0.0, 0.0), (x_outer - side_sign * 0.015, 0.0, 0.0), 0.068, 12, mats["CarTrim"], caps=True)
        for k in range(6):
            a = k * (2.0 * math.pi / 6.0)
            p0 = (dish_in, 0.132 * math.sin(a), 0.132 * math.cos(a))
            p1 = (dish_in + side_sign * 0.028, 0.132 * math.sin(a), 0.132 * math.cos(a))
            mb.cylinder(p0, p1, 0.022, 8, mats["CarTrim"], caps=True)
    else:
        mb.disc((x_outer - side_sign * 0.014, 0.0, 0.0), normal, r_rim, n_seg, mats["CarHub"], uv=False)
        mb.disc((x_outer - side_sign * 0.002, 0.0, 0.0), normal, r_rim, n_seg, mats["CarHub"], uv=False, r_in=r_rim - 0.024)
        mb.disc((x_outer - side_sign * 0.010, 0.0, 0.0), normal, 0.068, 12, mats["CarTrim"], uv=False)
        # 6 ventilation slots + lug bolts
        for k in range(6):
            a = k * (2.0 * math.pi / 6.0)
            px = x_outer - side_sign * 0.009
            mb.disc((px, 0.135 * math.sin(a), 0.135 * math.cos(a)), normal, 0.022, 8, mats["CarTrim"], uv=False)


def _add_canter_door_glass(mb, side_sign, mats):
    """Build signature stepped Canter safety door glass (`CarGlass`) & black rubber sash (`CarTrim`)."""
    # Door glass vertices in (Z, Y) along cab side (note stepped-down front section!)
    # Ordered so (p1-p0) x (p2-p0) faces outward (side_sign, 0, 0)
    poly_zy = [
        (1.56, 1.40),
        (2.26, 1.40),
        (2.38, 1.24),
        (2.84, 1.24),
        (2.74, 1.98),
        (1.56, 1.98),
    ]
    x_trim = side_sign * 1.003
    x_glass = side_sign * 1.006
    # Outer black window frame backing (`CarTrim`)
    frame_zy = [
        (1.53, 1.37),
        (2.24, 1.37),
        (2.36, 1.21),
        (2.88, 1.21),
        (2.77, 2.02),
        (1.53, 2.02),
    ]
    pts_trim = [(x_trim, y, z) for (z, y) in frame_zy]
    pts_glass = [(x_glass, y, z) for (z, y) in poly_zy]
    if side_sign < 0:
        # On -X (driver) side: (z0 -> z1, y_lo -> y_hi) produces -X normal when CCW in (Z, Y) -> reverse for +X
        mb.poly(pts_trim, mats["CarTrim"])
        mb.poly(pts_glass, mats["CarGlass"])
    else:
        # On +X (curb) side: reverse order so outward normal points +X
        mb.poly(list(reversed(pts_trim)), mats["CarTrim"])
        mb.poly(list(reversed(pts_glass)), mats["CarGlass"])


def build(mats):
    """Build the Mitsubishi Fuso Canter 9代目 ワイド・アルミバン (`Truck`) at Blender `(13, 0, 0)`."""
    mb = MeshBuilder()

    # 1. Steel Ladder Frame Chassis, Crossmembers, Fuel/DPF Tanks & Mudflaps
    for sx in (-0.42, 0.42):
        mb.box((sx - 0.055, 0.56, -3.20), (sx + 0.055, 0.76, 3.05), mats["CarTrim"])
    for cz in (-2.95, -2.05, -1.15, -0.20, 0.75, 1.55, 2.50):
        mb.box((-0.46, 0.58, cz - 0.04), (0.46, 0.74, cz + 0.04), mats["CarTrim"])
    # Rear axle housing & differential pumpkin
    mb.cylinder((-0.66, WHEEL_RADIUS, Z_REAR_AXLE), (0.66, WHEEL_RADIUS, Z_REAR_AXLE), 0.085, 10, mats["CarTrim"])
    mb.sphere((0.0, WHEEL_RADIUS, Z_REAR_AXLE), 0.165, 10, 8, mats["CarTrim"])

    # Side chassis equipment: left (+X) diesel fuel tank, right (-X) battery box + AdBlue + DPF
    mb.box((0.54, 0.48, -0.35), (0.94, 0.84, 0.52), mats["CarTrim"])
    mb.box((0.56, 0.50, -0.33), (0.95, 0.82, 0.50), mats["CarChrome"])
    mb.box((-0.94, 0.46, -0.25), (-0.54, 0.84, 0.45), mats["CarTrim"])
    mb.box((-0.92, 0.48, 0.52), (-0.56, 0.80, 0.92), mats["CarChrome"])
    # Left & Right Spare Tire Carrier under mid-rear frame
    mb.cylinder((0.18, 0.48, -2.52), (0.18, 0.67, -2.52), 0.34, 12, mats["CarTire"])

    # Twin-rail Aluminum Side Underrun Guards (巻き込み防止装置, Z = -0.92 .. +1.50)
    for sx in (-1.0, 1.0):
        gx0, gx1 = sorted((sx * 0.99, sx * 1.05))
        for ry in (0.44, 0.62):
            mb.box((gx0, ry, -0.92), (gx1, ry + 0.065, 1.50), mats["CarChrome"])
        for bz in (-0.70, 0.40, 1.32):
            bx0, bx1 = sorted((sx * 0.50, sx * 1.01))
            mb.box((bx0, 0.42, bz - 0.03), (bx1, 0.86, bz + 0.03), mats["CarTrim"])
        # Rubber mudflaps behind front (Z=+1.76) and rear (Z=-2.10) tires
        mx0, mx1 = sorted((sx * 0.58, sx * 1.02))
        mb.box((mx0, 0.18, 1.73), (mx1, 0.58, 1.765), mats["CarTrim"])
        mb.box((mx0, 0.19, -2.12), (mx1, 0.88, -2.08), mats["CarTrim"])

    # 2. Canter 9th-Gen Wide Cab (`TruckCab`)
    # Lower cab footstep & wheel arch well cavity (`CarTrim`)
    mb.box((-0.72, 0.58, 1.44), (0.72, 1.15, 3.16), mats["CarTrim"])
    # Rear cab wall & main cab upper body above beltline (`TruckCab`)
    # Use multi-station loft so front face rakes cleanly from Y=0.72..2.18
    _add_loft(
        mb,
        [
            [(-0.98, 0.78, 1.42), (0.98, 0.78, 1.42), (1.00, 1.24, 1.42), (0.98, 2.08, 1.42), (0.86, 2.18, 1.42), (-0.86, 2.18, 1.42), (-0.98, 2.08, 1.42), (-1.00, 1.24, 1.42)],
            [(-0.98, 0.78, 1.75), (0.98, 0.78, 1.75), (1.00, 1.24, 1.75), (0.98, 2.08, 1.75), (0.86, 2.18, 1.75), (-0.86, 2.18, 1.75), (-0.98, 2.08, 1.75), (-1.00, 1.24, 1.75)],
            [(-0.98, 0.78, 2.66), (0.98, 0.78, 2.66), (1.00, 1.24, 2.66), (0.97, 2.07, 2.66), (0.85, 2.17, 2.66), (-0.85, 2.17, 2.66), (-0.97, 2.07, 2.66), (-1.00, 1.24, 2.66)],
            [(-0.96, 0.78, 3.16), (0.96, 0.78, 3.16), (0.97, 1.24, 3.16), (0.90, 2.04, 2.91), (0.80, 2.12, 2.88), (-0.80, 2.12, 2.88), (-0.90, 2.04, 2.91), (-0.97, 1.24, 3.16)],
            [(-0.88, 0.78, 3.23), (0.88, 0.78, 3.23), (0.88, 1.24, 3.23), (0.82, 1.32, 3.19), (0.76, 1.34, 3.14), (-0.76, 1.34, 3.14), (-0.82, 1.32, 3.19), (-0.88, 1.24, 3.23)],
        ],
        mats["TruckCab"],
        smooth=False,
    )
    # Cab front lower corner skirts ahead of front wheels (`TruckCab`) + dark wheel arch flares (`CarTrim`)
    for sx in (-1.0, 1.0):
        x0, x1 = sorted((sx * 0.74, sx * 0.995))
        mb.box((x0, 0.72, 2.66), (x1, 1.24, 3.19), mats["TruckCab"])
        # Footstep recess behind front wheel (`CarTrim`) + rear cab corner skirt (`TruckCab`)
        mb.box((x0, 0.44, 1.56), (sx * 0.96, 0.78, 1.78), mats["CarTrim"])
        mb.box((x0, 0.62, 1.42), (x1, 0.80, 1.56), mats["TruckCab"])
        # Dark wheel arch eyebrow flare over front wheel (Z = 1.76 .. 2.64)
        mb.box((sorted((sx * 0.95, sx * 1.015))[0], 0.72, 1.76), (sorted((sx * 0.95, sx * 1.015))[1], 0.83, 2.64), mats["CarTrim"])
        # Door shut line + vertical handle + orange side repeater + corner aero vent
        mb.box((sorted((sx * 0.995, sx * 1.003))[0], 0.78, 1.50), (sorted((sx * 0.995, sx * 1.003))[1], 2.02, 1.515), mats["CarTrim"])
        mb.box((sorted((sx * 0.99, sx * 1.015))[0], 0.96, 1.58), (sorted((sx * 0.99, sx * 1.015))[1], 1.14, 1.63), mats["CarTrim"])
        mb.box((sorted((sx * 0.99, sx * 1.015))[0], 0.86, 1.72), (sorted((sx * 0.99, sx * 1.015))[1], 0.92, 1.84), mats["CarAmber"])

    # Dark Cab Interior (`CarInteriorDark`) behind panoramic windshield & side windows
    mb.box((-0.78, 1.24, 1.65), (0.78, 1.88, 2.86), mats["CarInteriorDark"])
    mb.torus((-0.44, 1.50, 2.64), (0.0, 0.60, -0.80), 0.19, 0.020, 14, 6, mats["CarTrim"])

    # Panoramic Raked Windshield (`CarGlass`) + black gasket frame (`CarTrim`) + A-pillar trim
    # Windshield sits on slanted cab face: (Y=1.34, Z=3.20) -> (Y=2.04, Z=2.97)
    _add_loft(
        mb,
        [
            [(-0.84, 1.35, 3.10), (0.84, 1.35, 3.10), (0.88, 1.37, 3.19), (0.80, 2.02, 2.98), (-0.80, 2.02, 2.98), (-0.88, 1.37, 3.19)],
            [(-0.82, 1.35, 3.14), (0.82, 1.35, 3.14), (0.86, 1.37, 3.22), (0.78, 2.00, 3.01), (-0.78, 2.00, 3.01), (-0.86, 1.37, 3.22)],
        ],
        mats["CarGlass"],
        smooth=False,
    )
    # Matte-black windshield header, A-pillar corner sashes, and cowl base trim
    mb.box((-0.82, 2.00, 2.94), (0.82, 2.06, 3.01), mats["CarTrim"])
    mb.box((-0.89, 1.30, 3.16), (0.89, 1.37, 3.245), mats["CarTrim"])
    for sx in (-1.0, 1.0):
        mb.beam((sx * 0.89, 1.34, 3.21), (sx * 0.82, 2.04, 2.99), 0.075, 0.055, mats["CarTrim"], up=(0, 0.3, 1))
    # Twin wipers
    for wx0, wx1 in ((-0.65, -0.02), (0.06, 0.68)):
        mb.beam((wx0, 1.38, 3.225), (wx1, 1.44, 3.205), 0.025, 0.018, mats["CarTrim"], up=(0, 0, 1))

    # Signature stepped door side windows
    for sx in (-1.0, 1.0):
        _add_canter_door_glass(mb, sx, mats)

    # 3. Iconic FUSO "Black Belt" Front Mask & Deep Front Bumper
    # Full-width gloss/matte black center mask (`Y = 0.83 .. 1.24, Z = 3.242`)
    mb.box((-0.94, 0.83, 3.18), (0.94, 1.25, 3.248), mats["CarTrim"])
    # Upper black header badge bar carrying red Three-Diamond + F U S O badge
    mb.rect((0.0, 1.155, 3.251), (1, 0, 0), (0, 1, 0), 0.56, 0.14, mats["CanterFrontBadge"])
    # `CANTER` model badge on left upper Black Belt clearly outside the V-line chrome bar
    mb.rect((0.76, 1.155, 3.251), (1, 0, 0), (0, 1, 0), 0.22, 0.055, mats["CanterModelBadge"])
    # Twin V-line Chrome Bars framing the central Black Belt grille + horizontal louvers
    for sx in (-1.0, 1.0):
        mb.beam((sx * 0.64, 1.19, 3.254), (sx * 0.44, 0.86, 3.254), 0.032, 0.020, mats["CarChrome"], up=(0, 0, 1))
    for gy in (0.90, 0.97, 1.04):
        mb.box((-0.41, gy, 3.246), (0.41, gy + 0.016, 3.256), mats["CarTrim"])
    # Chrome accent bar above center intake
    mb.box((-0.44, 1.07, 3.248), (0.44, 1.095, 3.258), mats["CarChrome"])

    # Integrated Black Belt LED Headlamps + Outer Vertical Amber Turn Indicators
    for sx in (-1.0, 1.0):
        hx0, hx1 = sorted((sx * 0.56, sx * 0.86))
        mb.box((hx0, 0.89, 3.240), (hx1, 1.03, 3.256), mats["CarLight"])
        mb.box((hx0, 1.03, 3.242), (hx1, 1.055, 3.258), mats["CarLight"])  # sharp LED DRL brow
        ax0, ax1 = sorted((sx * 0.86, sx * 0.95))
        mb.box((ax0, 0.89, 3.225), (ax1, 1.055, 3.252), mats["CarAmber"])

    # Deep Wrap-Around Front Bumper (`TruckCab`) with air intake, step cutout, fog lamps & green plate
    mb.box((-0.99, 0.41, 3.16), (0.99, 0.78, 3.28), mats["TruckCab"])
    mb.box((-0.99, 0.37, 3.19), (0.99, 0.42, 3.275), mats["CarTrim"])  # lower black chin spoiler
    mb.box((-0.44, 0.45, 3.25), (0.44, 0.68, 3.284), mats["CarTrim"])  # center radiator intake
    # Front commercial green plate (`京都 100 あ 45-67`) centered at `(0, 0.565, 3.289)`
    mb.box((-0.175, 0.478, 3.268), (0.175, 0.652, 3.286), mats["CarTrim"])
    mb.rect((0.0, 0.565, 3.289), (1, 0, 0), (0, 1, 0), 0.33, 0.165, mats["PlateGreen"])
    # Recessed fog lamps at outer bumper corners
    for sx in (-1.0, 1.0):
        fx0, fx1 = sorted((sx * 0.64, sx * 0.86))
        mb.box((fx0, 0.47, 3.26), (fx1, 0.60, 3.283), mats["CarTrim"])
        lx0, lx1 = sorted((sx * 0.68, sx * 0.82))
        mb.box((lx0, 0.495, 3.276), (lx1, 0.575, 3.288), mats["CarLight"])

    # 4. Commercial Mirror Rig (Side Mirrors + Signature Curb Under-Mirror)
    for sx in (-1.0, 1.0):
        # Upper & lower mirror stay arms anchored at A-pillar (Z = 2.86..2.94)
        mb.beam((sx * 0.90, 1.98, 2.88), (sx * 1.11, 1.96, 3.04), 0.022, 0.022, mats["CarTrim"], up=(0, 1, 0))
        mb.beam((sx * 0.96, 1.32, 2.94), (sx * 1.11, 1.56, 3.04), 0.022, 0.022, mats["CarTrim"], up=(0, 1, 0))
        # Tall main commercial mirror housing (`X = +-1.07 .. +-1.17`)
        mx0, mx1 = sorted((sx * 1.06, sx * 1.17))
        mb.box((mx0, 1.58, 2.98), (mx1, 1.96, 3.07), mats["CarTrim"])
        mb.rect((sx * 1.115, 1.77, 2.978), (-1, 0, 0), (0, 1, 0), 0.092, 0.34, mats["CarChrome"])
    # Secondary wide-angle spot mirror + iconic front-left curb under-mirror (アンダーミラー)
    mb.box((1.06, 1.41, 2.99), (1.16, 1.55, 3.07), mats["CarTrim"])
    mb.beam((0.92, 2.02, 2.90), (1.12, 1.98, 3.36), 0.022, 0.022, mats["CarTrim"], up=(0, 1, 0))
    mb.cylinder((1.12, 1.94, 3.36), (1.12, 1.99, 3.36), 0.092, 12, mats["CarTrim"], cap_mat=mats["CarChrome"])

    # 5. Aerodynamic Cab Roof Wind Deflector (`TruckCab`)
    _add_loft(
        mb,
        [
            [(-0.88, 2.18, 1.44), (0.88, 2.18, 1.44), (0.94, 2.85, 1.44), (-0.94, 2.85, 1.44)],
            [(-0.84, 2.18, 1.95), (0.84, 2.18, 1.95), (0.88, 2.60, 1.95), (-0.88, 2.60, 1.95)],
            [(-0.80, 2.17, 2.62), (0.80, 2.17, 2.62), (0.82, 2.26, 2.62), (-0.82, 2.26, 2.62)],
        ],
        mats["TruckCab"],
        smooth=False,
    )

    # 6. Aluminum Van Cargo Box (`CargoWhite` corrugated siding + `CarChrome` perimeter extrusions)
    mb.box((-1.07, 0.90, -3.22), (1.07, 2.88, 1.32), mats["CargoWhite"], uv_scale=0.50, skip=("-z",))

    # Extruded Aluminum Perimeter Rails & Vertical Corner Posts (`CarChrome`)
    for sx in (-1.0, 1.0):
        rx0, rx1 = sorted((sx * 1.045, sx * 1.082))
        mb.box((rx0, 2.82, -3.235), (rx1, 2.895, 1.335), mats["CarChrome"])  # upper roof rail
        mb.box((rx0, 0.885, -3.235), (rx1, 0.96, 1.335), mats["CarChrome"])  # lower floor skirt
        mb.box((rx0, 0.885, 1.265), (rx1, 2.895, 1.335), mats["CarChrome"])  # front corner post
        mb.box((rx0, 0.885, -3.235), (rx1, 2.895, -3.165), mats["CarChrome"])  # rear portal post
        # Side safety reflectors / amber clearance markers
        for mz in (-2.95, -1.60, 0.95):
            mx_a, mx_b = sorted((sx * 1.068, sx * 1.085))
            mb.box((mx_a, 0.905, mz - 0.045), (mx_b, 0.945, mz + 0.045), mats["CarAmber"])
        # Top front amber & rear red end-outline marker lamps on cargo box corners
        mx_a, mx_b = sorted((sx * 1.00, sx * 1.07))
        mb.box((mx_a, 2.81, 1.32), (mx_b, 2.875, 1.355), mats["CarAmber"])
        mb.box((mx_a, 2.81, -3.252), (mx_b, 2.875, -3.215), mats["CarRed"])

    # Cargo box front & rear top headers (`CarChrome`)
    mb.box((-1.08, 2.82, 1.265), (1.08, 2.895, 1.335), mats["CarChrome"])
    mb.box((-1.08, 2.80, -3.235), (1.08, 2.895, -3.165), mats["CarChrome"])
    # Cargo floor sill (`CarChrome`)
    mb.box((-1.08, 0.885, -3.235), (1.08, 0.96, -3.165), mats["CarChrome"])

    # 7. Rear Double Barn Doors, Stainless Lock Rods, Step Bumper, Tail Lamps & Green Plate
    # Twin corrugated cargo door panels (`CargoWhite`) + dark center rubber weatherseal (`CarTrim`)
    mb.box((-1.045, 0.96, -3.225), (-0.015, 2.80, -3.18), mats["CargoWhite"], uv_scale=0.50)
    mb.box((0.015, 0.96, -3.225), (1.045, 2.80, -3.18), mats["CargoWhite"], uv_scale=0.50)
    mb.box((-0.018, 0.96, -3.228), (0.018, 2.80, -3.17), mats["CarTrim"])
    # 4 heavy hinges per door + 2 full-height stainless steel lock rods + latch handles (`CarChrome`)
    for sx in (-1.0, 1.0):
        hx0, hx1 = sorted((sx * 0.98, sx * 1.075))
        for hy in (1.16, 1.66, 2.16, 2.64):
            mb.box((hx0, hy - 0.025, -3.242), (hx1, hy + 0.025, -3.215), mats["CarChrome"])
        # Vertical stainless lock rod at X = +-0.30
        mb.cylinder((sx * 0.30, 1.00, -3.248), (sx * 0.30, 2.76, -3.248), 0.018, 8, mats["CarChrome"])
        # Upper/lower cam keeper lugs & central door handle latch
        for ky in (1.00, 2.76):
            mb.box((sx * 0.27, ky - 0.03, -3.256), (sx * 0.33, ky + 0.03, -3.222), mats["CarTrim"])
        lx0, lx1 = sorted((sx * 0.27, sx * 0.39))
        mb.box((lx0, 1.40, -3.260), (lx1, 1.46, -3.224), mats["CarChrome"])

    # Rubber dock bumpers & steel rear step bumper (`CarTrim` / `CarChrome`)
    mb.box((-0.94, 0.56, -3.265), (0.94, 0.68, -3.18), mats["CarChrome"])
    mb.box((-0.88, 0.58, -3.268), (0.88, 0.66, -3.24), mats["CarTrim"])
    for sx in (-1.0, 1.0):
        bx0, bx1 = sorted((sx * 0.88, sx * 1.03))
        mb.box((bx0, 0.78, -3.265), (bx1, 0.92, -3.215), mats["CarTrim"])
        # Classic Japanese 3-chamber horizontal truck tail lamps (Amber / Red / Reverse)
        tx0, tx1 = sorted((sx * 0.56, sx * 1.01))
        mb.box((tx0, 0.74, -3.245), (tx1, 0.885, -3.19), mats["CarTrim"])
        a0, a1 = sorted((sx * 0.86, sx * 0.995))
        r0, r1 = sorted((sx * 0.70, sx * 0.855))
        w0, w1 = sorted((sx * 0.575, sx * 0.695))
        mb.box((a0, 0.76, -3.252), (a1, 0.865, -3.225), mats["CarAmber"])
        mb.box((r0, 0.76, -3.252), (r1, 0.865, -3.225), mats["CarRed"])
        mb.box((w0, 0.76, -3.252), (w1, 0.865, -3.225), mats["CarLight"])

    # Rear commercial green license plate (`京都 100 あ 45-67`) centered cleanly above rear step bumper
    mb.box((0.085, 0.715, -3.252), (0.435, 0.885, -3.20), mats["CarTrim"])
    mb.rect((0.26, 0.800, -3.256), (-1, 0, 0), (0, 1, 0), 0.33, 0.165, mats["PlateGreen"])

    # 8. Build `Truck` hierarchy: root Empty -> `TruckBody` + 4 `TruckWheelPivot*` -> `TruckWheel*`
    root = new_empty("Truck", location=(13.0, 0.0, 0.0), parent=None, size=0.4)
    body_obj = mb.build("TruckBody", parent=root, smooth_angle=math.radians(35.0))
    body_obj.location = (0.0, 0.0, 0.0)

    for code, sx, is_rear in (
        ("FL", +1.0, False),
        ("FR", -1.0, False),
        ("RL", +1.0, True),
        ("RR", -1.0, True),
    ):
        px = sx * (0.810 if is_rear else 0.875)
        pz = Z_REAR_AXLE if is_rear else Z_FRONT_AXLE
        pivot = new_empty(f"TruckWheelPivot{code}", location=(px, WHEEL_RADIUS, pz), parent=root, size=0.25)
        mb_w = MeshBuilder()
        if not is_rear:
            # Front single tire (pivot |X|=0.875, width=0.22 -> outer |X|=0.985)
            _add_canter_wheel(mb_w, sx * 0.110, 0.22, sx, mats, is_rear_outer=False)
        else:
            # Dual rear tires (pivot |X|=0.810 -> inner |X|=[0.60..0.79], outer |X|=[0.83..1.02])
            _add_canter_wheel(mb_w, sx * (-0.020), 0.19, sx, mats, is_rear_outer=False)
            _add_canter_wheel(mb_w, sx * 0.210, 0.19, sx, mats, is_rear_outer=True)
        w_obj = mb_w.build(f"TruckWheel{code}", parent=pivot, smooth_angle=math.radians(35.0))
        w_obj.location = (0.0, 0.0, 0.0)
        w_obj.rotation_euler = (0.0, 0.0, 0.0)

    return root
