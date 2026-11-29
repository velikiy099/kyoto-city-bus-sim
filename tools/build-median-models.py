"""Build procedural Kyoto central median strip 3D props (`public/models/median-props.glb`).

Run via:
    blender --background --python tools/build-median-models.py [-- --render] [--render-dir <dir>]
"""

import argparse
import os
import sys
from pathlib import Path

import bpy
from mathutils import Matrix, Vector

ROOT_DIR = Path(__file__).resolve().parent.parent
TOOLS_DIR = ROOT_DIR / "tools"
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

from median_model import PROP_NAMES, build_all_median_props, build_materials, build_textures

BLEND_OUT_PATH = TOOLS_DIR / "median-props.blend"
GLB_OUT_PATH = ROOT_DIR / "public" / "models" / "median-props.glb"
DEFAULT_RENDER_DIR = TOOLS_DIR / "cache" / "median-renders"


def _audit_props():
    print("=== MEDIAN PROPS BUILD AUDIT ===")
    for name in PROP_NAMES:
        root = bpy.data.objects.get(name)
        assert root is not None, f"Missing root Empty {name}"
        children = [o for o in root.children if o.type == "MESH"]
        assert children, f"{name} has no child meshes"
        total_tris = 0
        min_x = min_y_up = min_z = float("inf")
        max_x = max_y_up = max_z = float("-inf")
        for obj in children:
            me = obj.data
            me.calc_loop_triangles()
            total_tris += len(me.loop_triangles)
            for v in me.vertices:
                min_x, max_x = min(min_x, v.co.x), max(max_x, v.co.x)
                min_y_up, max_y_up = min(min_y_up, v.co.z), max(max_y_up, v.co.z)
                min_z, max_z = min(min_z, -v.co.y), max(max_z, -v.co.y)
        print(
            f"  {name}: meshes={len(children)} tris={total_tris} "
            f"W={max_x - min_x:.2f}m D={max_z - min_z:.2f}m H={max_y_up - min_y_up:.2f}m Y_up[{min_y_up:.3f}..{max_y_up:.2f}]"
        )
        assert abs(min_y_up) <= 0.01, f"{name} min_y_up={min_y_up:.4f} (must ground at 0.0)"
        assert total_tris <= 1500, f"{name} tris={total_tris} exceeds limit 1500"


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


def _render_verification_views(render_dir: Path, roots: list[bpy.types.Object]):
    render_dir.mkdir(parents=True, exist_ok=True)
    # Line up all 9 templates along X AFTER export
    xs = [-12.0, -8.5, -5.0, -2.5, 0.2, 2.5, 4.0, 5.5, 7.2]
    for r, x in zip(roots, xs):
        r.location.x = x

    bpy.ops.mesh.primitive_plane_add(size=40.0, location=(-2.0, 0.0, 0.0))
    ground = bpy.context.active_object
    gmat = bpy.data.materials.new("PreviewGround")
    gmat.use_nodes = True
    gmat.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value = (0.45, 0.46, 0.44, 1.0)
    gmat.node_tree.nodes["Principled BSDF"].inputs["Roughness"].default_value = 0.92
    ground.data.materials.append(gmat)

    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.device = "CPU"
    sc.cycles.samples = 24
    sc.render.resolution_x = 1280
    sc.render.resolution_y = 720
    sc.view_settings.view_transform = "Standard"

    world = bpy.data.worlds.new("PreviewWorld")
    sc.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes["Background"]
    bg.inputs["Color"].default_value = (0.70, 0.80, 0.90, 1.0)
    bg.inputs["Strength"].default_value = 0.85

    sun_data = bpy.data.lights.new("Sun", type="SUN")
    sun_data.energy = 3.2
    sun_obj = bpy.data.objects.new("Sun", sun_data)
    sc.collection.objects.link(sun_obj)
    _aim_camera_from_yup(sun_obj, (-12.0, 20.0, 18.0), (-2.0, 3.0, 0.0))

    cam_data = bpy.data.cameras.new("PreviewCam")
    cam_obj = bpy.data.objects.new("PreviewCam", cam_data)
    sc.collection.objects.link(cam_obj)
    sc.camera = cam_obj

    views = [
        ("median_props_lineup.png", (-2.0, 4.2, 22.0), (-2.0, 3.8, 0.0), 34),
        ("median_props_closeup.png", (2.2, 1.8, 10.5), (1.8, 0.9, 0.0), 38),
    ]
    for filename, eye, target, lens in views:
        cam_data.lens = lens
        _aim_camera_from_yup(cam_obj, eye, target)
        sc.render.filepath = str(render_dir / filename)
        bpy.ops.render.render(write_still=True)


def _parse_cli_args():
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    parser = argparse.ArgumentParser(description="Build Kyoto median strip glTF assets.")
    parser.add_argument("--render", action="store_true", help="Render Cycles verification PNGs.")
    parser.add_argument(
        "--render-dir",
        type=Path,
        default=Path(os.environ.get("MEDIAN_RENDER_DIR") or DEFAULT_RENDER_DIR),
        help="Output directory for Cycles verification PNGs.",
    )
    return parser.parse_args(argv)


def main():
    args = _parse_cli_args()
    bpy.ops.wm.read_factory_settings(use_empty=True)

    textures = build_textures()
    mats = build_materials(textures)
    roots = build_all_median_props(mats)
    _audit_props()

    bpy.ops.wm.save_as_mainfile(filepath=str(BLEND_OUT_PATH))
    bpy.ops.object.select_all(action="DESELECT")
    for root in roots:
        root.select_set(True)
        for ch in root.children:
            ch.select_set(True)

    GLB_OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(GLB_OUT_PATH),
        export_format="GLB",
        use_selection=True,
        export_yup=True,
        export_apply=True,
        export_normals=True,
        export_texcoords=True,
        export_materials="EXPORT",
        export_image_format="AUTO",
    )
    print(f"Exported {GLB_OUT_PATH} ({GLB_OUT_PATH.stat().st_size / 1024:.1f} KB)")

    if args.render:
        _render_verification_views(args.render_dir, roots)


if __name__ == "__main__":
    main()
