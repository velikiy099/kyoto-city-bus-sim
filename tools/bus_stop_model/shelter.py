"""Kyoto City Bus 'Kyoto Model' sheltered bus stop (`BusStopShelter`, 京都モデル上屋・B-Stop).

Real-world reference features (`step_15_shot_1.png`, `step_21_shot_1.png`, `step_33_shot_1.png`):
- Single-row roadway-side (`Z = -0.16`) cantilevered dark bronze-charcoal steel columns,
  opening the cantilevered roof inward toward the sidewalk (`-Z`) so the bench & glass shield
  waiting passengers along the curb edge without rear-side obstruction.
- Sloped glass canopy (`Y = 2.48 m` roadway gutter -> `2.68 m` sidewalk fascia) with 18 ceiling louvers
- Tempered glass windbreak + Machiya vertical cedar `kōshi` lattice along the roadway side (`Z = -0.16`)
- Cantilevered horizontal cedar wood-slat bench with 2 dark steel U-shaped armrests facing sidewalk (`-Z`)
- Upstream perpendicular Mupi backlit poster cabinet (`StopAdPoster`)
- Integrated boarding-bay dark-bronze header signboard (`ShelterSignMain` on `-Z` & `+Z`) + timetable (`-Z`),
  plus perpendicular roof-edge fascia blade sign (`ShelterSignBlade`, `+-X` along street)

Local coordinate contract:
- Ground at `Y = 0`, footprint `X in [-3.40, +0.62]` (`4.00 m`), `Z in [-1.70, -0.05]` (`1.65 m` deep).
- `+Z` faces roadway, `-Z` into sidewalk, `-X` faces approaching bus, `+X` downstream.
"""
import math

from bus_model.geom import MeshBuilder, yup_to_blender_pos


