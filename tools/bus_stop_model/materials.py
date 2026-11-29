"""Materials and packed PNG textures for Kyoto City Bus stops (`BusStopPole` & `BusStopShelter`).

Dynamic sign materials (`PoleSignBoard`, `PoleSignFront`, `ShelterSignMain`, `ShelterSignBlade`)
are built with Kyoto City Bus route-18 preview textures for Blender Cycles verification,
and replaced per stop with `CanvasTexture` (`flipY = false`) in `src/game/stops.js`.
"""
import math

import bpy
import numpy as np

from bus_model.materials import Canvas, _make_mat, hex_to_srgb_rgba

BUS_STOP_MATERIALS = frozenset({
    "PoleSignBoard",
    "PoleSignFront",
    "ShelterSignBlade",
    "ShelterSignMain",
    "ShelterSignRoad",
    "StopAdPoster",
    "StopBaseConcrete",
    "StopBlueBody",
    "StopBlueHead",
    "StopBronze",
    "StopGlass",
    "StopLamp",
    "StopRoofGlass",
    "StopSteel",
    "StopTimetable",
    "StopWood",
})


def _draw_kyoto_crest(cv, cx, cy, r, hex_color, bg_hex):
    """Draw stylized 3-winged Kyoto City Transportation Bureau emblem."""
    half = r * 0.48
    cv.poly([(cx - 0.04 * r, cy + 0.02 * r), (cx - r * 0.85, cy + r * 0.55), (cx - r * 0.62, cy + r * 0.72), (cx - 0.02 * r, cy + r * 0.25)], hex_color)
    cv.poly([(cx + 0.04 * r, cy + 0.02 * r), (cx + r * 0.85, cy + r * 0.55), (cx + r * 0.62, cy + r * 0.72), (cx + 0.02 * r, cy + r * 0.25)], hex_color)
    cv.poly([(cx, cy - r * 0.88), (cx - half * 0.45, cy - 0.05 * r), (cx, cy + 0.10 * r), (cx + half * 0.45, cy - 0.05 * r)], hex_color)
    cv.poly([(cx, cy + r * 0.82), (cx - r * 0.16, cy + r * 0.34), (cx, cy + r * 0.16), (cx + r * 0.16, cy + r * 0.34)], hex_color)
    cv.circle(cx, cy, r * 0.28, hex_color, r_in=r * 0.14)
    cv.circle(cx, cy, r * 0.10, bg_hex)


def _build_stop_blue_head():
    """Kyoto City Bus cerulean-blue P-shaped sign face (`tex_stop_blue_head`, step_8_shot_1)."""
    bg = "#2A6DB0"
    cv = Canvas(256, 256, bg_hex=bg)
    cv.circle(0.50, 0.50, 0.46, "#F5F7FA", r_in=0.435)
    _draw_kyoto_crest(cv, 0.50, 0.79, 0.13, "#F5F7FA", bg)
    cv.text("市バス", 0.50, 0.57, 0.64, 0.22, "#F5F7FA", bold=True)
    # Stylized open-book / wing divider line matching step_8_shot_1.png
    cv.line(0.14, 0.42, 0.50, 0.44, 0.022, "#F5F7FA")
    cv.line(0.50, 0.44, 0.86, 0.42, 0.022, "#F5F7FA")
    cv.line(0.26, 0.37, 0.74, 0.37, 0.015, "#DCE8F4")
    # Small route/operator sub-plates
    cv.rect(0.24, 0.24, 0.46, 0.33, "#F5F7FA")
    cv.rect(0.54, 0.24, 0.76, 0.33, "#F5F7FA")
    cv.text("京都市", 0.35, 0.285, 0.18, 0.06, "#1E4E7F", bold=True)
    cv.text("交通局", 0.65, 0.285, 0.18, 0.06, "#1E4E7F", bold=True)
    return cv.to_image("tex_stop_blue_head")


