"""Procedural numpy textures for Toji Temple historical structures."""

import os
import tempfile
import bpy
import numpy as np


def _value_noise_2d(h: int, w: int, freq_y: int, freq_x: int, seed: int) -> np.ndarray:
    """Tileable 2D smooth value noise in [0, 1]."""
    rng = np.random.default_rng(seed)
    grid = rng.random((freq_y, freq_x), dtype=np.float32)

    ys = np.linspace(0.0, freq_y, h, endpoint=False, dtype=np.float32)
    xs = np.linspace(0.0, freq_x, w, endpoint=False, dtype=np.float32)
    iy0 = np.floor(ys).astype(np.int32) % freq_y
    ix0 = np.floor(xs).astype(np.int32) % freq_x
    iy1 = (iy0 + 1) % freq_y
    ix1 = (ix0 + 1) % freq_x

    fy = ys - np.floor(ys)
    fx = xs - np.floor(xs)
    sy = fy * fy * (3.0 - 2.0 * fy)
    sx = fx * fx * (3.0 - 2.0 * fx)

    v00 = grid[iy0[:, None], ix0[None, :]]
    v10 = grid[iy0[:, None], ix1[None, :]]
    v01 = grid[iy1[:, None], ix0[None, :]]
    v11 = grid[iy1[:, None], ix1[None, :]]

    top = v00 * (1.0 - sx[None, :]) + v10 * sx[None, :]
    bot = v01 * (1.0 - sx[None, :]) + v11 * sx[None, :]
    return top * (1.0 - sy[:, None]) + bot * sy[:, None]


def _pack_rgba_image(name: str, rgba: np.ndarray) -> bpy.types.Image:
    """Create a Blender image from a (H, W, 4) float32 sRGB array and pack as PNG."""
    h, w, _ = rgba.shape
    existing = bpy.data.images.get(name)
    if existing is not None:
        bpy.data.images.remove(existing)
    img = bpy.data.images.new(name, width=w, height=h, alpha=True, float_buffer=False)
    # Must set colorspace/alpha_mode BEFORE foreach_set (changing after clears buffer).
    img.colorspace_settings.name = "sRGB"
    img.alpha_mode = "STRAIGHT"
    flipped = np.flipud(np.clip(rgba, 0.0, 1.0)).astype(np.float32, copy=False)
    img.pixels.foreach_set(flipped.ravel())
    with tempfile.TemporaryDirectory() as td:
        png_path = os.path.join(td, f"{name}.png")
        img.filepath_raw = png_path
        img.file_format = "PNG"
        img.save()
        img.pack()
    return img


def _make_hongawara_tile_texture() -> bpy.types.Image:
    """256x256 hongawara (丸瓦 + 平瓦) clay roof tile texture.
    U runs horizontally across tile ribs; V runs vertically (top of image = ridge).
    """
    size = 256
    u = np.linspace(0.0, 1.0, size, endpoint=False, dtype=np.float32)[None, :]
    v_top_to_bot = np.linspace(0.0, 1.0, size, endpoint=False, dtype=np.float32)[:, None]

    cols = 8.0
    rows = 10.0
    col_f = (u * cols) % 1.0
    row_f = (v_top_to_bot * rows) % 1.0

    # Cylindrical marugawara rib centered around col_f in [0.0, 0.34] (wrapping cleanly)
    # Center marugawara at col_f = 0.5, hiragawara trough on either side
    dist_rib = np.abs(col_f - 0.5)
    rib_half = 0.165
    in_rib = dist_rib < rib_half
    rib_prof = np.where(
        in_rib,
        np.sqrt(np.clip(1.0 - (dist_rib / rib_half) ** 2, 0.0, 1.0)),
        0.0,
    )
    # Slight concave dish in hiragawara valley
    trough_edge = np.clip((dist_rib - rib_half) / (0.5 - rib_half), 0.0, 1.0)
    trough_shade = 0.80 + 0.16 * (1.0 - np.abs(trough_edge - 0.5) * 2.0)

    # Horizontal lap step at row boundary (row_f ~ 0 is right below upper tile lip)
    lap_shadow = 1.0 - 0.28 * np.exp(-row_f / 0.08)
    # Rib joint collar slightly darker/lighter at lap
    rib_cap_highlight = np.where(in_rib & (row_f > 0.88), 0.03, 0.0)

    n1 = _value_noise_2d(size, size, 16, 16, seed=101)
    n2 = _value_noise_2d(size, size, 48, 48, seed=102)
    per_tile = _value_noise_2d(size, size, 12, 10, seed=103)

    base_val = np.where(
        in_rib,
        0.22 + 0.105 * rib_prof + rib_cap_highlight,
        0.185 * trough_shade,
    )
    base_val = base_val * lap_shadow + (per_tile - 0.5) * 0.030 + (n1 - 0.5) * 0.025 + (n2 - 0.5) * 0.015
    base_val = np.clip(base_val, 0.10, 0.42)

    # Cool blue-slate clay tint with subtle warm dust/lichen variation
    warm = (n1 - 0.5) * 0.014
    r = base_val * 0.94 + warm
    g = base_val * 0.98 + warm * 0.8
    b = base_val * 1.05

    rgba = np.ones((size, size, 4), dtype=np.float32)
    rgba[..., 0] = np.clip(r, 0.0, 1.0)
    rgba[..., 1] = np.clip(g, 0.0, 1.0)
    rgba[..., 2] = np.clip(b, 0.0, 1.0)
    return _pack_rgba_image("TojiRoofTileTex", rgba)


