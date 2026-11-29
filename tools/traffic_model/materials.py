"""Materials and packed PNG textures for NPC traffic vehicles (Prius & Canter).

Runtime contracts:
- `CarPaint` on `Sedan` is dynamically cloned & recolored in `src/world/traffic/vehicleModels.js`.
- `TruckCab` on `Truck` is dynamically cloned & recolored in `src/world/traffic/vehicleModels.js`.
- `CarGlass` is replaced with translucent `MeshLambertMaterial` by `src/util/lambertize.js`.
"""
import math

import bpy
import numpy as np

from bus_model.materials import Canvas, _make_mat, hex_to_srgb_rgba

TRAFFIC_MATERIALS = frozenset({
    "CarAmber",
    "CarChrome",
    "CarGlass",
    "CarHub",
    "CarInteriorDark",
    "CarLight",
    "CarPaint",
    "CarRed",
    "CarTire",
    "CarTrim",
    "CargoWhite",
    "CanterFrontBadge",
    "CanterModelBadge",
    "PlateGreen",
    "PlateWhite",
    "ToyotaEmblem",
    "TruckCab",
})


def _oval_ring(cv, cx, cy, rx, ry, thickness, hex_color):
    """Draw a smooth filled elliptical ring on a `Canvas` (coords in [0..1])."""
    px, py = cx * cv.W, cy * cv.H
    arx, ary = max(rx * cv.W, 1.0), max(ry * cv.H, 1.0)
    t_px = max(thickness * min(cv.W, cv.H), 1.0)
    irx, iry = max(arx - t_px, 0.5), max(ary - t_px, 0.5)
    ix0 = max(0, int(px - arx - 2))
    ix1 = min(cv.W, int(px + arx + 3))
    iy0 = max(0, int(py - ary - 2))
    iy1 = min(cv.H, int(py + ary + 3))
    if ix1 <= ix0 or iy1 <= iy0:
        return
    yy, xx = np.ogrid[iy0:iy1, ix0:ix1]
    dx = xx + 0.5 - px
    dy = yy + 0.5 - py
    out_val = (dx / arx) ** 2 + (dy / ary) ** 2
    in_val = (dx / irx) ** 2 + (dy / iry) ** 2
    m = (out_val <= 1.0) & (in_val >= 1.0)
    cv.buf[iy0:iy1, ix0:ix1][m] = np.array(hex_to_srgb_rgba(hex_color, 1.0), dtype=np.float32)


def _build_plate_private():
    """Japanese private white plate: 京都 330 / せ 50-51 (`tex_plate_private`)."""
    cv = Canvas(256, 128, bg_hex="#F4F6F4")
    cv.border(0.02, 0.04, 0.98, 0.96, 0.025, "#175935")
    cv.circle(0.18, 0.84, 0.025, "#A8B2AC")
    cv.circle(0.82, 0.84, 0.025, "#A8B2AC")
    cv.text("京都 330", 0.50, 0.73, 0.62, 0.23, "#175935", bold=True)
    cv.text("せ", 0.14, 0.34, 0.15, 0.26, "#175935", bold=True)
    cv.text("50-51", 0.59, 0.34, 0.70, 0.45, "#175935", bold=True)
    return cv.to_image("tex_plate_private")


def _build_plate_commercial():
    """Japanese commercial green plate: 京都 100 / あ 45-67 (`tex_plate_commercial`)."""
    cv = Canvas(256, 128, bg_hex="#134629")
    cv.border(0.02, 0.04, 0.98, 0.96, 0.025, "#F4F7F5")
    cv.circle(0.18, 0.84, 0.025, "#B8C0BC")
    cv.circle(0.82, 0.84, 0.025, "#B8C0BC")
    cv.text("京都 100", 0.50, 0.73, 0.62, 0.23, "#F4F7F5", bold=True)
    cv.text("あ", 0.14, 0.34, 0.15, 0.26, "#F4F7F5", bold=True)
    cv.text("45-67", 0.59, 0.34, 0.70, 0.45, "#F4F7F5", bold=True)
    return cv.to_image("tex_plate_commercial")


def _build_toyota_emblem():
    """Hybrid blue halo + 3 interlocking silver Toyota ovals on dark trim (`tex_toyota_emblem`)."""
    cv = Canvas(128, 128, bg_hex="#181B20")
    # Subtle Toyota Hybrid blue halo backdrop
    _oval_ring(cv, 0.50, 0.50, 0.44, 0.33, 0.045, "#1D63B8")
    # Outer silver oval
    _oval_ring(cv, 0.50, 0.50, 0.39, 0.28, 0.055, "#E2E8F0")
    # Vertical inner oval
    _oval_ring(cv, 0.50, 0.50, 0.115, 0.27, 0.048, "#E2E8F0")
    # Top horizontal inner oval
    _oval_ring(cv, 0.50, 0.62, 0.27, 0.095, 0.045, "#E2E8F0")
    return cv.to_image("tex_toyota_emblem")