def _build_stop_timetable():
    """Eye-level bus stop timetable & route map panel (`tex_stop_timetable`)."""
    cv = Canvas(256, 512, bg_hex="#F3F4F0")
    cv.border(0.02, 0.01, 0.98, 0.99, 0.02, "#40454A")
    # Green 市バス header band
    cv.rect(0.04, 0.89, 0.96, 0.97, "#1B7A43")
    cv.text("市バス 18系統 時刻表", 0.50, 0.93, 0.84, 0.055, "#FFFFFF", bold=True)
    # Route schematic diagram strip
    cv.rect(0.06, 0.68, 0.94, 0.87, "#E8EBE5")
    cv.line(0.16, 0.78, 0.84, 0.78, 0.018, "#1B7A43")
    for sx in (0.18, 0.38, 0.58, 0.78):
        cv.circle(sx, 0.78, 0.024, "#FFFFFF")
        cv.circle(sx, 0.78, 0.024, "#1B7A43", r_in=0.015)
    cv.text("二条駅 → 四条大宮 → 東寺 → 久我石原町", 0.50, 0.72, 0.82, 0.042, "#1F2937", bold=True)
    # Three schedule columns (Weekday / Sat / Holiday)
    for idx, (lbl, col) in enumerate((("平日", "#22252A"), ("土曜", "#1D4ED8"), ("休日", "#B91C1C"))):
        x0 = 0.06 + idx * 0.30
        x1 = x0 + 0.28
        cv.rect(x0, 0.60, x1, 0.66, col)
        cv.text(lbl, 0.5 * (x0 + x1), 0.63, 0.22, 0.04, "#FFFFFF", bold=True)
        cv.rect(x0, 0.06, x1, 0.59, "#FFFFFF")
        cv.border(x0, 0.06, x1, 0.59, 0.008, "#CBD5E1")
        for r in range(10):
            ry = 0.54 - r * 0.048
            cv.line(x0 + 0.02, ry, x1 - 0.02, ry, 0.008, "#94A3B8" if r % 2 == 0 else "#CBD5E1")
    return cv.to_image("tex_stop_timetable")


def _build_stop_ad_poster():
    """Calm Kyoto-landscape Mupi transit poster (`tex_stop_ad_poster`)."""
    cv = Canvas(256, 384, bg_hex="#F2EFE6")
    cv.border(0.03, 0.02, 0.97, 0.98, 0.02, "#2A2522")
    cv.rect(0.06, 0.46, 0.94, 0.94, "#436350")
    cv.circle(0.50, 0.74, 0.16, "#DFD5BA")
    cv.poly([(0.12, 0.46), (0.44, 0.66), (0.76, 0.46)], "#2B4436")
    cv.poly([(0.40, 0.46), (0.68, 0.60), (0.90, 0.46)], "#355343")
    cv.rect(0.06, 0.34, 0.94, 0.43, "#C49A45")
    cv.text("歩くまち・京都", 0.50, 0.385, 0.78, 0.055, "#FFFFFF", bold=True)
    cv.text("京都市バス・地下鉄", 0.50, 0.23, 0.80, 0.065, "#232528", bold=True)
    cv.text("18系統 上鳥羽線", 0.50, 0.14, 0.74, 0.045, "#1B7A43", bold=True)
    return cv.to_image("tex_stop_ad_poster")


def _build_pole_sign_default():
    """Default vertical stop-name capsule sign (`tex_pole_sign_default`, 大宮五条 style)."""
    cv = Canvas(192, 512, bg_hex="#F3F4F0")
    cv.border(0.04, 0.02, 0.96, 0.98, 0.025, "#4A4E52")
    cv.rect(0.06, 0.87, 0.94, 0.96, "#1B7A43")
    cv.text("市バス", 0.50, 0.915, 0.76, 0.065, "#FFFFFF", bold=True)
    for k, ch in enumerate("大宮五条"):
        cv.text(ch, 0.42, 0.74 - k * 0.14, 0.44, 0.11, "#181A1C", bold=True)
    cv.text("→", 0.78, 0.60, 0.18, 0.06, "#DC2626", bold=True)
    for k, ch in enumerate("島原口"):
        cv.text(ch, 0.78, 0.50 - k * 0.075, 0.16, 0.055, "#2A2D30", bold=True)
    cv.rect(0.08, 0.04, 0.92, 0.13, "#E6E9E2")
    cv.text("OMIYA GOJO", 0.50, 0.085, 0.80, 0.05, "#2B3036", bold=True)
    return cv.to_image("tex_pole_sign_default")


def _build_pole_front_default():
    """Default road-facing compact header plate (`tex_pole_front_default`)."""
    cv = Canvas(256, 96, bg_hex="#F3F4F0")
    cv.rect(0.0, 0.70, 1.0, 1.0, "#1B7A43")
    cv.text("京都市バス", 0.50, 0.85, 0.80, 0.22, "#FFFFFF", bold=True)
    cv.text("大宮五条", 0.50, 0.36, 0.86, 0.46, "#141618", bold=True)
    return cv.to_image("tex_pole_front_default")