def _make_timber_texture(name: str, rgb_light, rgb_dark, seed: int) -> bpy.types.Image:
    """256x256 vertical weathered hinoki wood grain texture."""
    size = 256
    grain_fine = _value_noise_2d(size, size, 6, 96, seed)
    grain_med = _value_noise_2d(size, size, 4, 32, seed + 11)
    age_streak = _value_noise_2d(size, size, 2, 14, seed + 23)
    blotch = _value_noise_2d(size, size, 8, 8, seed + 37)

    t = np.clip(0.50 * grain_fine + 0.28 * grain_med + 0.14 * age_streak + 0.08 * blotch, 0.0, 1.0)
    light = np.array(rgb_light, dtype=np.float32)
    dark = np.array(rgb_dark, dtype=np.float32)
    rgb = dark[None, None, :] * (1.0 - t[..., None]) + light[None, None, :] * t[..., None]

    rgba = np.ones((size, size, 4), dtype=np.float32)
    rgba[..., :3] = np.clip(rgb, 0.0, 1.0)
    return _pack_rgba_image(name, rgba)


def _make_clapboard_texture() -> bpy.types.Image:
    """256x256 dark horizontal clapboard siding (下見板張り) for Nandaimon gable walls."""
    size = 256
    planks = 8.0
    v_top_to_bot = np.linspace(0.0, 1.0, size, endpoint=False, dtype=np.float32)[:, None]
    plank_f = (v_top_to_bot * planks) % 1.0

    # Shadow under each horizontal overlap lip + slight gradient across plank face
    shadow = 1.0 - 0.50 * np.exp(-plank_f / 0.09)
    slope_grad = 0.88 + 0.14 * plank_f

    grain_h = _value_noise_2d(size, size, 72, 6, seed=301)
    plank_var = _value_noise_2d(size, size, 8, 4, seed=302)

    base = np.array([0.21, 0.155, 0.12], dtype=np.float32)
    mod = shadow * slope_grad * (0.85 + 0.24 * grain_h + 0.12 * (plank_var - 0.5))
    rgba = np.ones((size, size, 4), dtype=np.float32)
    rgba[..., :3] = np.clip(base[None, None, :] * mod[..., None], 0.0, 1.0)
    return _pack_rgba_image("TojiClapboardTex", rgba)


def _make_plaster_texture() -> bpy.types.Image:
    """256x256 Kyoto white lime plaster (白漆喰) texture."""
    size = 256
    n1 = _value_noise_2d(size, size, 6, 6, seed=401)
    n2 = _value_noise_2d(size, size, 24, 24, seed=402)
    t = 0.65 * n1 + 0.35 * n2
    light = np.array([0.92, 0.90, 0.85], dtype=np.float32)
    dark = np.array([0.82, 0.79, 0.73], dtype=np.float32)
    rgb = dark[None, None, :] * (1.0 - t[..., None]) + light[None, None, :] * t[..., None]
    rgba = np.ones((size, size, 4), dtype=np.float32)
    rgba[..., :3] = np.clip(rgb, 0.0, 1.0)
    return _pack_rgba_image("TojiPlasterTex", rgba)


