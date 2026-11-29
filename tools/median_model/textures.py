"""Procedural numpy sRGB textures for Kyoto median strip props."""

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
    # Set colorspace/alpha_mode BEFORE foreach_set (changing after clears buffer).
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


def _draw_segment(canvas: np.ndarray, p0, p1, radius_px: float, color_rgb):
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


def _make_hedge_texture() -> bpy.types.Image:
    """256x256 dense Kyoto box-trimmed evergreen hedge foliage with subtle reddish-bronze tips."""
    size = 256
    rng = np.random.default_rng(1101)
    coarse = _value_noise_2d(size, size, 12, 12, seed=1102)
    fine = _value_noise_2d(size, size, 48, 48, seed=1103)
    leaf_noise = rng.random((size, size), dtype=np.float32)

    # Rich deep/mid evergreen base with subtle leaf highlights
    dark = np.array([0.11, 0.19, 0.08], dtype=np.float32)
    mid = np.array([0.21, 0.34, 0.13], dtype=np.float32)
    bright = np.array([0.33, 0.44, 0.17], dtype=np.float32)
    reddish_tip = np.array([0.46, 0.25, 0.14], dtype=np.float32)

    t = np.clip(0.45 * coarse + 0.35 * fine + 0.20 * leaf_noise, 0.0, 1.0)
    rgb = np.where(
        (t < 0.52)[..., None],
        dark[None, None, :] * (1.0 - t[..., None] / 0.52) + mid[None, None, :] * (t[..., None] / 0.52),
        mid[None, None, :] * (1.0 - (t[..., None] - 0.52) / 0.48) + bright[None, None, :] * ((t[..., None] - 0.52) / 0.48),
    )
    # Subtle red-robin new-shoot flecks (~8%) matching step_61_shot_1
    flush_mask = (coarse > 0.68) & (leaf_noise > 0.72)
    rgb = np.where(flush_mask[..., None], rgb * 0.45 + reddish_tip[None, None, :] * 0.55, rgb)

    rgba = np.ones((size, size, 4), dtype=np.float32)
    rgba[..., :3] = np.clip(rgb, 0.0, 1.0)
    return _pack_rgba_image("MedianHedgeTex", rgba)


def _make_zebra_texture() -> bpy.types.Image:
    """128x256 yellow-and-black diagonal hazard stripe texture for median nose bollards."""
    h, w = 256, 128
    u = np.linspace(0.0, 1.0, w, endpoint=False, dtype=np.float32)[None, :]
    v = np.linspace(0.0, 1.0, h, endpoint=False, dtype=np.float32)[:, None]

    # Diagonal bands wrapping seamlessly around cylinder circumference u in [0, 1]
    phase = (u * 2.0 + v * 5.0) % 1.0
    is_yellow = phase < 0.5
    yellow = np.array([0.92, 0.70, 0.05], dtype=np.float32)
    black = np.array([0.10, 0.10, 0.11], dtype=np.float32)
    rgb = np.where(is_yellow[..., None], yellow[None, None, :], black[None, None, :])

    # Subtle grime gradient near base
    dirt = np.clip(0.86 + 0.14 * (1.0 - v), 0.85, 1.0)
    rgba = np.ones((h, w, 4), dtype=np.float32)
    rgba[..., :3] = rgb * dirt[..., None]
    return _pack_rgba_image("MedianZebraTex", rgba)


def _make_keep_left_sign_texture() -> bpy.types.Image:
    """256x256 Japanese circular blue regulatory keep-left arrow sign (進行方向別通行区分 / 左側通行可 ←↙)."""
    size = 256
    u = np.linspace(0.0, 1.0, size, endpoint=False, dtype=np.float32)[None, :]
    v = np.linspace(0.0, 1.0, size, endpoint=False, dtype=np.float32)[:, None]

    r = np.hypot(u - 0.5, v - 0.5)
    blue = np.array([0.07, 0.32, 0.66], dtype=np.float32)
    white = np.array([0.96, 0.96, 0.94], dtype=np.float32)

    rgb = np.zeros((size, size, 3), dtype=np.float32)
    rgb[..., :] = blue[None, None, :]
    # Crisp white outer border ring near disc perimeter
    ring = (r >= 0.425) & (r <= 0.48)
    rgb = np.where(ring[..., None], white[None, None, :], rgb)

    # Bold white diagonal arrow pointing down-left (toward (0.28, 0.72) in top-down image coords)
    tip = (0.28, 0.72)
    tail = (0.71, 0.29)
    _draw_segment(rgb, tail, tip, 16.0, white)
    _draw_segment(rgb, tip, (0.56, 0.70), 15.0, white)
    _draw_segment(rgb, tip, (0.30, 0.44), 15.0, white)

    rgba = np.ones((size, size, 4), dtype=np.float32)
    rgba[..., :3] = np.clip(rgb, 0.0, 1.0)
    return _pack_rgba_image("MedianKeepLeftSignTex", rgba)


def _make_chevron_plate_texture() -> bpy.types.Image:
    """128x128 black-and-yellow diagonal hazard plate mounted below keep-left sign."""
    size = 128
    u = np.linspace(0.0, 1.0, size, endpoint=False, dtype=np.float32)[None, :]
    v = np.linspace(0.0, 1.0, size, endpoint=False, dtype=np.float32)[:, None]

    phase = (u * 3.0 + v * 3.0) % 1.0
    is_yellow = phase < 0.5
    yellow = np.array([0.92, 0.70, 0.05], dtype=np.float32)
    black = np.array([0.11, 0.11, 0.12], dtype=np.float32)

    rgba = np.ones((size, size, 4), dtype=np.float32)
    rgba[..., :3] = np.where(is_yellow[..., None], yellow[None, None, :], black[None, None, :])
    return _pack_rgba_image("MedianChevronPlateTex", rgba)


def build_textures() -> dict:
    """Generate and pack all procedural textures for median strip props."""
    return {
        "Hedge": _make_hedge_texture(),
        "Zebra": _make_zebra_texture(),
        "KeepLeftSign": _make_keep_left_sign_texture(),
        "ChevronPlate": _make_chevron_plate_texture(),
    }
