"""Build script for NPC traffic vehicle models (`Sedan`: Toyota Prius 50系後期, `Truck`: Mitsubishi Fuso Canter 9代目).

Run via:
    blender --background --python tools/build-traffic-models.py [-- --render-dir <dir>] [--skip-renders]

Workflow:
1. Loads `tools/bus-model.blend`.
2. Removes only old `Sedan` & `Truck` objects (and orphan traffic-only meshes/materials),
   preserving the Kyoto City Bus (`Body`, `WheelPivot*`), `Passenger`, `TreeA`, `TreeB`, and bus materials.
3. Builds `traffic_model.materials.build_materials()`, `prius.build(mats)` (`Sedan`), and `canter.build(mats)` (`Truck`).
4. Audits local Three.js Y-up bounding boxes, triangle counts, materials, and ground contact (`min_y_up == 0.0`).
5. Saves clean `tools/bus-model.blend`.
6. Exports ONLY `Sedan` and `Truck` to `public/models/vehicles.glb` (`export_yup=True`, `use_selection=True`).
7. Renders 10 Cycles CPU verification PNGs (front/rear/left/3-4 front-left/3-4 rear-right for both vehicles).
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
from traffic_model import canter, materials as traffic_mats, prius

BLEND_MAIN_PATH = TOOLS_DIR / "bus-model.blend"
GLB_OUT_PATH = ROOT_DIR / "public" / "models" / "vehicles.glb"
DEFAULT_RENDER_DIR = TOOLS_DIR / "cache" / "traffic-renders"

TRAFFIC_OBJECTS = ("Sedan", "Truck")


def _iter_hierarchy(root):
    """Yield `root` and all descendants in depth-first order."""
    yield root
    for ch in list(root.children):
        yield from _iter_hierarchy(ch)


def _clean_old_traffic_objects():
    """Remove existing `Sedan` / `Truck` hierarchies and unused traffic-only data blocks."""
    to_remove = set()
    for name in TRAFFIC_OBJECTS:
        root = bpy.data.objects.get(name)
        if root is not None:
            for obj in _iter_hierarchy(root):
                to_remove.add(obj)
    for o in list(bpy.data.objects):
        if o.name.startswith(("SedanBody", "SedanWheel", "TruckBody", "TruckWheel")):
            to_remove.add(o)
    for obj in to_remove:
        bpy.data.objects.remove(obj, do_unlink=True)

    for me in list(bpy.data.meshes):
        if me.users == 0:
            bpy.data.meshes.remove(me)

    for mat in list(bpy.data.materials):
        if mat.users == 0 and mat.name in traffic_mats.TRAFFIC_MATERIALS:
            bpy.data.materials.remove(mat)


def _select_traffic_objects():
    """Select ONLY `Sedan`, `Truck`, and all their descendants for glTF export."""
    bpy.ops.object.select_all(action="DESELECT")
    roots = [bpy.data.objects[n] for n in TRAFFIC_OBJECTS if n in bpy.data.objects]
    for r in roots:
        for o in _iter_hierarchy(r):
            o.select_set(True)
    if roots:
        bpy.context.view_layer.objects.active = roots[0]
    return roots


def _audit_traffic_models():
    """Print local Three.js Y-up bounds, triangle counts, and assert hierarchy & material contracts."""
    print("=== TRAFFIC VEHICLE BUILD AUDIT ===")
    for name in TRAFFIC_OBJECTS:
        root = bpy.data.objects.get(name)
        assert root is not None, f"Missing root object {name}"
        meshes = [o for o in _iter_hierarchy(root) if o.type == "MESH"]
        assert meshes, f"No mesh descendants under {name}"

        inv_root = root.matrix_world.inverted()
        xs, ys_up, zs_fwd = [], [], []
        total_verts = 0
        total_tris = 0
        mat_names = []
        seen_mats = set()

        for mo in meshes:
            me = mo.data
            me.calc_loop_triangles()
            total_verts += len(me.vertices)
            total_tris += len(me.loop_triangles)
            M_local = inv_root @ mo.matrix_world
            for v in me.vertices:
                p_bl = M_local @ v.co
                xs.append(p_bl.x)
                ys_up.append(p_bl.z)
                zs_fwd.append(-p_bl.y)
            for m in me.materials:
                if m and m.name not in seen_mats:
                    seen_mats.add(m.name)
                    mat_names.append(m.name)

        min_y = min(ys_up)
        print(
            f"{name}: bl_loc={tuple(round(x, 3) for x in root.location)} "
            f"meshes={len(meshes)} verts={total_verts} tris={total_tris}"
        )
        print(
            f"  Three.js local BBox: "
            f"X[{min(xs):.3f}..{max(xs):.3f}] (W={max(xs)-min(xs):.3f}m), "
            f"Y_up[{min_y:.3f}..{max(ys_up):.3f}] (H={max(ys_up)-min_y:.3f}m), "
            f"Z_fwd[{min(zs_fwd):.3f}..{max(zs_fwd):.3f}] (L={max(zs_fwd)-min(zs_fwd):.3f}m)"
        )
        print(f"  Materials ({len(mat_names)}): {mat_names}")
        assert abs(min_y) < 0.005, f"{name} ground contact min_y={min_y:.4f} != 0"
        assert "CarGlass" in seen_mats, f"{name} missing CarGlass material"

        body_obj = bpy.data.objects.get(f"{name}Body")
        assert body_obj is not None and body_obj.parent == root, f"Missing {name}Body parented to {name}"
        for code in ("FL", "FR", "RL", "RR"):
            piv = bpy.data.objects.get(f"{name}WheelPivot{code}")
            whl = bpy.data.objects.get(f"{name}Wheel{code}")
            assert piv is not None and piv.parent == root, f"Missing {name}WheelPivot{code} under {name}"
            assert whl is not None and whl.parent == piv, f"Missing {name}Wheel{code} under {name}WheelPivot{code}"
            assert whl.location.length < 1e-4, f"{name}Wheel{code} non-zero local offset {whl.location}"

    sedan_mats = {m.name for mo in _iter_hierarchy(bpy.data.objects["Sedan"]) if mo.type == "MESH" for m in mo.data.materials if m}
    truck_mats = {m.name for mo in _iter_hierarchy(bpy.data.objects["Truck"]) if mo.type == "MESH" for m in mo.data.materials if m}
    assert "CarPaint" in sedan_mats, "Sedan missing CarPaint"
    assert "TruckCab" in truck_mats, "Truck missing TruckCab"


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
    parser = argparse.ArgumentParser(description="Build NPC traffic vehicles (Prius & Canter).")
    parser.add_argument(
        "--render-dir",
        type=Path,
        default=Path(os.environ.get("TRAFFIC_RENDER_DIR") or DEFAULT_RENDER_DIR),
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

    world = bpy.data.worlds.get("VerifyWorld") or bpy.data.worlds.new("VerifyWorld")
    world.use_nodes = True
    bg = next((n for n in world.node_tree.nodes if n.type == "BACKGROUND"), None)
    if bg:
        bg.inputs[0].default_value = (0.58, 0.66, 0.76, 1.0)
        bg.inputs[1].default_value = 1.1
    sc.world = world

    # Ground plane covering X in [0..22], Z in [-10..10]
    mb_gnd = MeshBuilder()
    gnd_mat = bpy.data.materials.new("_TrafficVerifyGround")
    gnd_mat.use_nodes = True
    g_bsdf = get_principled_bsdf(gnd_mat)
    g_bsdf.inputs["Base Color"].default_value = (0.22, 0.24, 0.26, 1.0)
    g_bsdf.inputs["Roughness"].default_value = 0.85
    mb_gnd.quad((-4.0, -0.002, -10.0), (-4.0, -0.002, 10.0), (24.0, -0.002, 10.0), (24.0, -0.002, -10.0), gnd_mat)
    gnd_obj = mb_gnd.build("_TrafficVerifyGroundObj", parent=None)

    temp_objs = [gnd_obj]
    temp_lights = []
    for lname, lpos, ltgt, energy in (
        ("_TrafficSunKey", (18.0, 16.0, 14.0), (10.0, 1.0, 0.0), 3.2),
        ("_TrafficSunFill", (-6.0, 10.0, -10.0), (10.0, 1.0, 0.0), 1.8),
    ):
        ld = bpy.data.lights.new(lname, "SUN")
        ld.energy = energy
        ld.angle = math.radians(8.0)
        lo = bpy.data.objects.new(lname, ld)
        sc.collection.objects.link(lo)
        _aim_camera_from_yup(lo, lpos, ltgt)
        temp_objs.append(lo)
        temp_lights.append(ld)

    cam_data = bpy.data.cameras.new("_TrafficVerifyCam")
    cam_obj = bpy.data.objects.new("_TrafficVerifyCam", cam_data)
    sc.collection.objects.link(cam_obj)
    sc.camera = cam_obj
    temp_objs.append(cam_obj)

    saved_hide = {o.name: o.hide_render for o in bpy.data.objects}

    specs = [
        ("Sedan", 7.0, 0.78, [
            ("sedan_34_front_left.png", "PERSP", 1000, 700, 42.0, (4.2, 1.75, 5.4), (0.0, 0.70, 0.10)),
            ("sedan_34_rear_right.png", "PERSP", 1000, 700, 42.0, (-4.2, 1.75, -5.4), (0.0, 0.70, -0.10)),
            ("sedan_ortho_front.png", "ORTHO", 800, 650, 2.55, (0.0, 0.76, 8.0), (0.0, 0.76, 0.0)),
            ("sedan_ortho_rear.png", "ORTHO", 800, 650, 2.55, (0.0, 0.76, -8.0), (0.0, 0.76, 0.0)),
            ("sedan_ortho_left.png", "ORTHO", 1100, 560, 5.2, (8.0, 0.76, 0.0), (0.0, 0.76, 0.0)),
        ]),
        ("Truck", 13.0, 1.44, [
            ("truck_34_front_left.png", "PERSP", 1000, 700, 40.0, (5.4, 2.55, 7.2), (0.0, 1.35, 0.25)),
            ("truck_34_rear_right.png", "PERSP", 1000, 700, 40.0, (-5.4, 2.55, -7.2), (0.0, 1.35, -0.25)),
            ("truck_ortho_front.png", "ORTHO", 800, 800, 3.4, (0.0, 1.44, 9.0), (0.0, 1.44, 0.0)),
            ("truck_ortho_rear.png", "ORTHO", 800, 800, 3.4, (0.0, 1.44, -9.0), (0.0, 1.44, 0.0)),
            ("truck_ortho_left.png", "ORTHO", 1200, 650, 7.2, (9.0, 1.44, 0.0), (0.0, 1.44, 0.0)),
        ]),
    ]

    for target_name, x_off, _, views in specs:
        visible_names = {o.name for o in _iter_hierarchy(bpy.data.objects[target_name])}
        visible_names.add(gnd_obj.name)
        for o in bpy.data.objects:
            o.hide_render = o.name not in visible_names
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
    print(f"Loading {BLEND_MAIN_PATH} ...")
    bpy.ops.wm.open_mainfile(filepath=str(BLEND_MAIN_PATH))

    _clean_old_traffic_objects()

    mats = traffic_mats.build_materials()
    prius.build(mats)
    canter.build(mats)
    bpy.context.view_layer.update()

    _audit_traffic_models()

    bpy.ops.wm.save_as_mainfile(filepath=str(BLEND_MAIN_PATH))
    print(f"Saved updated {BLEND_MAIN_PATH}")

    GLB_OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    _select_traffic_objects()
    bpy.ops.export_scene.gltf(
        filepath=str(GLB_OUT_PATH),
        export_format="GLB",
        use_selection=True,
        export_yup=True,
    )
    print(f"Exported {GLB_OUT_PATH} ({GLB_OUT_PATH.stat().st_size / 1024:.1f} KB)")

    if not args.skip_renders:
        _render_verification_views(args.render_dir.resolve())
    print("Traffic vehicle build, export, and verification complete.")


if __name__ == "__main__":
    main()
