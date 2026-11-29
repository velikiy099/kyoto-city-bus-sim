"""Procedural numpy bark and alpha-masked botanical leaf-cluster textures."""

import math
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
    """Create a Blender image from a (H, W, 4) float32 array [0..1] and pack as PNG."""
    h, w, _ = rgba.shape
    existing = bpy.data.images.get(name)
    if existing is not None:
        bpy.data.images.remove(existing)
    img = bpy.data.images.new(name, width=w, height=h, alpha=True, float_buffer=False)
    # Set colorspace/alpha_mode BEFORE foreach_set (changing colorspace after resets GENERATED buffers).
    img.colorspace_settings.name = "sRGB"
    img.alpha_mode = "STRAIGHT"
    # Blender expects bottom-up row order.
    flipped = np.flipud(np.clip(rgba, 0.0, 1.0)).astype(np.float32, copy=False)
    img.pixels.foreach_set(flipped.ravel())
    with tempfile.TemporaryDirectory() as td:
        png_path = os.path.join(td, f"{name}.png")
        img.filepath_raw = png_path
        img.file_format = "PNG"
        img.save()
        img.pack()
    return img


def _dilate_rgb(rgba: np.ndarray, passes: int = 4) -> np.ndarray:
    """Bleed nearest opaque leaf/twig RGB into transparent pixels to avoid dark mip fringes."""
    out = rgba.copy()
    alpha = out[..., 3]
    valid = alpha >= 0.5
    for _ in range(passes):
        if np.all(valid):
            break
        rgb = out[..., :3]
        acc_rgb = np.zeros_like(rgb)
        acc_cnt = np.zeros(alpha.shape, dtype=np.float32)
        for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (-1, 1), (1, -1), (1, 1)):
            shifted_valid = np.roll(np.roll(valid, dy, axis=0), dx, axis=1)
            shifted_rgb = np.roll(np.roll(rgb, dy, axis=0), dx, axis=1)
            mask = shifted_valid & (~valid)
            acc_rgb[mask] += shifted_rgb[mask]
            acc_cnt[mask] += 1.0
        fill = (~valid) & (acc_cnt > 0)
        out[fill, :3] = acc_rgb[fill] / acc_cnt[fill, None]
        valid = valid | fill
    return out


def _make_bark_texture(name: str, base_rgb, ridge_rgb, furrow_rgb, conifer: bool, seed: int) -> bpy.types.Image:
    size = 256
    coarse = _value_noise_2d(size, size, 4 if conifer else 6, 16 if conifer else 14, seed)
    med = _value_noise_2d(size, size, 12 if conifer else 16, 36 if conifer else 28, seed + 17)
    fine = _value_noise_2d(size, size, 32, 64, seed + 31)
    # Subtle horizontal lenticel bands for broadleaf (keyaki/kusunoki) vs fibrous vertical strips for cedar.
    lenticel = _value_noise_2d(size, size, 48, 8, seed + 53)

    if conifer:
        pattern = 0.55 * coarse + 0.30 * med + 0.15 * fine
        furrow = np.clip((0.46 - pattern) * 3.8, 0.0, 1.0)
        highlight = np.clip((pattern - 0.52) * 2.5, 0.0, 1.0)
    else:
        pattern = 0.45 * coarse + 0.30 * med + 0.15 * fine + 0.10 * (lenticel > 0.72).astype(np.float32)
        furrow = np.clip((0.44 - pattern) * 3.2, 0.0, 1.0)
        highlight = np.clip((pattern - 0.56) * 2.4, 0.0, 1.0)

    base = np.array(base_rgb, dtype=np.float32)
    ridge = np.array(ridge_rgb, dtype=np.float32)
    furrow_col = np.array(furrow_rgb, dtype=np.float32)

    rgb = np.broadcast_to(base, (size, size, 3)).copy()
    rgb = rgb * (1.0 - furrow[..., None]) + furrow_col[None, None, :] * furrow[..., None]
    rgb = rgb * (1.0 - highlight[..., None]) + ridge[None, None, :] * highlight[..., None]

    # Gentle vertical lichen/moss tint gradient only subtly via fine noise.
    noise_tint = (fine - 0.5) * 0.05
    rgb = np.clip(rgb + noise_tint[..., None], 0.0, 1.0)
    rgba = np.dstack([rgb, np.ones((size, size), dtype=np.float32)])
    return _pack_rgba_image(name, rgba)


