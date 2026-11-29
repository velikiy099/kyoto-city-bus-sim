"""Build script for Kyoto City Bus stop models (`BusStopPole` & `BusStopShelter`).

Run via:
    blender --background --python tools/build-bus-stop-models.py [-- --render-dir <dir>] [--skip-renders]

Workflow:
1. Starts from a clean empty scene.
2. Builds `bus_stop_model.materials.build_materials()`, `pole.build(mats)` (`BusStopPole`),
   and `shelter.build(mats)` (`BusStopShelter`).
3. Audits local Three.js Y-up bounding boxes, triangle counts, materials, and ground contact (`min_y_up == 0.0`).
4. Saves `tools/bus-stops.blend`.
5. Exports ONLY `BusStopPole` and `BusStopShelter` to `public/models/bus-stops.glb` (`export_yup=True`, `use_selection=True`).
6. Renders 8 Cycles CPU verification PNGs into `tools/cache/bus-stop-renders/`.
"""
import argparse
import math
import os
import sys
from pathlib import Path

import bpy
from mathutils import Matrix

ROOT_DIR = Path(__file__).resolve().parent.parent
TOOLS_DIR = ROOT_DIR / "tools"
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

from bus_model.geom import MeshBuilder, yup_to_blender_vec
from bus_model.materials import get_principled_bsdf
from bus_stop_model import materials as stop_mats, pole, shelter

BLEND_OUT_PATH = TOOLS_DIR / "bus-stops.blend"
GLB_OUT_PATH = ROOT_DIR / "public" / "models" / "bus-stops.glb"
DEFAULT_RENDER_DIR = TOOLS_DIR / "cache" / "bus-stop-renders"

STOP_OBJECTS = ("BusStopPole", "BusStopShelter")


def _select_stop_objects():
    bpy.ops.object.select_all(action="DESELECT")
    objs = [bpy.data.objects[n] for n in STOP_OBJECTS if n in bpy.data.objects]
    for o in objs:
        o.select_set(True)
    if objs:
        bpy.context.view_layer.objects.active = objs[0]
    return objs


def _audit_stop_models():
    print("=== BUS STOP BUILD AUDIT ===")
    for name in STOP_OBJECTS:
        obj = bpy.data.objects.get(name)
        assert obj is not None and obj.type == "MESH", f"Missing mesh object {name}"
        me = obj.data
        me.calc_loop_triangles()
        xs = [v.co.x for v in me.vertices]
        ys_up = [v.co.z for v in me.vertices]
        zs_fwd = [-v.co.y for v in me.vertices]
        mats = [m.name if m else None for m in me.materials]
        min_y = min(ys_up)
        print(
            f"{name}: bl_loc={tuple(round(x, 3) for x in obj.location)} "
            f"verts={len(me.vertices)} tris={len(me.loop_triangles)}"
        )
        print(
            f"  Three.js local BBox: "
            f"X[{min(xs):.3f}..{max(xs):.3f}] (W={max(xs)-min(xs):.3f}m), "
            f"Y_up[{min_y:.3f}..{max(ys_up):.3f}] (H={max(ys_up)-min_y:.3f}m), "
            f"Z_fwd[{min(zs_fwd):.3f}..{max(zs_fwd):.3f}] (D={max(zs_fwd)-min(zs_fwd):.3f}m)"
        )
        print(f"  Materials ({len(mats)}): {mats}")
        assert abs(min_y) < 0.005, f"{name} ground contact min_y={min_y:.4f} != 0"

    pole_mats = {m.name for m in bpy.data.objects["BusStopPole"].data.materials if m}
    shelter_mats = {m.name for m in bpy.data.objects["BusStopShelter"].data.materials if m}
    for req in ("StopBlueHead", "PoleSignBoard", "PoleSignFront", "StopTimetable"):
        assert req in pole_mats, f"BusStopPole missing material {req}"
    for req in ("ShelterSignMain", "ShelterSignRoad", "ShelterSignBlade", "StopGlass", "StopRoofGlass", "StopAdPoster", "StopTimetable"):
        assert req in shelter_mats, f"BusStopShelter missing material {req}"