def _make_granite_texture() -> bpy.types.Image:
    """256x256 cut granite ashlar masonry (切石積花崗岩) texture."""
    size = 256
    rng = np.random.default_rng(501)
    u = np.linspace(0.0, 1.0, size, endpoint=False, dtype=np.float32)[None, :]
    v = np.linspace(0.0, 1.0, size, endpoint=False, dtype=np.float32)[:, None]

    rows = 4.0
    cols = 4.0
    row_idx = np.floor(v * rows)
    row_f = (v * rows) % 1.0
    col_f = ((u * cols) + 0.5 * (row_idx % 2)) % 1.0

    # Mortar seams
    seam_h = (row_f < 0.045) | (row_f > 0.955)
    seam_v = (col_f < 0.035) | (col_f > 0.965)
    is_seam = seam_h | seam_v

    block_tone = _value_noise_2d(size, size, 4, 4, seed=502)
    speckle = rng.normal(0.0, 0.045, size=(size, size)).astype(np.float32)
    weather = _value_noise_2d(size, size, 12, 12, seed=503)

    val = 0.57 + (block_tone - 0.5) * 0.08 + (weather - 0.5) * 0.06 + speckle
    val = np.where(is_seam, val * 0.78, val)
    val = np.clip(val, 0.28, 0.76)

    rgba = np.ones((size, size, 4), dtype=np.float32)
    rgba[..., 0] = val * 1.00
    rgba[..., 1] = val * 0.99
    rgba[..., 2] = val * 0.96
    return _pack_rgba_image("TojiGraniteTex", rgba)


def _make_bronze_patina_texture() -> bpy.types.Image:
    """256x256 weathered verdigris bronze patina texture for sorin, futaku, and copper gutter."""
    size = 256
    n1 = _value_noise_2d(size, size, 8, 8, seed=601)
    n2 = _value_noise_2d(size, size, 28, 12, seed=602)
    streak = _value_noise_2d(size, size, 3, 24, seed=603)
    t = np.clip(0.45 * n1 + 0.30 * n2 + 0.25 * streak, 0.0, 1.0)

    # Dark bronze-brown to dusty verdigris grey-green
    dark_bronze = np.array([0.22, 0.26, 0.23], dtype=np.float32)
    verdigris = np.array([0.41, 0.53, 0.46], dtype=np.float32)
    rgb = dark_bronze[None, None, :] * (1.0 - t[..., None]) + verdigris[None, None, :] * t[..., None]
    rgba = np.ones((size, size, 4), dtype=np.float32)
    rgba[..., :3] = np.clip(rgb, 0.0, 1.0)
    return _pack_rgba_image("TojiBronzePatinaTex", rgba)


def _draw_thick_segment(canvas: np.ndarray, p0, p1, radius_px: float, color_rgb):
    """Draw an anti-aliased line segment onto an (H, W, 3) array in normalized [0..1] coords."""
    h, w, _ = canvas.shape
    x0, y0 = p0[0] * w, p0[1] * h
    x1, y1 = p1[0] * w, p1[1] * h
    min_x = max(0, int(min(x0, x1) - radius_px - 2))
    max_x = min(w - 1, int(max(x0, x1) + radius_px + 2))
    min_y = max(0, int(min(y0, y1) - radius_px - 2))
    max_y = min(h - 1, int(max(y0, y1) + radius_px + 2))
    if min_x > max_x or min_y > max_y:
        return
    yy, xx = np.mgrid[min_y : max_y + 1, min_x : max_x + 1]
    dx, dy = x1 - x0, y1 - y0
    len2 = dx * dx + dy * dy + 1e-6
    proj = np.clip(((xx - x0) * dx + (yy - y0) * dy) / len2, 0.0, 1.0)
    dist = np.hypot(xx - (x0 + proj * dx), yy - (y0 + proj * dy))
    mask = np.clip(1.0 - (dist - (radius_px - 0.8)) / 1.5, 0.0, 1.0)
    c = np.array(color_rgb, dtype=np.float32)
    patch = canvas[min_y : max_y + 1, min_x : max_x + 1]
    canvas[min_y : max_y + 1, min_x : max_x + 1] = patch * (1.0 - mask[..., None]) + c[None, None, :] * mask[..., None]