def _draw_twig(rgba: np.ndarray, p0, p1, p2, r0: float, r2: float, col: np.ndarray):
    """Rasterize a quadratic bezier woody twig onto an RGBA float32 canvas."""
    h, w, _ = rgba.shape
    steps = int(max(12, (math.hypot(p1[0] - p0[0], p1[1] - p0[1]) + math.hypot(p2[0] - p1[0], p2[1] - p1[1])) * 1.4))
    ts = np.linspace(0.0, 1.0, steps, dtype=np.float32)
    xs = (1 - ts) ** 2 * p0[0] + 2 * (1 - ts) * ts * p1[0] + ts ** 2 * p2[0]
    ys = (1 - ts) ** 2 * p0[1] + 2 * (1 - ts) * ts * p1[1] + ts ** 2 * p2[1]
    rs = r0 + (r2 - r0) * ts

    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    for x, y, r in zip(xs, ys, rs):
        x0 = max(0, int(x - r - 2))
        x1 = min(w, int(x + r + 3))
        y0 = max(0, int(y - r - 2))
        y1 = min(h, int(y + r + 3))
        if x1 <= x0 or y1 <= y0:
            continue
        dist2 = (xx[y0:y1, x0:x1] - x) ** 2 + (yy[y0:y1, x0:x1] - y) ** 2
        inside = dist2 <= (r * r)
        rgba[y0:y1, x0:x1, :3][inside] = col
        rgba[y0:y1, x0:x1, 3][inside] = np.maximum(rgba[y0:y1, x0:x1, 3][inside], 1.0)


def _draw_leaf(
    rgba: np.ndarray,
    cx: float,
    cy: float,
    angle: float,
    length: float,
    width: float,
    shape: str,
    fill_rgb: np.ndarray,
    vein_rgb: np.ndarray,
):
    """Stamp a botanical leaf or ginkgo fan or conifer needle spray onto RGBA canvas."""
    h, w, _ = rgba.shape
    ca = math.cos(angle)
    sa = math.sin(angle)
    # Leaf extends from base (0) to tip (+length) along +u, width along +-v.
    reach = max(length, width) + 6.0
    x0 = max(0, int(cx - reach))
    x1 = min(w, int(cx + reach + 1))
    y0 = max(0, int(cy - reach))
    y1 = min(h, int(cy + reach + 1))
    if x1 <= x0 or y1 <= y0:
        return

    gy, gx = np.mgrid[y0:y1, x0:x1].astype(np.float32)
    dx = gx - cx
    dy = gy - cy
    # Local coordinates: u in [0, 1] along leaf axis, v signed across width.
    u_px = dx * ca + dy * sa
    v_px = -dx * sa + dy * ca
    u = u_px / max(length, 1.0)

    if shape == "ginkgo":
        # Fan-shaped bilobed ginkgo leaf.
        ang = np.arctan2(v_px, np.maximum(u_px, 0.5))
        r = np.hypot(u_px, v_px) / max(length, 1.0)
        fan_half = 0.92
        notch = 0.22 * np.exp(-(ang / 0.16) ** 2)
        wave = 0.04 * np.cos(ang * 9.0)
        outer = (0.94 - notch + wave)
        in_fan = (u_px >= 0.0) & (np.abs(ang) <= fan_half) & (r <= outer) & (r >= 0.08)
        # Petiole stalk near u < 0
        petiole = (u_px >= -length * 0.22) & (u_px <= length * 0.12) & (np.abs(v_px) <= 1.2)
        mask = in_fan | petiole
        vein_factor = np.clip(0.55 * (1.0 - r) + 0.35 * np.abs(np.cos(ang * 14.0)), 0.0, 1.0)
        col = fill_rgb[None, None, :] * (1.0 - 0.18 * vein_factor[..., None]) + vein_rgb[None, None, :] * (0.18 * vein_factor[..., None])
    elif shape == "cedar":
        # Elongated soft conifer spray feather: central shoot + dense fine angled needlelets.
        in_u = (u >= -0.04) & (u <= 1.02)
        uc = np.clip(u, 0.0, 1.0)
        envelope = width * (1.0 - 0.58 * (uc ** 1.3)) * (0.35 + 0.65 * np.sin(uc * math.pi * 0.90))
        needle_phase = np.abs(np.sin((u_px - np.abs(v_px) * 0.55) * 1.65))
        in_needles = in_u & (np.abs(v_px) <= envelope) & ((needle_phase > 0.28) | (np.abs(v_px) < 1.8))
        stem = (u >= -0.05) & (u <= 0.95) & (np.abs(v_px) <= 1.2)
        mask = in_needles | stem
        mid_glow = np.exp(-((np.abs(v_px) / max(width * 0.45, 1.0)) ** 2))
        col = fill_rgb[None, None, :] * (0.85 + 0.22 * mid_glow[..., None])
        col[stem] = np.array([0.38, 0.25, 0.16], dtype=np.float32)
    else:
        # Broadleaf ovate / acuminate / elliptic with optional serrated margin & central midrib vein.
        in_u = (u >= 0.0) & (u <= 1.0)
        uc = np.clip(u, 0.0, 1.0)
        sin_u = np.maximum(np.sin(uc * math.pi), 0.0)
        if shape == "keyaki":
            profile = (sin_u ** 0.85) * (1.05 - 0.35 * uc)
            serration = 1.0 + 0.09 * np.sin(uc * math.pi * 12.0) * sin_u
        elif shape == "kusunoki":
            profile = (sin_u ** 0.72) * (1.0 - 0.18 * uc)
            serration = 1.0
        else:  # shrub
            profile = sin_u ** 0.78
            serration = 1.0
        half_w = width * 0.5 * profile * serration
        mask = in_u & (np.abs(v_px) <= half_w)
        midrib = np.exp(-((v_px / max(1.0, width * 0.09)) ** 2)) * (1.0 - 0.4 * uc)
        edge_ao = 0.86 + 0.14 * (1.0 - np.clip(np.abs(v_px) / np.maximum(half_w, 1e-3), 0.0, 1.0) ** 2)
        col = fill_rgb[None, None, :] * edge_ao[..., None]
        col = col * (1.0 - 0.42 * midrib[..., None]) + vein_rgb[None, None, :] * (0.42 * midrib[..., None])

    patch = rgba[y0:y1, x0:x1]
    patch[..., :3][mask] = np.clip(col[mask], 0.0, 1.0)
    patch[..., 3][mask] = 1.0


