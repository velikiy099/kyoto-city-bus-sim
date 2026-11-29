"""Build Toji Temple 3D glTF assets:
- public/models/toji-pagoda.glb (TojiPagoda)
- public/models/toji-gates.glb  (NandaiMon, TodaiMon, KeigaMon)
- public/models/toji-kondo.glb  (TojiKondo)
- public/models/toji-walls.glb  (TojiWallBay, TojiWallBayButtress, TojiWallCorner, TojiWallEnd)

Run via:
    blender --background --python tools/build-toji-models.py [-- --only all|pagoda|gates|kondo|walls] [--render] [--render-dir <dir>]
"""

import argparse
import math
import os
import sys
from pathlib import Path

import bpy
from mathutils import Matrix, Vector

ROOT_DIR = Path(__file__).resolve().parent.parent
TOOLS_DIR = ROOT_DIR / "tools"
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

from toji_model import (
    build_all_gates,
    build_all_walls,
    build_kondo,
    build_materials,
    build_pagoda,
    build_textures,
)

PAGODA_BLEND_PATH = TOOLS_DIR / "toji-pagoda.blend"
PAGODA_GLB_PATH = ROOT_DIR / "public" / "models" / "toji-pagoda.glb"
GATES_BLEND_PATH = TOOLS_DIR / "toji-gates.blend"
GATES_GLB_PATH = ROOT_DIR / "public" / "models" / "toji-gates.glb"
KONDO_BLEND_PATH = TOOLS_DIR / "toji-kondo.blend"
KONDO_GLB_PATH = ROOT_DIR / "public" / "models" / "toji-kondo.glb"
WALLS_BLEND_PATH = TOOLS_DIR / "toji-walls.blend"
WALLS_GLB_PATH = ROOT_DIR / "public" / "models" / "toji-walls.glb"
DEFAULT_RENDER_DIR = TOOLS_DIR / "cache" / "toji-renders"


def _audit_root(
    name: str,
    expected_min_h: float,
    expected_max_h: float,
    max_tris: int,
    min_y_range=(-0.01, 0.01),
):
    root = bpy.data.objects.get(name)
    assert root is not None, f"Missing root Empty {name}"
    children = [o for o in root.children if o.type == "MESH"]
    assert children, f"{name} has no child meshes"

    total_tris = 0
    min_x = min_y_up = min_z_fwd = float("inf")
    max_x = max_y_up = max_z_fwd = float("-inf")
    for obj in children:
        me = obj.data
        me.calc_loop_triangles()
        tris = len(me.loop_triangles)
        total_tris += tris
        for v in me.vertices:
            min_x = min(min_x, v.co.x)
            max_x = max(max_x, v.co.x)
            min_y_up = min(min_y_up, v.co.z)
            max_y_up = max(max_y_up, v.co.z)
            min_z_fwd = min(min_z_fwd, -v.co.y)
            max_z_fwd = max(max_z_fwd, -v.co.y)

    height = max_y_up - min_y_up
    width = max_x - min_x
    depth = max_z_fwd - min_z_fwd
    print(
        f"  {name}: meshes={len(children)} tris={total_tris} "
        f"W={width:.2f}m D={depth:.2f}m H={height:.2f}m Y_up[{min_y_up:.3f}..{max_y_up:.2f}]"
    )
    assert min_y_range[0] <= min_y_up <= min_y_range[1], (
        f"{name} min_y_up={min_y_up:.4f} outside {min_y_range}"
    )
    assert expected_min_h <= height <= expected_max_h, (
        f"{name} height {height:.2f} out of range [{expected_min_h}, {expected_max_h}]"
    )
    assert total_tris <= max_tris, f"{name} tris={total_tris} exceeds limit {max_tris}"
    return total_tris


def _aim_camera_from_yup(cam_obj, eye_yup, target_yup, up_yup=(0.0, 1.0, 0.0)):
    eye_v = Vector((eye_yup[0], -eye_yup[2], eye_yup[1]))
    tgt_v = Vector((target_yup[0], -target_yup[2], target_yup[1]))
    up_v = Vector((up_yup[0], -up_yup[2], up_yup[1])).normalized()
    forward = (tgt_v - eye_v).normalized()
    right = forward.cross(up_v).normalized()
    cam_up = right.cross(forward).normalized()
    rot = Matrix((right, cam_up, -forward)).transposed()
    M = rot.to_4x4()
    M.translation = eye_v
    cam_obj.matrix_world = M