def _draw_toji_kanji(canvas: np.ndarray, cx_u: float):
    """Draw stylized brush kanji '東' (upper) and '寺' (lower) centered at cx_u."""
    ink = (0.08, 0.08, 0.09)
    r = 4.6
    # '東' (around v = 0.24..0.47 from top)
    segs_east = [
        ((cx_u - 0.055, 0.25), (cx_u + 0.055, 0.25)),  # top bar
        ((cx_u - 0.048, 0.295), (cx_u + 0.048, 0.295)),  # box top
        ((cx_u - 0.048, 0.340), (cx_u + 0.048, 0.340)),  # box mid
        ((cx_u - 0.048, 0.385), (cx_u + 0.048, 0.385)),  # box bot
        ((cx_u - 0.048, 0.295), (cx_u - 0.048, 0.385)),  # box left
        ((cx_u + 0.048, 0.295), (cx_u + 0.048, 0.385)),  # box right
        ((cx_u, 0.215), (cx_u, 0.465)),                  # vertical spine
        ((cx_u, 0.385), (cx_u - 0.062, 0.455)),          # left flare
        ((cx_u, 0.385), (cx_u + 0.062, 0.455)),          # right flare
    ]
    # '寺' (around v = 0.53..0.77 from top)
    segs_temple = [
        ((cx_u - 0.045, 0.545), (cx_u + 0.045, 0.545)),  # upper horizontal
        ((cx_u, 0.505), (cx_u, 0.600)),                  # upper vertical
        ((cx_u - 0.068, 0.600), (cx_u + 0.068, 0.600)),  # long wide horizontal
        ((cx_u - 0.055, 0.658), (cx_u + 0.055, 0.658)),  # 寸 horizontal
        ((cx_u + 0.022, 0.618), (cx_u + 0.022, 0.768)),  # 寸 hook vertical
        ((cx_u + 0.002, 0.762), (cx_u + 0.022, 0.768)),  # small hook
        ((cx_u - 0.026, 0.695), (cx_u - 0.008, 0.720)),  # dot
    ]
    for p0, p1 in segs_east + segs_temple:
        _draw_thick_segment(canvas, p0, p1, r, ink)


def _make_lantern_texture() -> bpy.types.Image:
    """256x256 white Japanese cylindrical lantern texture with horizontal ribs & '東寺'."""
    size = 256
    rgb = np.ones((size, size, 3), dtype=np.float32) * np.array([0.94, 0.92, 0.87], dtype=np.float32)

    v = np.linspace(0.0, 1.0, size, endpoint=False, dtype=np.float32)[:, None]
    # Horizontal bamboo ribs
    ribs = np.sin(v * 2.0 * np.pi * 16.0) * 0.035
    rgb = np.clip(rgb + ribs[..., None], 0.0, 1.0)

    # Dark lacquer top & bottom rims
    rim = (v < 0.10) | (v > 0.90)
    rgb = np.where(rim[..., None], np.array([0.11, 0.09, 0.08], dtype=np.float32), rgb)

    # Calligraphy on front (u=0.25) and back (u=0.75) faces of cylinder
    _draw_toji_kanji(rgb, 0.25)
    _draw_toji_kanji(rgb, 0.75)

    rgba = np.ones((size, size, 4), dtype=np.float32)
    rgba[..., :3] = rgb
    return _pack_rgba_image("TojiLanternTex", rgba)


