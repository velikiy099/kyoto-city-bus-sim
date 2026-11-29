"""Build procedural Kyoto tree and shrub 3D assets (`public/models/trees.glb`).

Run via:
    blender --background --python tools/build-tree-models.py [-- --render] [--render-dir <dir>]

Workflow:
1. Starts from a clean empty scene.
2. Generates procedural bark & alpha-masked leaf-cluster textures via numpy.
3. Builds 4 tree species (`TreeKeyaki`, `TreeKusunoki`, `TreeGinkgo`, `TreeCedar`) and `Shrub`,
   each with `*_Trunk` and `*_Foliage` meshes at identity transform under the species root Empty.
4. Audits local Y-up bounding boxes, triangle counts, ground roots (`min_y_up <= 0`), and materials.
5. Saves `tools/trees.blend` and exports `public/models/trees.glb`.
6. Optionally renders Cycles verification PNGs into `tools/cache/tree-renders/`.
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

from tree_model import TREE_SPECS, build_all_trees, build_materials, build_textures

BLEND_OUT_PATH = TOOLS_DIR / "trees.blend"
GLB_OUT_PATH = ROOT_DIR / "public" / "models" / "trees.glb"
DEFAULT_RENDER_DIR = TOOLS_DIR / "cache" / "tree-renders"


def _audit_tree_models():
    print("=== TREE & SHRUB BUILD AUDIT ===")
    for spec in TREE_SPECS:
        root = bpy.data.objects.get(spec.name)
        assert root is not None, f"Missing root Empty {spec.name}"
        children = [o for o in root.children if o.type == "MESH"]
        assert len(children) == 2, f"{spec.name} expected 2 mesh children, got {len(children)}"
        total_tris = 0
        min_x = min_y = min_z = float("inf")
        max_x = max_y = max_z = float("-inf")
        for obj in children:
            me = obj.data
            me.calc_loop_triangles()
            tris = len(me.loop_triangles)
            total_tris += tris
            xs = [v.co.x for v in me.vertices]
            ys_up = [v.co.z for v in me.vertices]
            zs_fwd = [-v.co.y for v in me.vertices]
            min_x, max_x = min(min_x, min(xs)), max(max_x, max(xs))
            min_y, max_y = min(min_y, min(ys_up)), max(max_y, max(ys_up))
            min_z, max_z = min(min_z, min(zs_fwd)), max(max_z, max(zs_fwd))
            mats = [m.name if m else None for m in me.materials]
            print(f"  {obj.name}: verts={len(me.vertices)} tris={tris} mats={mats}")
        print(
            f"{spec.name}: total_tris={total_tris} "
            f"BBox X[{min_x:.2f}..{max_x:.2f}] Y_up[{min_y:.2f}..{max_y:.2f}] Z[{min_z:.2f}..{max_z:.2f}]"
        )
        assert min_y <= 0.0, f"{spec.name} trunk does not anchor at ground (min_y={min_y:.3f})"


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
    # Temporarily lay out species side-by-side along X for lineup renders (after GLB export!).
    offsets = {
        "TreeKeyaki": (-10.5, 0.0, 0.0),
        "TreeKusunoki": (-3.5, 0.0, 0.0),
        "TreeGinkgo": (3.2, 0.0, 0.0),
        "TreeCedar": (9.2, 0.0, 0.0),
        "Shrub": (14.2, 0.0, 0.0),
    }
    for r in roots:
        r.location = offsets[r.name]

    # Simple grey-earth ground plane for contact shadow visual check.
    bpy.ops.mesh.primitive_plane_add(size=45.0, location=(2.0, 0.0, 0.0))
    ground = bpy.context.active_object
    gmat = bpy.data.materials.new("PreviewGround")
    gmat.use_nodes = True
    gmat.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value = (0.36, 0.37, 0.34, 1.0)
    gmat.node_tree.nodes["Principled BSDF"].inputs["Roughness"].default_value = 0.95
    ground.data.materials.append(gmat)

    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.device = "CPU"
    sc.cycles.samples = 28
    sc.cycles.transparent_max_bounces = 24
    sc.render.resolution_x = 1280
    sc.render.resolution_y = 720
    sc.view_settings.view_transform = "Standard"

    world = bpy.data.worlds.new("PreviewWorld")
    sc.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes["Background"]
    bg.inputs["Color"].default_value = (0.68, 0.78, 0.88, 1.0)
    bg.inputs["Strength"].default_value = 0.85

    sun_data = bpy.data.lights.new("Sun", type="SUN")
    sun_data.energy = 3.2
    sun_obj = bpy.data.objects.new("Sun", sun_data)
    sc.collection.objects.link(sun_obj)
    _aim_camera_from_yup(sun_obj, (-12.0, 18.0, 16.0), (2.0, 2.5, 0.0))

    cam_data = bpy.data.cameras.new("PreviewCam")
    cam_data.lens = 36
    cam_obj = bpy.data.objects.new("PreviewCam", cam_data)
    sc.collection.objects.link(cam_obj)
    sc.camera = cam_obj

    views = [
        ("lineup_front.png", (1.8, 3.8, 26.0), (1.8, 3.4, 0.0), 34),
        ("lineup_34.png", (-14.0, 6.2, 22.0), (1.5, 3.4, 0.0), 35),
        ("closeup_keyaki.png", (-10.5, 4.0, 9.8), (-10.5, 3.8, 0.0), 42),
        ("closeup_shrub.png", (12.2, 1.6, 3.8), (14.2, 0.55, 0.0), 48),
    ]
    for filename, eye, target, lens in views:
        cam_data.lens = lens
        _aim_camera_from_yup(cam_obj, eye, target)
        sc.render.filepath = str(render_dir / filename)
        bpy.ops.render.render(write_still=True)
        print(f"Rendered {render_dir / filename}")


def _parse_cli_args():
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    parser = argparse.ArgumentParser(description="Build Kyoto botanical tree & shrub glTF assets.")
    parser.add_argument("--render", action="store_true", help="Render Cycles verification PNGs.")
    parser.add_argument(
        "--render-dir",
        type=Path,
        default=Path(os.environ.get("TREE_RENDER_DIR") or DEFAULT_RENDER_DIR),
        help="Output directory for Cycles verification PNGs.",
    )
    return parser.parse_args(argv)


def main():
    args = _parse_cli_args()
    bpy.ops.wm.read_factory_settings(use_empty=True)

    textures = build_textures()
    mats = build_materials(textures)
    roots = build_all_trees(mats)
    _audit_tree_models()

    bpy.ops.wm.save_as_mainfile(filepath=str(BLEND_OUT_PATH))
    print(f"Saved {BLEND_OUT_PATH}")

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
    )
    print(f"Exported {GLB_OUT_PATH} ({GLB_OUT_PATH.stat().st_size / 1024:.1f} KB)")

    if args.render:
        _render_verification_views(args.render_dir, roots)


if __name__ == "__main__":
    main()