def build(mats):
    """Build `BusStopShelter` at Blender `(5, 0, 0)`."""
    mb = MeshBuilder()

    # 1. Roadway-Side Cantilever Columns (`X = -2.10, -0.16, +0.52`, `Z = -0.16`, `Y = 0 .. 2.50 m`)
    for cx in (-2.10, -0.16, 0.52):
        mb.box((cx - 0.09, 0.00, -0.25), (cx + 0.09, 0.045, -0.07), mats["StopBaseConcrete"])
        mb.box((cx - 0.055, 0.045, -0.215), (cx + 0.055, 2.50, -0.105), mats["StopBronze"])

    # Roadway-side longitudinal roof gutter beam (`Z = -0.24 .. -0.08`, `Y = 2.42 .. 2.51 m`)
    mb.box((-3.36, 2.42, -0.24), (0.60, 2.51, -0.08), mats["StopBronze"])
    # Open sidewalk-side roof fascia beam (`Z = -1.70 .. -1.62`, `Y = 2.61 .. 2.70 m`)
    mb.box((-3.36, 2.61, -1.70), (0.60, 2.70, -1.62), mats["StopBronze"])

    # 4 cantilevered main roof arms sloping UP from roadway (`Z=-0.12, Y=2.465`) toward sidewalk (`Z=-1.68, Y=2.655`)
    for ax in (-3.26, -2.10, -0.16, 0.52):
        mb.beam((ax, 2.465, -0.12), (ax, 2.655, -1.68), 0.065, 0.085, mats["StopBronze"], up=(0, 1, 0))

    # 18 transverse dark-bronze `hisashi` ceiling louvers (`X = -3.12 .. +0.38`)
    n_louvers = 18
    for k in range(n_louvers):
        lx = -3.12 + k * (3.50 / (n_louvers - 1))
        if any(abs(lx - ax) < 0.06 for ax in (-2.10, -0.16)):
            continue
        mb.beam((lx, 2.455, -0.16), (lx, 2.640, -1.64), 0.022, 0.055, mats["StopBronze"], up=(0, 1, 0))

    # Sloped tempered glass canopy slab (`StopRoofGlass`)
    # Top face (+Y normal): Z=-0.05 (Y=2.525) -> Z=-1.70 (Y=2.715)
    mb.quad(
        (-3.38, 2.525, -0.05), (0.62, 2.525, -0.05), (0.62, 2.715, -1.70), (-3.38, 2.715, -1.70),
        mats["StopRoofGlass"],
    )
    # Underside face (-Y normal)
    mb.quad(
        (-3.38, 2.700, -1.70), (0.62, 2.700, -1.70), (0.62, 2.510, -0.05), (-3.38, 2.510, -0.05),
        mats["StopRoofGlass"],
    )
    # Recessed soffit LED light strip under canopy (`StopLamp`)
    mb.beam((-2.95, 2.545, -0.88), (0.35, 2.545, -0.88), 0.06, 0.025, mats["StopLamp"], up=(0, 1, 0))

    # 2. Roadway-Side Clear Tempered Glass Windbreak (`X = -2.04 .. -0.22, Z = -0.16`)
    mb.box((-2.045, 0.20, -0.19), (-0.215, 0.26, -0.13), mats["StopBronze"])  # bottom rail
    mb.box((-2.045, 2.34, -0.19), (-0.215, 2.40, -0.13), mats["StopBronze"])  # top rail
    mb.box((-1.15, 0.26, -0.18), (-1.11, 2.34, -0.14), mats["StopBronze"])    # center mullion
    mb.box((-2.04, 1.08, -0.175), (-0.22, 1.13, -0.145), mats["StopBronze"])  # mid safety bar
    mb.box((-2.04, 0.26, -0.172), (-0.22, 2.34, -0.148), mats["StopGlass"])

    # 3. Roadway-Side Machiya Vertical Cedar `Kōshi` Lattice Screen (`X = -0.10 .. +0.46, Z = -0.16`)
    mb.box((-0.11, 0.12, -0.19), (0.47, 0.18, -0.13), mats["StopBronze"])
    mb.box((-0.11, 2.36, -0.19), (0.47, 2.42, -0.13), mats["StopBronze"])
    for k in range(7):
        kx = -0.06 + k * 0.082
        mb.box((kx - 0.016, 0.18, -0.185), (kx + 0.016, 2.36, -0.14), mats["StopWood"])

    # 4. Cantilevered Horizontal Wood-Slat Bench Facing Sidewalk (`-Z`, `X = -1.96 .. -0.28, Y = 0.45 m`)
    for bx in (-1.82, -1.13, -0.42):
        mb.box((bx - 0.03, 0.36, -0.70), (bx + 0.03, 0.43, -0.20), mats["StopBronze"])
    for k in range(4):
        sz = -0.30 - k * 0.105
        mb.box((-1.96, 0.43, sz - 0.042), (-0.28, 0.47, sz + 0.042), mats["StopWood"])
    # 2 dark bronze U-shaped loop armrests (`X = -1.62` and `-0.62`, `Z = -0.66 .. -0.32`)
    for ax in (-1.62, -0.62):
        mb.box((ax - 0.016, 0.46, -0.35), (ax + 0.016, 0.62, -0.32), mats["StopBronze"])
        mb.box((ax - 0.016, 0.46, -0.66), (ax + 0.016, 0.62, -0.63), mats["StopBronze"])
        mb.box((ax - 0.018, 0.60, -0.66), (ax + 0.018, 0.635, -0.32), mats["StopBronze"])

    # 5. Integrated Boarding-Bay Kyoto Model Header Signboard (`ShelterSignMain`) & Timetable
    # Mounted inward of the kōshi screen (`Z = -0.31 .. -0.22`): waiting passengers read timetable/header (`-Z`),
    # while road-facing `+Z` header box also shows `ShelterSignMain` to stopped buses!
    mb.box((-0.14, 0.54, -0.31), (0.52, 2.38, -0.22), mats["StopBronze"])
    mb.rect((0.19, 2.13, -0.314), (-1, 0, 0), (0, 1, 0), 0.62, 0.40, mats["ShelterSignMain"])
    mb.rect((0.19, 1.22, -0.314), (-1, 0, 0), (0, 1, 0), 0.56, 1.24, mats["StopTimetable"])
    mb.box((-0.14, 1.91, -0.145), (0.52, 2.35, -0.115), mats["StopBronze"])
    mb.rect((0.19, 2.13, -0.111), (1, 0, 0), (0, 1, 0), 0.62, 0.40, mats["ShelterSignRoad"])

    # 6. Perpendicular Roof-Edge Fascia Blade Sign (`ShelterSignBlade`, elevated cleanly above sloped roof)
    # Rear gusset (roadway side, lower roof Y=2.50) & front gusset (sidewalk side, Y=2.69)
    mb.box((0.555, 2.49, -0.26), (0.605, 2.74, -0.16), mats["StopBronze"])
    mb.box((0.555, 2.66, -1.46), (0.605, 2.74, -1.36), mats["StopBronze"])
    mb.box((0.555, 2.725, -1.52), (0.605, 2.955, -0.14), mats["StopBronze"])
    mb.rect((0.552, 2.840, -0.83), (0, 0, 1), (0, 1, 0), 1.32, 0.21, mats["ShelterSignBlade"])
    mb.rect((0.608, 2.840, -0.83), (0, 0, -1), (0, 1, 0), 1.32, 0.21, mats["ShelterSignBlade"])

    # 7. Upstream Perpendicular Mupi Advertising Lightbox (`X = -3.26, Z = -1.58 .. -0.32`)
    for lz in (-1.40, -0.50):
        mb.box((-3.33, 0.00, lz - 0.07), (-3.19, 0.04, lz + 0.07), mats["StopBaseConcrete"])
        mb.box((-3.31, 0.04, lz - 0.05), (-3.21, 0.34, lz + 0.05), mats["StopBronze"])
    mb.box((-3.35, 0.32, -1.58), (-3.17, 2.46, -0.32), mats["StopBronze"])
    mb.rect((-3.354, 1.39, -0.95), (0, 0, 1), (0, 1, 0), 1.12, 1.94, mats["StopAdPoster"])
    mb.rect((-3.166, 1.39, -0.95), (0, 0, -1), (0, 1, 0), 1.12, 1.94, mats["StopAdPoster"])

    obj = mb.build("BusStopShelter", parent=None, smooth_angle=math.radians(35.0))
    obj.location = yup_to_blender_pos((5.0, 0.0, 0.0))
    return obj