def _make_noren_texture() -> bpy.types.Image:
    """256x256 deep indigo noren curtain with white circular Toji crests & vertical slits."""
    size = 256
    u = np.linspace(0.0, 1.0, size, endpoint=False, dtype=np.float32)[None, :]
    v = np.linspace(0.0, 1.0, size, endpoint=False, dtype=np.float32)[:, None]

    fabric = _value_noise_2d(size, size, 32, 32, seed=701)
    rgb = np.zeros((size, size, 3), dtype=np.float32)
    base = np.array([0.10, 0.13, 0.22], dtype=np.float32)
    rgb[..., :] = base[None, None, :] * (0.90 + 0.20 * fabric[..., None])

    # Vertical split seams (4 panels)
    slit = (np.abs((u * 4.0) % 1.0) < 0.025) & (v > 0.14)
    rgb = np.where(slit[..., None], np.array([0.04, 0.05, 0.08], dtype=np.float32), rgb)

    # White circular crests on panel 2 & 3
    for cu in (0.375, 0.625):
        dist = np.hypot(u - cu, (v - 0.50) * 0.55)
        ring_outer = (dist > 0.055) & (dist < 0.072)
        ring_inner = (dist > 0.022) & (dist < 0.036)
        dot_center = dist < 0.014
        crest = ring_outer | ring_inner | dot_center
        rgb = np.where(crest[..., None], np.array([0.88, 0.87, 0.84], dtype=np.float32), rgb)

    rgba = np.ones((size, size, 4), dtype=np.float32)
    rgba[..., :3] = np.clip(rgb, 0.0, 1.0)
    return _pack_rgba_image("TojiNorenTex", rgba)


def _make_signboard_texture() -> bpy.types.Image:
    """128x256 weathered cedar wooden signboard plaque with dark frame and vertical lettering."""
    h, w = 256, 128
    grain = _value_noise_2d(h, w, 4, 32, seed=801)
    rgb = np.zeros((h, w, 3), dtype=np.float32)
    wood = np.array([0.74, 0.63, 0.45], dtype=np.float32)
    rgb[..., :] = wood[None, None, :] * (0.90 + 0.18 * grain[..., None])

    u = np.linspace(0.0, 1.0, w, endpoint=False, dtype=np.float32)[None, :]
    v = np.linspace(0.0, 1.0, h, endpoint=False, dtype=np.float32)[:, None]
    border = (u < 0.10) | (u > 0.90) | (v < 0.05) | (v > 0.95)
    rgb = np.where(border[..., None], np.array([0.16, 0.12, 0.09], dtype=np.float32), rgb)

    # Vertical calligraphic strokes representing '南大門'
    ink = (0.12, 0.10, 0.09)
    for cy in (0.24, 0.48, 0.72):
        _draw_thick_segment(rgb, (0.34, cy - 0.05), (0.66, cy - 0.05), 2.5, ink)
        _draw_thick_segment(rgb, (0.36, cy), (0.36, cy + 0.08), 2.2, ink)
        _draw_thick_segment(rgb, (0.64, cy), (0.64, cy + 0.08), 2.2, ink)
        _draw_thick_segment(rgb, (0.50, cy - 0.07), (0.50, cy + 0.06), 2.4, ink)

    rgba = np.ones((h, w, 4), dtype=np.float32)
    rgba[..., :3] = np.clip(rgb, 0.0, 1.0)
    return _pack_rgba_image("TojiSignboardTex", rgba)


def _make_tsukiji_wall_texture() -> bpy.types.Image:
    """256x256 warm sandy-ochre earthen wall plaster with 5 crisp white horizontal stripes (五本定規筋)."""
    size = 256
    n1 = _value_noise_2d(size, size, 8, 8, seed=901)
    n2 = _value_noise_2d(size, size, 28, 28, seed=902)
    t = 0.65 * n1 + 0.35 * n2

    light = np.array([0.74, 0.66, 0.53], dtype=np.float32)
    dark = np.array([0.60, 0.53, 0.41], dtype=np.float32)
    rgb = dark[None, None, :] * (1.0 - t[..., None]) + light[None, None, :] * t[..., None]

    v = np.linspace(0.0, 1.0, size, endpoint=False, dtype=np.float32)[:, None]
    # Subtle eave weathering darkening near top of bay
    eave_shadow = 1.0 - 0.14 * np.exp(-v / 0.09)
    rgb = rgb * eave_shadow[..., None]

    # Five evenly spaced off-white horizontal stripes (定規筋)
    stripe_color = np.array([0.90, 0.87, 0.80], dtype=np.float32)
    for sv in (0.16, 0.33, 0.50, 0.67, 0.84):
        dist = np.abs(v - sv)
        alpha = np.clip(1.0 - (dist - 0.009) / 0.006, 0.0, 1.0)
        rgb = rgb * (1.0 - alpha[..., None]) + stripe_color[None, None, :] * alpha[..., None]

    rgba = np.ones((size, size, 4), dtype=np.float32)
    rgba[..., :3] = np.clip(rgb, 0.0, 1.0)
    return _pack_rgba_image("TojiTsukijiWallTex", rgba)