def _make_leaf_cluster(
    name: str,
    shape: str,
    palette,
    vein_rgb,
    twig_rgb,
    leaf_count: int,
    len_range,
    width_ratio: float,
    seed: int,
) -> bpy.types.Image:
    size = 512
    rgba = np.zeros((size, size, 4), dtype=np.float32)
    rng = np.random.default_rng(seed)
    twig_col = np.array(twig_rgb, dtype=np.float32)
    vein_col = np.array(vein_rgb, dtype=np.float32)

    # Central branching twig framework (centered near bottom/middle so sprays fill the square cleanly).
    branches = []
    main_count = 4 if shape != "cedar" else 5
    for i in range(main_count):
        base_ang = -math.pi * 0.5 + (i - (main_count - 1) * 0.5) * 0.46 + rng.uniform(-0.1, 0.1)
        x0 = 256.0 + rng.uniform(-24.0, 24.0)
        y0 = 445.0 + rng.uniform(-16.0, 22.0)
        dist = rng.uniform(220.0, 340.0)
        x2 = np.clip(x0 + math.cos(base_ang) * dist, 56.0, 456.0)
        y2 = np.clip(y0 + math.sin(base_ang) * dist, 52.0, 420.0)
        xm = 0.5 * (x0 + x2) + rng.uniform(-45.0, 45.0)
        ym = 0.5 * (y0 + y2) + rng.uniform(-35.0, 35.0)
        _draw_twig(rgba, (x0, y0), (xm, ym), (x2, y2), 3.0, 1.1, twig_col)
        branches.append(((x0, y0), (xm, ym), (x2, y2), base_ang))

        # Secondary side twigs.
        for t in (0.38, 0.68):
            bx = (1 - t) ** 2 * x0 + 2 * (1 - t) * t * xm + t ** 2 * x2
            by = (1 - t) ** 2 * y0 + 2 * (1 - t) * t * ym + t ** 2 * y2
            side_sign = 1.0 if ((i + int(t * 10)) % 2 == 0) else -1.0
            sang = base_ang + side_sign * rng.uniform(0.45, 0.85)
            sdist = rng.uniform(85.0, 150.0)
            sx2 = np.clip(bx + math.cos(sang) * sdist, 46.0, 466.0)
            sy2 = np.clip(by + math.sin(sang) * sdist, 46.0, 446.0)
            sxm = 0.5 * (bx + sx2) + rng.uniform(-18.0, 18.0)
            sym = 0.5 * (by + sy2) + rng.uniform(-18.0, 18.0)
            _draw_twig(rgba, (bx, by), (sxm, sym), (sx2, sy2), 1.8, 0.8, twig_col)
            branches.append(((bx, by), (sxm, sym), (sx2, sy2), sang))

    # Populate leaves along branches + airy inner-outer radial jitter so the card is richly layered.
    for _ in range(leaf_count):
        b0, b1, b2, bang = branches[int(rng.integers(0, len(branches)))]
        t = float(rng.uniform(0.18, 1.0))
        px = (1 - t) ** 2 * b0[0] + 2 * (1 - t) * t * b1[0] + t ** 2 * b2[0]
        py = (1 - t) ** 2 * b0[1] + 2 * (1 - t) * t * b1[1] + t ** 2 * b2[1]
        # Keep leaves inside a soft elliptical margin so card corners stay organic.
        jitter_r = float(rng.uniform(4.0, 48.0 if shape != "cedar" else 34.0))
        jitter_a = float(rng.uniform(0.0, math.tau))
        lx = float(np.clip(px + math.cos(jitter_a) * jitter_r, 44.0, 468.0))
        ly = float(np.clip(py + math.sin(jitter_a) * jitter_r, 44.0, 464.0))

        # Leaves tend to radiate outward from twig direction or card center.
        radial_ang = math.atan2(ly - 270.0, lx - 256.0)
        leaf_ang = bang * 0.45 + radial_ang * 0.55 + float(rng.uniform(-0.85, 0.85))
        length = float(rng.uniform(len_range[0], len_range[1]))
        width = length * width_ratio * float(rng.uniform(0.88, 1.12))

        base_col = np.array(palette[int(rng.integers(0, len(palette)))], dtype=np.float32)
        shade = float(rng.uniform(0.88, 1.10))
        # Subtle backlit brightness higher up the spray.
        height_boost = 1.0 + (260.0 - ly) / 1400.0
        col = np.clip(base_col * shade * height_boost, 0.0, 1.0)
        _draw_leaf(rgba, lx, ly, leaf_ang, length, width, shape, col, vein_col)

    # Keep outer border transparent so mipmaps/UV edges never show rectangular silhouettes.
    rgba[:6, :, 3] = 0.0
    rgba[-6:, :, 3] = 0.0
    rgba[:, :6, 3] = 0.0
    rgba[:, -6:, 3] = 0.0
    dilated = _dilate_rgb(rgba, passes=5)
    return _pack_rgba_image(name, dilated)