def _aim_camera_from_yup(cam_obj, eye_yup, target_yup, up_yup=(0.0, 1.0, 0.0)):
    eye_v = yup_to_blender_vec(eye_yup)
    tgt_v = yup_to_blender_vec(target_yup)
    up_v = yup_to_blender_vec(up_yup).normalized()
    forward = (tgt_v - eye_v).normalized()
    if abs(forward.dot(up_v)) > 0.999:
        up_v = yup_to_blender_vec((1.0, 0.0, 0.0))
    right = forward.cross(up_v).normalized()
    cam_up = right.cross(forward).normalized()
    rot = Matrix((right, cam_up, -forward)).transposed()
    M = rot.to_4x4()
    M.translation = eye_v
    cam_obj.matrix_world = M


def _parse_cli_args():
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    parser = argparse.ArgumentParser(description="Build Kyoto City Bus stop models (pole & shelter).")
    parser.add_argument(
        "--render-dir",
        type=Path,
        default=Path(os.environ.get("BUS_STOP_RENDER_DIR") or DEFAULT_RENDER_DIR),
        help="Output directory for Cycles verification PNGs.",
    )
    parser.add_argument(
        "--skip-renders",
        action="store_true",
        help="Skip Cycles verification PNG rendering.",
    )
    return parser.parse_args(argv)


