"""Kyoto City Bus standard unsheltered stop pole (`BusStopPole`).

Real-world reference features (`step_8_shot_1.png`, `step_46_shot_1.png`):
- Weighted stepped concrete pedestal base (`R = 0.21 m, H = 0.16 m`)
- Brushed-stainless twin vertical pipes + wrap-around P-head support hoop
- Iconic cerulean-blue asymmetric P-shaped (`ダルマ` / comma) sign head with `市バス` crest
- Eye-level brushed-stainless timetable & route map cabinet
- Clamped vertical off-white stop-name blade (`PoleSignBoard`, double-sided `+-X`)
  and road-facing compact header plate (`PoleSignFront`, `+Z`)

Local coordinate contract:
- Origin `(0, 0, 0)` on ground (`Y = 0`), `+Z` facing roadway, `-X` facing approaching bus.
"""
import math

from bus_model.geom import MeshBuilder


def _add_p_sign_slab(mb, x0, x1, mat_rim, mat_body, mat_face):
    """Build asymmetric P/comma sign head thickness along X with circular blue face on `+-X`."""
    # Rear neck base + circular upper disk (centered around Z=+0.02, Y=2.16, R=0.225)
    cx, cy, cz = 0.0, 2.16, 0.02
    r_disk = 0.225
    # Solid cerulean blue neck block connecting rear pipe (Z=-0.125, Y=1.82) smoothly into lower circle
    mb.box((x0, 1.82, -0.155), (x1, 2.08, -0.02), mat_body)
    # Circular head barrel (`StopSteel` outer stainless rim) + proud blue face discs
    mb.cylinder((x0, cy, cz), (x1, cy, cz), r_disk, 24, mat_rim, caps=True)
    r_face = r_disk - 0.012
    mb.disc((x1 + 0.002, cy, cz), (1, 0, 0), r_face, 24, mat_face, uv=True, u_axis=(0, 0, -1), v_axis=(0, 1, 0))
    mb.disc((x0 - 0.002, cy, cz), (-1, 0, 0), r_face, 24, mat_face, uv=True, u_axis=(0, 0, 1), v_axis=(0, 1, 0))


def build(mats):
    """Build `BusStopPole` at Blender `(0, 0, 0)` (`Y_up` = 0..2.44 m)."""
    mb = MeshBuilder()

    # 1. Stepped chamfered concrete pedestal base (`StopBaseConcrete`) + stainless pipe collars
    mb.cylinder((0.0, 0.00, 0.0), (0.0, 0.12, 0.0), 0.215, 20, mats["StopBaseConcrete"], caps=True)
    mb.cylinder((0.0, 0.12, 0.0), (0.0, 0.16, 0.0), 0.215, 20, mats["StopBaseConcrete"], caps=True, r1=0.175)
    for zp in (-0.125, 0.125):
        mb.cylinder((0.0, 0.155, zp), (0.0, 0.195, zp), 0.036, 12, mats["StopSteel"], caps=True)

    # 2. Brushed stainless steel twin upright pipes (`R = 0.019 m`)
    # Front pipe (road/sidewalk edge Z=+0.125) rises to top of capsule blade Y = 1.84 m
    mb.cylinder((0.0, 0.16, 0.125), (0.0, 1.84, 0.125), 0.019, 12, mats["StopSteel"], caps=True)
    # Rear pipe (Z=-0.125) rises to Y=2.16 and arches cleanly over the P-head perimeter
    hoop_pts = [(0.0, 0.16, -0.125), (0.0, 1.98, -0.195)]
    cy_h, cz_h, r_h = 2.16, 0.02, 0.244
    for k in range(13):
        ang = math.radians(175.0 - k * (205.0 / 12.0))
        hoop_pts.append((0.0, cy_h + r_h * math.sin(ang), cz_h - r_h * math.cos(ang)))
    mb.tube(hoop_pts, 0.019, 10, mats["StopSteel"], caps=True)

    # 3. Iconic Kyoto City Bus Blue P-shaped `市バス` Head (`Y = 1.82 .. 2.385 m`)
    _add_p_sign_slab(mb, -0.020, 0.020, mats["StopSteel"], mats["StopBlueBody"], mats["StopBlueHead"])

    # 4. Eye-level Brushed-Stainless Timetable & Route Map Cabinet (`Y = 0.72 .. 1.56 m`)
    mb.box((-0.044, 0.72, -0.145), (0.044, 1.56, 0.145), mats["StopSteel"])
    # Slight sloped top rain visor
    mb.box((-0.056, 1.55, -0.155), (0.056, 1.585, 0.155), mats["StopSteel"])
    # Recessed timetable sheet faces (`+-X`)
    mb.rect((0.046, 1.14, 0.0), (0, 0, -1), (0, 1, 0), 0.26, 0.76, mats["StopTimetable"])
    mb.rect((-0.046, 1.14, 0.0), (0, 0, 1), (0, 1, 0), 0.26, 0.76, mats["StopTimetable"])

    # 5. Clamped Vertical Stop-Name Capsule Blade (`PoleSignBoard`, perpendicular to timetable: facing `+-Z`)
    mb.box((-0.115, 1.02, 0.155), (0.115, 1.76, 0.179), mats["StopSteel"])
    # Horizontal stainless mounting clamps connecting front pipe (`Z = +0.125`) to capsule back (`Z = +0.158`)
    for cy_c in (1.12, 1.64):
        mb.box((-0.028, cy_c - 0.016, 0.105), (0.028, cy_c + 0.016, 0.160), mats["StopSteel"])
    # Rounded capsule top/bottom caps on stop blade (`StopSteel`, Z-axis cylinder)
    mb.cylinder((0.0, 1.76, 0.155), (0.0, 1.76, 0.179), 0.115, 16, mats["StopSteel"], caps=True)
    mb.cylinder((0.0, 1.02, 0.155), (0.0, 1.02, 0.179), 0.115, 16, mats["StopSteel"], caps=True)
    # Dynamic stop-name sign decals facing `+Z` (roadway) and `-Z` (sidewalk)
    mb.rect((0.0, 1.39, 0.181), (1, 0, 0), (0, 1, 0), 0.215, 0.72, mats["PoleSignBoard"])
    mb.rect((0.0, 1.39, 0.153), (-1, 0, 0), (0, 1, 0), 0.215, 0.72, mats["PoleSignBoard"])

    # 6. Road-facing Compact Header Sign (`PoleSignFront`, mounted cleanly on lower cabinet face below capsule)
    mb.box((-0.145, 0.73, 0.140), (0.145, 0.87, 0.172), mats["StopSteel"])
    mb.rect((0.0, 0.80, 0.174), (1, 0, 0), (0, 1, 0), 0.27, 0.125, mats["PoleSignFront"])

    obj = mb.build("BusStopPole", parent=None, smooth_angle=math.radians(38.0))
    obj.location = (0.0, 0.0, 0.0)
    return obj
