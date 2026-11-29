"""Materials for Kyoto trees and shrubs (bark + alpha-masked glTF leaf cards)."""

import bpy


def _clear_and_get_bsdf(mat: bpy.types.Material):
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = next((n for n in nt.nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf is None:
        nt.nodes.clear()
        out = nt.nodes.new("ShaderNodeOutputMaterial")
        bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
        nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return nt, bsdf


def _make_bark_material(name: str, image: bpy.types.Image) -> bpy.types.Material:
    mat = bpy.data.materials.new(name)
    nt, bsdf = _clear_and_get_bsdf(mat)
    bsdf.inputs["Roughness"].default_value = 0.92
    if "Specular IOR Level" in bsdf.inputs:
        bsdf.inputs["Specular IOR Level"].default_value = 0.05
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = image
    nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    return mat


def _make_foliage_material(name: str, image: bpy.types.Image, alpha_cutoff: float = 0.45) -> bpy.types.Material:
    mat = bpy.data.materials.new(name)
    mat.use_backface_culling = False
    nt, bsdf = _clear_and_get_bsdf(mat)
    bsdf.inputs["Roughness"].default_value = 0.78
    if "Specular IOR Level" in bsdf.inputs:
        bsdf.inputs["Specular IOR Level"].default_value = 0.08
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = image
    # Using GREATER_THAN triggers Blender glTF exporter to emit alphaMode="MASK" + alphaCutoff=0.45.
    gt = nt.nodes.new("ShaderNodeMath")
    gt.operation = "GREATER_THAN"
    gt.inputs[1].default_value = alpha_cutoff
    nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    nt.links.new(tex.outputs["Alpha"], gt.inputs[0])
    nt.links.new(gt.outputs["Value"], bsdf.inputs["Alpha"])
    return mat


def build_materials(textures: dict) -> dict:
    """Create bark and foliage materials mapped to generated textures."""
    return {
        "TreeBarkBroadleaf": _make_bark_material("TreeBarkBroadleaf", textures["BarkBroadleaf"]),
        "TreeBarkConifer": _make_bark_material("TreeBarkConifer", textures["BarkConifer"]),
        "TreeFoliageKeyaki": _make_foliage_material("TreeFoliageKeyaki", textures["LeafClusterKeyaki"]),
        "TreeFoliageKusunoki": _make_foliage_material("TreeFoliageKusunoki", textures["LeafClusterKusunoki"]),
        "TreeFoliageGinkgo": _make_foliage_material("TreeFoliageGinkgo", textures["LeafClusterGinkgo"]),
        "TreeFoliageCedar": _make_foliage_material("TreeFoliageCedar", textures["LeafClusterCedar"]),
        "TreeFoliageShrub": _make_foliage_material("TreeFoliageShrub", textures["LeafClusterShrub"]),
    }