def _render_verification_views(render_dir: Path):
    render_dir.mkdir(parents=True, exist_ok=True)
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.device = "CPU"
    sc.cycles.samples = 24
    if hasattr(sc.cycles, "use_denoising"):
        sc.cycles.use_denoising = False
    sc.render.film_transparent = False
    sc.view_settings.view_transform = "Standard"
    sc.view_settings.look = "None"

    world = bpy.data.worlds.get("StopVerifyWorld") or bpy.data.worlds.new("StopVerifyWorld")
    world.use_nodes = True
    bg = next((n for n in world.node_tree.nodes if n.type == "BACKGROUND"), None)
    if bg:
        bg.inputs[0].default_value = (0.58, 0.66, 0.76, 1.0)
        bg.inputs[1].default_value = 1.1
    sc.world = world

    mb_gnd = MeshBuilder()
    gnd_mat = bpy.data.materials.new("_StopVerifyGround")
    gnd_mat.use_nodes = True
    g_bsdf = get_principled_bsdf(gnd_mat)
    g_bsdf.inputs["Base Color"].default_value = (0.25, 0.27, 0.29, 1.0)
    g_bsdf.inputs["Roughness"].default_value = 0.85
    mb_gnd.quad((-6.0, -0.002, -8.0), (-6.0, -0.002, 8.0), (14.0, -0.002, 8.0), (14.0, -0.002, -8.0), gnd_mat)
    gnd_obj = mb_gnd.build("_StopVerifyGroundObj", parent=None)

    temp_objs = [gnd_obj]
    temp_lights = []
    for lname, lpos, ltgt, energy in (
        ("_StopSunKey", (-8.0, 12.0, 14.0), (2.0, 1.2, -0.5), 3.2),
        ("_StopSunFill", (10.0, 9.0, -10.0), (2.0, 1.2, -0.5), 1.8),
    ):
        ld = bpy.data.lights.new(lname, "SUN")
        ld.energy = energy
        ld.angle = math.radians(8.0)
        lo = bpy.data.objects.new(lname, ld)
        sc.collection.objects.link(lo)
        _aim_camera_from_yup(lo, lpos, ltgt)
        temp_objs.append(lo)
        temp_lights.append(ld)

    cam_data = bpy.data.cameras.new("_StopVerifyCam")
    cam_obj = bpy.data.objects.new("_StopVerifyCam", cam_data)
    sc.collection.objects.link(cam_obj)
    sc.camera = cam_obj
    temp_objs.append(cam_obj)

    saved_hide = {o.name: o.hide_render for o in bpy.data.objects}

    specs = [
        ("BusStopPole", 0.0, [
            ("pole_34_approach.png", "PERSP", 800, 900, 42.0, (-2.6, 1.55, 2.8), (0.0, 1.22, 0.08)),
            ("pole_front_road.png", "ORTHO", 700, 900, 2.75, (0.0, 1.24, 6.0), (0.0, 1.24, 0.0)),
            ("pole_side_approach.png", "ORTHO", 700, 900, 2.75, (-6.0, 1.24, 0.08), (0.0, 1.24, 0.08)),
            ("pole_34_rear.png", "PERSP", 800, 900, 42.0, (2.6, 1.55, -2.5), (0.0, 1.22, 0.05)),
        ]),
        ("BusStopShelter", 5.0, [
            ("shelter_34_approach.png", "PERSP", 1100, 760, 38.0, (-5.6, 2.15, 4.4), (-1.2, 1.25, -0.85)),
            ("shelter_34_downstream.png", "PERSP", 1100, 760, 38.0, (3.6, 2.10, -4.6), (-1.2, 1.25, -0.85)),
            ("shelter_front_road.png", "ORTHO", 1100, 700, 4.6, (-1.4, 1.35, 7.0), (-1.4, 1.35, -0.85)),
            ("shelter_side_approach.png", "ORTHO", 800, 700, 3.1, (-8.0, 1.35, -0.85), (-1.4, 1.35, -0.85)),
        ]),
    ]

    for target_name, x_off, views in specs:
        for o in bpy.data.objects:
            o.hide_render = o.name not in (target_name, gnd_obj.name)
        for fname, kind, rx, ry, param, eye_local, tgt_local in views:
            sc.render.resolution_x = rx
            sc.render.resolution_y = ry
            cam_data.type = kind
            cam_data.clip_start = 0.05
            cam_data.clip_end = 100.0
            if kind == "ORTHO":
                cam_data.ortho_scale = param
            else:
                cam_data.lens = param
                cam_data.sensor_width = 36.0
            eye = (eye_local[0] + x_off, eye_local[1], eye_local[2])
            tgt = (tgt_local[0] + x_off, tgt_local[1], tgt_local[2])
            _aim_camera_from_yup(cam_obj, eye, tgt, (0.0, 1.0, 0.0))
            out_path = render_dir / fname
            sc.render.filepath = str(out_path)
            bpy.ops.render.render(write_still=True)
            print(f"Rendered {out_path}")

    for o in bpy.data.objects:
        if o.name in saved_hide:
            o.hide_render = saved_hide[o.name]
    gnd_mesh = gnd_obj.data
    for o in temp_objs:
        bpy.data.objects.remove(o, do_unlink=True)
    for ld in temp_lights:
        bpy.data.lights.remove(ld)
    bpy.data.cameras.remove(cam_data)
    bpy.data.meshes.remove(gnd_mesh)
    bpy.data.materials.remove(gnd_mat)


def main():
    args = _parse_cli_args()
    bpy.ops.wm.read_factory_settings(use_empty=True)

    mats = stop_mats.build_materials()
    pole.build(mats)
    shelter.build(mats)
    bpy.context.view_layer.update()

    _audit_stop_models()

    BLEND_OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(BLEND_OUT_PATH))
    print(f"Saved {BLEND_OUT_PATH}")

    GLB_OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    _select_stop_objects()
    bpy.ops.export_scene.gltf(
        filepath=str(GLB_OUT_PATH),
        export_format="GLB",
        use_selection=True,
        export_yup=True,
    )
    print(f"Exported {GLB_OUT_PATH} ({GLB_OUT_PATH.stat().st_size / 1024:.1f} KB)")

    if not args.skip_renders:
        _render_verification_views(args.render_dir.resolve())
    print("Bus stop build, export, and verification complete.")


if __name__ == "__main__":
    main()