def _make_renji_texture() -> bpy.types.Image:
    """256x256 vertical wooden renji-mado bar window texture over shadowed dark slits."""
    size = 256
    u = np.linspace(0.0, 1.0, size, endpoint=False, dtype=np.float32)[None, :]
    v = np.linspace(0.0, 1.0, size, endpoint=False, dtype=np.float32)[:, None]
    grain = _value_noise_2d(size, size, 6, 48, seed=911)

    bars = 16.0
    col_f = (u * bars) % 1.0
    is_wood = (col_f < 0.48) | (v < 0.06) | (v > 0.94) | (u < 0.04) | (u > 0.96)

    wood_col = np.array([0.24, 0.175, 0.13], dtype=np.float32) * (0.85 + 0.25 * grain[..., None])
    slit_col = np.array([0.04, 0.035, 0.03], dtype=np.float32)
    rgb = np.where(is_wood[..., None], wood_col, slit_col)

    rgba = np.ones((size, size, 4), dtype=np.float32)
    rgba[..., :3] = np.clip(rgb, 0.0, 1.0)
    return _pack_rgba_image("TojiRenjiTex", rgba)


def _make_lattice_texture() -> bpy.types.Image:
    """256x256 Kondo inner doorway lattice screen: upper diagonal diamond (菱格子), lower square grid (桝格子)."""
    size = 256
    u = np.linspace(0.0, 1.0, size, endpoint=False, dtype=np.float32)[None, :]
    v = np.linspace(0.0, 1.0, size, endpoint=False, dtype=np.float32)[:, None]
    grain = _value_noise_2d(size, size, 12, 24, seed=921)

    # Diagonal lattice in upper half (v < 0.46)
    diag1 = ((u * 12.0 + v * 12.0) % 1.0) < 0.22
    diag2 = ((u * 12.0 - v * 12.0 + 12.0) % 1.0) < 0.22
    upper_lat = diag1 | diag2

    # Square grid lattice in lower half (v >= 0.52)
    sq_u = ((u * 12.0) % 1.0) < 0.24
    sq_v = ((v * 12.0) % 1.0) < 0.24
    lower_lat = sq_u | sq_v

    mid_rail = (v >= 0.45) & (v <= 0.52)
    outer_frame = (u < 0.05) | (u > 0.95) | (v < 0.04) | (v > 0.96)
    is_wood = outer_frame | mid_rail | np.where(v < 0.485, upper_lat, lower_lat)

    wood_col = np.array([0.25, 0.185, 0.135], dtype=np.float32) * (0.85 + 0.22 * grain[..., None])
    dark_col = np.array([0.045, 0.038, 0.032], dtype=np.float32)
    rgb = np.where(is_wood[..., None], wood_col, dark_col)

    rgba = np.ones((size, size, 4), dtype=np.float32)
    rgba[..., :3] = np.clip(rgb, 0.0, 1.0)
    return _pack_rgba_image("TojiLatticeTex", rgba)


def build_textures() -> dict:
    """Generate and pack all procedural textures for Toji Temple assets."""
    return {
        "RoofTile": _make_hongawara_tile_texture(),
        "TimberDark": _make_timber_texture("TojiTimberDarkTex", (0.25, 0.185, 0.14), (0.14, 0.10, 0.075), seed=201),
        "TimberWarm": _make_timber_texture("TojiTimberWarmTex", (0.44, 0.33, 0.24), (0.28, 0.20, 0.14), seed=202),
        "Clapboard": _make_clapboard_texture(),
        "Plaster": _make_plaster_texture(),
        "Granite": _make_granite_texture(),
        "BronzePatina": _make_bronze_patina_texture(),
        "Lantern": _make_lantern_texture(),
        "Noren": _make_noren_texture(),
        "Signboard": _make_signboard_texture(),
        "TsukijiWall": _make_tsukiji_wall_texture(),
        "Renji": _make_renji_texture(),
        "Lattice": _make_lattice_texture(),
    }