def build_textures() -> dict:
    """Create and pack all bark and botanical leaf-cluster textures."""
    return {
        "BarkBroadleaf": _make_bark_texture(
            "BarkBroadleaf",
            base_rgb=(0.36, 0.30, 0.25),
            ridge_rgb=(0.48, 0.41, 0.34),
            furrow_rgb=(0.20, 0.16, 0.13),
            conifer=False,
            seed=101,
        ),
        "BarkConifer": _make_bark_texture(
            "BarkConifer",
            base_rgb=(0.34, 0.22, 0.16),
            ridge_rgb=(0.47, 0.31, 0.22),
            furrow_rgb=(0.18, 0.11, 0.08),
            conifer=True,
            seed=202,
        ),
        "LeafClusterKeyaki": _make_leaf_cluster(
            "LeafClusterKeyaki",
            shape="keyaki",
            palette=[(0.26, 0.46, 0.18), (0.33, 0.54, 0.22), (0.41, 0.62, 0.27), (0.47, 0.67, 0.31)],
            vein_rgb=(0.56, 0.72, 0.38),
            twig_rgb=(0.25, 0.19, 0.14),
            leaf_count=125,
            len_range=(36.0, 56.0),
            width_ratio=0.46,
            seed=303,
        ),
        "LeafClusterKusunoki": _make_leaf_cluster(
            "LeafClusterKusunoki",
            shape="kusunoki",
            palette=[(0.17, 0.35, 0.16), (0.21, 0.41, 0.19), (0.27, 0.48, 0.22), (0.33, 0.54, 0.26)],
            vein_rgb=(0.43, 0.62, 0.30),
            twig_rgb=(0.23, 0.18, 0.12),
            leaf_count=135,
            len_range=(38.0, 58.0),
            width_ratio=0.52,
            seed=404,
        ),
        "LeafClusterGinkgo": _make_leaf_cluster(
            "LeafClusterGinkgo",
            shape="ginkgo",
            palette=[(0.36, 0.55, 0.19), (0.45, 0.63, 0.23), (0.54, 0.70, 0.27), (0.62, 0.74, 0.31)],
            vein_rgb=(0.66, 0.78, 0.36),
            twig_rgb=(0.30, 0.24, 0.16),
            leaf_count=115,
            len_range=(34.0, 48.0),
            width_ratio=0.88,
            seed=505,
        ),
        "LeafClusterCedar": _make_leaf_cluster(
            "LeafClusterCedar",
            shape="cedar",
            palette=[(0.15, 0.31, 0.16), (0.19, 0.37, 0.19), (0.24, 0.44, 0.22), (0.29, 0.49, 0.25)],
            vein_rgb=(0.34, 0.52, 0.27),
            twig_rgb=(0.30, 0.19, 0.13),
            leaf_count=125,
            len_range=(48.0, 74.0),
            width_ratio=0.34,
            seed=606,
        ),
        "LeafClusterShrub": _make_leaf_cluster(
            "LeafClusterShrub",
            shape="shrub",
            palette=[(0.21, 0.40, 0.17), (0.27, 0.48, 0.20), (0.34, 0.56, 0.24), (0.42, 0.62, 0.29)],
            vein_rgb=(0.48, 0.66, 0.32),
            twig_rgb=(0.24, 0.19, 0.14),
            leaf_count=155,
            len_range=(28.0, 44.0),
            width_ratio=0.52,
            seed=707,
        ),
    }