def _setup_preview_scene(ground_size: float = 120.0):
    bpy.ops.mesh.primitive_plane_add(size=ground_size, location=(0.0, 0.0, 0.0))
    ground = bpy.context.active_object
    gmat = bpy.data.materials.new("PreviewGround")
    gmat.use_nodes = True
    gmat.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value = (0.58, 0.56, 0.50, 1.0)
    gmat.node_tree.nodes["Principled BSDF"].inputs["Roughness"].default_value = 0.95
    ground.data.materials.append(gmat)

    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.device = "CPU"
    sc.cycles.samples = 24
    sc.render.resolution_x = 1280
    sc.render.resolution_y = 800
    sc.view_settings.view_transform = "Standard"

    world = bpy.data.worlds.new("PreviewWorld")
    sc.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes["Background"]
    bg.inputs["Color"].default_value = (0.68, 0.78, 0.90, 1.0)
    bg.inputs["Strength"].default_value = 0.85

    sun_data = bpy.data.lights.new("Sun", type="SUN")
    sun_data.energy = 3.2
    sun_obj = bpy.data.objects.new("Sun", sun_data)
    sc.collection.objects.link(sun_obj)
    _aim_camera_from_yup(sun_obj, (-35.0, 48.0, 42.0), (0.0, 8.0, 0.0))

    cam_data = bpy.data.cameras.new("PreviewCam")
    cam_obj = bpy.data.objects.new("PreviewCam", cam_data)
    sc.collection.objects.link(cam_obj)
    sc.camera = cam_obj
    return sc, cam_data, cam_obj


def _export_selected_roots(roots: list[bpy.types.Object], glb_path: Path):
    bpy.ops.object.select_all(action="DESELECT")
    for root in roots:
        root.select_set(True)
        for ch in root.children:
            ch.select_set(True)
    glb_path.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(glb_path),
        export_format="GLB",
        use_selection=True,
        export_yup=True,
        export_apply=True,
        export_normals=True,
        export_texcoords=True,
        export_materials="EXPORT",
        export_image_format="AUTO",
    )
    print(f"Exported {glb_path} ({glb_path.stat().st_size / 1024:.1f} KB)")


def _build_pagoda_asset(do_render: bool, render_dir: Path):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    textures = build_textures()
    mats = build_materials(textures)
    root = build_pagoda(mats)
    print("=== TOJI PAGODA AUDIT ===")
    _audit_root("TojiPagoda", 54.5, 55.2, 50000)

    bpy.ops.wm.save_as_mainfile(filepath=str(PAGODA_BLEND_PATH))
    _export_selected_roots([root], PAGODA_GLB_PATH)

    if do_render:
        render_dir.mkdir(parents=True, exist_ok=True)
        sc, cam_data, cam_obj = _setup_preview_scene(ground_size=140.0)
        views = [
            ("pagoda_full.png", (52.0, 22.0, 62.0), (0.0, 27.5, 0.0), 28),
            ("pagoda_base_closeup.png", (16.5, 4.2, 16.5), (0.0, 6.2, 0.0), 36),
            ("pagoda_top_closeup.png", (16.0, 39.5, 16.0), (0.0, 42.0, 0.0), 42),
        ]
        for filename, eye, target, lens in views:
            cam_data.lens = lens
            _aim_camera_from_yup(cam_obj, eye, target)
            sc.render.filepath = str(render_dir / filename)
            bpy.ops.render.render(write_still=True)


def _build_gates_asset(do_render: bool, render_dir: Path):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    textures = build_textures()
    mats = build_materials(textures)
    roots = build_all_gates(mats)
    print("=== TOJI GATES AUDIT ===")
    _audit_root("NandaiMon", 13.5, 15.5, 25000)
    _audit_root("TodaiMon", 9.0, 11.0, 25000)
    _audit_root("KeigaMon", 8.8, 11.0, 25000)

    bpy.ops.wm.save_as_mainfile(filepath=str(GATES_BLEND_PATH))
    _export_selected_roots(roots, GATES_GLB_PATH)

    if do_render:
        render_dir.mkdir(parents=True, exist_ok=True)
        offsets_x = {"NandaiMon": -32.0, "TodaiMon": 0.0, "KeigaMon": 32.0}
        for r in roots:
            r.location.x = offsets_x[r.name]

        sc, cam_data, cam_obj = _setup_preview_scene(ground_size=160.0)
        views = [
            ("nandaimon_front.png", (-32.0, 4.5, 29.0), (-32.0, 6.2, 0.0), 36),
            ("nandaimon_oblique.png", (-14.0, 4.0, 20.0), (-32.0, 5.8, 0.0), 34),
            ("todaimon_front.png", (0.0, 3.2, 22.0), (0.0, 4.4, 0.0), 36),
            ("todaimon_courtyard.png", (4.0, 3.6, -20.0), (0.0, 3.8, 0.0), 36),
            ("keigamon_front.png", (32.0, 3.2, 22.0), (32.0, 4.4, 0.0), 36),
            ("keigamon_oblique.png", (48.0, 4.0, 16.0), (32.0, 4.6, 0.0), 36),
        ]
        for filename, eye, target, lens in views:
            cam_data.lens = lens
            _aim_camera_from_yup(cam_obj, eye, target)
            sc.render.filepath = str(render_dir / filename)
            bpy.ops.render.render(write_still=True)