def _build_shelter_main_texture(img_name, arrow_dir="left"):
    """Kyoto Model dark-charcoal header signboard (`step_21_shot_1`) with configurable arrow direction."""
    cv = Canvas(512, 256, bg_hex="#23201E")
    cv.border(0.015, 0.02, 0.985, 0.98, 0.02, "#3F3A36")
    # Green 市バス square badge
    cv.rect(0.38, 0.76, 0.50, 0.93, "#1B7A43")
    cv.text("市", 0.44, 0.87, 0.09, 0.07, "#FFFFFF", bold=True)
    cv.text("バス", 0.44, 0.80, 0.10, 0.055, "#FFFFFF", bold=True)
    # Platform badge box
    cv.rect(0.06, 0.46, 0.25, 0.72, "#F4F5F2")
    cv.text("のりば", 0.155, 0.62, 0.16, 0.09, "#1E1C1A", bold=True)
    cv.text("BUS STOP", 0.155, 0.51, 0.16, 0.06, "#1E1C1A", bold=True)
    # Stop name
    cv.text("四条大宮", 0.60, 0.62, 0.64, 0.22, "#FFFFFF", bold=True)
    cv.text("Shijo Omiya", 0.60, 0.46, 0.48, 0.08, "#D6D3D1", bold=False)
    # Thin Kyoto divider band
    cv.rect(0.06, 0.37, 0.94, 0.40, "#D18A9E")
    # Next stop with crisp vector directional arrow
    if arrow_dir == "right":
        cv.poly([(0.92, 0.22), (0.86, 0.27), (0.86, 0.17)], "#F5F5F4")
        cv.text("大宮松原", 0.52, 0.22, 0.58, 0.14, "#F5F5F4", bold=True)
        cv.text("Omiya Matsubara", 0.56, 0.10, 0.50, 0.07, "#CBD5E1", bold=False)
    else:
        cv.poly([(0.08, 0.22), (0.14, 0.27), (0.14, 0.17)], "#F5F5F4")
        cv.text("大宮松原", 0.48, 0.22, 0.58, 0.14, "#F5F5F4", bold=True)
        cv.text("Omiya Matsubara", 0.44, 0.10, 0.50, 0.07, "#CBD5E1", bold=False)
    return cv.to_image(img_name)


def _build_shelter_main_default():
    return _build_shelter_main_texture("tex_shelter_sign_main_default", "left")


def _build_shelter_road_default():
    return _build_shelter_main_texture("tex_shelter_sign_road_default", "right")


def _build_shelter_blade_default():
    """Kyoto Model perpendicular roof-edge blade sign (`tex_shelter_sign_blade_default`)."""
    cv = Canvas(512, 128, bg_hex="#23201E")
    cv.border(0.015, 0.04, 0.985, 0.96, 0.03, "#3F3A36")
    cv.rect(0.05, 0.18, 0.19, 0.82, "#1B7A43")
    cv.text("市", 0.12, 0.62, 0.10, 0.30, "#FFFFFF", bold=True)
    cv.text("バス", 0.12, 0.30, 0.11, 0.22, "#FFFFFF", bold=True)
    cv.text("四条大宮", 0.56, 0.52, 0.68, 0.58, "#FFFFFF", bold=True)
    return cv.to_image("tex_shelter_sign_blade_default")


def build_materials():
    """Create all Kyoto City Bus stop PBR & textured materials."""
    return {
        "StopBronze": _make_mat("StopBronze", "#2A2522", roughness=0.42, metallic=0.35),
        "StopSteel": _make_mat("StopSteel", "#ADB3B8", roughness=0.28, metallic=0.78),
        "StopBaseConcrete": _make_mat("StopBaseConcrete", "#46494D", roughness=0.86),
        "StopWood": _make_mat("StopWood", "#82593B", roughness=0.62),
        "StopGlass": _make_mat("StopGlass", "#C8D8DF", roughness=0.08, alpha=0.34, double_sided=True),
        "StopRoofGlass": _make_mat("StopRoofGlass", "#D0DCE0", roughness=0.12, alpha=0.44, double_sided=True),
        "StopLamp": _make_mat("StopLamp", "#FFF8E8", roughness=0.20, emissive_hex="#FFF4D6", emissive_strength=0.75),
        "StopBlueBody": _make_mat("StopBlueBody", "#2A6DB0", roughness=0.32),
        "StopBlueHead": _make_mat("StopBlueHead", "#2A6DB0", roughness=0.32, image=_build_stop_blue_head()),
        "StopTimetable": _make_mat("StopTimetable", "#F3F4F0", roughness=0.35, image=_build_stop_timetable()),
        "StopAdPoster": _make_mat("StopAdPoster", "#F2EFE6", roughness=0.30, image=_build_stop_ad_poster(), emissive_hex="#262420", emissive_strength=0.15),
        "PoleSignBoard": _make_mat("PoleSignBoard", "#F3F4F0", roughness=0.35, image=_build_pole_sign_default()),
        "PoleSignFront": _make_mat("PoleSignFront", "#F3F4F0", roughness=0.35, image=_build_pole_front_default()),
        "ShelterSignMain": _make_mat("ShelterSignMain", "#23201E", roughness=0.30, image=_build_shelter_main_default(), emissive_hex="#23201E", emissive_strength=0.18),
        "ShelterSignRoad": _make_mat("ShelterSignRoad", "#23201E", roughness=0.30, image=_build_shelter_road_default(), emissive_hex="#23201E", emissive_strength=0.18),
        "ShelterSignBlade": _make_mat("ShelterSignBlade", "#23201E", roughness=0.30, image=_build_shelter_blade_default(), emissive_hex="#23201E", emissive_strength=0.18),
    }