def _draw_three_diamonds(cv, cx, cy, r, hex_color):
    """Draw the Mitsubishi Fuso Three-Diamond mark centered around `(cx, cy)`."""
    for deg in (90, 210, 330):
        a = math.radians(deg)
        ux, uy = math.cos(a), math.sin(a)
        px, py = -uy, ux
        # Account for canvas aspect ratio so diamonds are equilateral in pixels
        aspect = cv.W / float(cv.H)
        rx_scale = 1.0 / aspect
        hw = r * 0.27
        p0 = (cx + 0.02 * r * ux * rx_scale, cy + 0.02 * r * uy)
        p1 = (cx + (0.50 * r * ux + hw * px) * rx_scale, cy + 0.50 * r * uy + hw * py)
        p2 = (cx + r * ux * rx_scale, cy + r * uy)
        p3 = (cx + (0.50 * r * ux - hw * px) * rx_scale, cy + 0.50 * r * uy - hw * py)
        cv.poly([p0, p1, p2, p3], hex_color)


def _build_canter_front_badge():
    """FUSO Black Belt header strip: red Three-Diamond + silver 'F U S O' (`tex_fuso_canter_badge`)."""
    cv = Canvas(512, 128, bg_hex="#181B20")
    _draw_three_diamonds(cv, 0.20, 0.46, 0.36, "#DC2626")
    cv.text("F U S O", 0.58, 0.50, 0.56, 0.54, "#E5EAF0", bold=True)
    return cv.to_image("tex_fuso_canter_badge")


def _build_canter_model_badge():
    """Silver 'CANTER' model nameplate on dark trim (`tex_canter_badge`)."""
    cv = Canvas(256, 64, bg_hex="#181B20")
    cv.text("CANTER", 0.50, 0.50, 0.86, 0.62, "#DCE3EC", bold=True)
    return cv.to_image("tex_canter_badge")


def _build_canter_cargo_siding():
    """Corrugated silver-white aluminum van siding (`tex_canter_cargo`)."""
    cv = Canvas(256, 256, bg_hex="#E6EAEE", ss=1)
    # Horizontal corrugated ribs (16 ribs across V=0..1)
    for k in range(16):
        y0 = k / 16.0
        cv.rect(0.0, y0, 1.0, y0 + 0.015, "#CFD6DE")
        cv.rect(0.0, y0 + 0.015, 1.0, y0 + 0.036, "#EEF2F6")
        cv.rect(0.0, y0 + 0.036, 1.0, y0 + 0.0625, "#E3E8EE")
    # Vertical panel joints + subtle rivets every 0.25 U
    for u in (0.005, 0.25, 0.50, 0.75, 0.995):
        cv.rect(max(0.0, u - 0.005), 0.0, min(1.0, u + 0.005), 1.0, "#C4CCD5")
        for r_idx in range(1, 16, 2):
            ry = (r_idx + 0.5) / 16.0
            cv.circle(min(0.98, u + 0.016), ry, 0.006, "#BAC3CD")
    return cv.to_image("tex_canter_cargo")


def build_materials():
    """Create or update all NPC traffic materials and packed PNG textures."""
    img_plate_white = _build_plate_private()
    img_plate_green = _build_plate_commercial()
    img_toyota = _build_toyota_emblem()
    img_fuso_front = _build_canter_front_badge()
    img_canter_model = _build_canter_model_badge()
    img_cargo = _build_canter_cargo_siding()

    mats = {
        # Dynamic paint targets
        "CarPaint": _make_mat("CarPaint", "#D8DDE2", roughness=0.30),
        "TruckCab": _make_mat("TruckCab", "#E6EAEE", roughness=0.30),
        # Glass (matched by src/util/lambertize.js)
        "CarGlass": _make_mat("CarGlass", "#232E38", roughness=0.08, alpha=0.80, double_sided=True),
        # Solid & metallic trim
        "CarTrim": _make_mat("CarTrim", "#181B20", roughness=0.55),
        "CarInteriorDark": _make_mat("CarInteriorDark", "#252A30", roughness=0.78),
        "CarTire": _make_mat("CarTire", "#1A1C1F", roughness=0.85),
        "CarHub": _make_mat("CarHub", "#C8D0D8", roughness=0.25, metallic=0.72),
        "CarChrome": _make_mat("CarChrome", "#DCE2E8", roughness=0.18, metallic=0.85),
        # Lighting
        "CarLight": _make_mat("CarLight", "#F5F8FC", roughness=0.15, emissive_hex="#FFF9EC", emissive_strength=0.65),
        "CarAmber": _make_mat("CarAmber", "#F59E0B", roughness=0.18, emissive_hex="#F59E0B", emissive_strength=0.55),
        "CarRed": _make_mat("CarRed", "#DC2626", roughness=0.18, emissive_hex="#DC2626", emissive_strength=0.55),
        # Packed PNG textures
        "PlateWhite": _make_mat("PlateWhite", "#F4F6F4", roughness=0.35, image=img_plate_white),
        "PlateGreen": _make_mat("PlateGreen", "#134629", roughness=0.35, image=img_plate_green),
        "ToyotaEmblem": _make_mat("ToyotaEmblem", "#181B20", roughness=0.28, image=img_toyota),
        "CanterFrontBadge": _make_mat("CanterFrontBadge", "#181B20", roughness=0.30, image=img_fuso_front),
        "CanterModelBadge": _make_mat("CanterModelBadge", "#181B20", roughness=0.30, image=img_canter_model),
        "CargoWhite": _make_mat("CargoWhite", "#E6EAEE", roughness=0.40, metallic=0.15, image=img_cargo),
    }
    return mats