def _build_kondo_asset(do_render: bool, render_dir: Path):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    textures = build_textures()
    mats = build_materials(textures)
    root = build_kondo(mats)
    print("=== TOJI KONDO AUDIT ===")
    _audit_root("TojiKondo", 24.2, 25.5, 35000)

    bpy.ops.wm.save_as_mainfile(filepath=str(KONDO_BLEND_PATH))
    _export_selected_roots([root], KONDO_GLB_PATH)

    if do_render:
        render_dir.mkdir(parents=True, exist_ok=True)
        sc, cam_data, cam_obj = _setup_preview_scene(ground_size=160.0)
        views = [
            ("kondo_front.png", (0.0, 6.2, 50.0), (0.0, 10.5, 0.0), 34),
            ("kondo_oblique.png", (-38.0, 12.0, 38.0), (0.0, 10.5, 0.0), 34),
            ("kondo_center_closeup.png", (0.0, 5.2, 24.0), (0.0, 6.2, -10.0), 40),
        ]
        for filename, eye, target, lens in views:
            cam_data.lens = lens
            _aim_camera_from_yup(cam_obj, eye, target)
            sc.render.filepath = str(render_dir / filename)
            bpy.ops.render.render(write_still=True)


def _clone_root_at(src_root: bpy.types.Object, loc_blender, rot_z_blender: float):
    holder = bpy.data.objects.new(f"{src_root.name}_preview", None)
    bpy.context.scene.collection.objects.link(holder)
    holder.location = loc_blender
    holder.rotation_euler = (0.0, 0.0, rot_z_blender)
    for ch in src_root.children:
        dup = ch.copy()
        bpy.context.scene.collection.objects.link(dup)
        dup.parent = holder


def _build_walls_asset(do_render: bool, render_dir: Path):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    textures = build_textures()
    mats = build_materials(textures)
    roots = build_all_walls(mats)
    print("=== TOJI WALLS AUDIT ===")
    for name in ("TojiWallBay", "TojiWallBayButtress", "TojiWallCorner", "TojiWallEnd"):
        _audit_root(name, 3.8, 4.8, 2000, min_y_range=(-0.40, 0.01))

    bpy.ops.wm.save_as_mainfile(filepath=str(WALLS_BLEND_PATH))
    _export_selected_roots(roots, WALLS_GLB_PATH)

    if do_render:
        render_dir.mkdir(parents=True, exist_ok=True)
        bay, bay_but, corner, end_cap = roots
        # Assemble a mini L-corner test rig AFTER export (hide templates off-screen)
        for idx, r in enumerate(roots):
            r.location = (0.0, 200.0 + idx * 10.0, 0.0)
        # Corner at (0,0), ry=0: arm1 goes +X (y=0), arm2 goes -Y (Three.js +Z)
        _clone_root_at(corner, (0.0, 0.0, 0.0), 0.0)
        _clone_root_at(bay, (3.0, 0.0, 0.0), 0.0)
        _clone_root_at(bay, (7.0, 0.0, 0.0), 0.0)
        _clone_root_at(end_cap, (9.0, 0.0, 0.0), 0.0)
        _clone_root_at(bay_but, (0.0, -3.0, 0.0), -math.pi * 0.5)
        _clone_root_at(bay_but, (0.0, -7.0, 0.0), -math.pi * 0.5)
        _clone_root_at(end_cap, (0.0, -9.0, 0.0), -math.pi * 0.5)

        sc, cam_data, cam_obj = _setup_preview_scene(ground_size=80.0)
        views = [
            ("walls_corner_buttress.png", (-9.0, 4.4, 7.5), (0.5, 1.8, 2.5), 34),
            ("walls_front_stripes.png", (5.0, 2.2, -10.5), (5.0, 1.8, 0.0), 40),
        ]
        for filename, eye, target, lens in views:
            cam_data.lens = lens
            _aim_camera_from_yup(cam_obj, eye, target)
            sc.render.filepath = str(render_dir / filename)
            bpy.ops.render.render(write_still=True)


def _parse_cli_args():
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    parser = argparse.ArgumentParser(description="Build Toji Temple glTF assets.")
    parser.add_argument(
        "--only",
        nargs="+",
        choices=("all", "pagoda", "gates", "kondo", "walls"),
        default=["all"],
        help="Which asset bundle(s) to build.",
    )
    parser.add_argument("--render", action="store_true", help="Render Cycles verification PNGs.")
    parser.add_argument(
        "--render-dir",
        type=Path,
        default=Path(os.environ.get("TOJI_RENDER_DIR") or DEFAULT_RENDER_DIR),
        help="Output directory for Cycles verification PNGs.",
    )
    return parser.parse_args(argv)


def main():
    args = _parse_cli_args()
    targets = set(args.only)
    if "all" in targets or "pagoda" in targets:
        _build_pagoda_asset(args.render, args.render_dir)
    if "all" in targets or "gates" in targets:
        _build_gates_asset(args.render, args.render_dir)
    if "all" in targets or "kondo" in targets:
        _build_kondo_asset(args.render, args.render_dir)
    if "all" in targets or "walls" in targets:
        _build_walls_asset(args.render, args.render_dir)


if __name__ == "__main__":
    main()
