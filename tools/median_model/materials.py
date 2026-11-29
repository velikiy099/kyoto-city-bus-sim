"""Materials for Kyoto median strip props (lambertize-compatible Principled BSDF)."""

import bpy


def _get_bsdf(mat: bpy.types.Material):
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = next((n for n in nt.nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf is None:
        nt.nodes.clear()
        out = nt.nodes.new("ShaderNodeOutputMaterial")
        bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
        nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return nt, bsdf


def _make_textured_mat(name: str, image: bpy.types.Image, roughness: float = 0.85, metallic: float = 0.0):
    mat = bpy.data.materials.new(name)
    nt, bsdf = _get_bsdf(mat)
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if "Specular IOR Level" in bsdf.inputs:
        bsdf.inputs["Specular IOR Level"].default_value = 0.12
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = image
    nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    return mat


def _make_solid_mat(name: str, rgba, roughness: float = 0.6, metallic: float = 0.1, emissive_rgba=None, emissive_strength: float = 0.0):
    mat = bpy.data.materials.new(name)
    _, bsdf = _get_bsdf(mat)
    bsdf.inputs["Base Color"].default_value = rgba
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if "Specular IOR Level" in bsdf.inputs:
        bsdf.inputs["Specular IOR Level"].default_value = 0.35 if metallic > 0.2 else 0.15
    if emissive_rgba is not None and "Emission Color" in bsdf.inputs:
        bsdf.inputs["Emission Color"].default_value = emissive_rgba
        bsdf.inputs["Emission Strength"].default_value = emissive_strength
    return mat


def build_materials(textures: dict) -> dict:
    """Create median prop materials matched to Google Street View observations."""
    return {
        "Hedge": _make_textured_mat("MedianHedgeMat", textures["Hedge"], roughness=0.92),
        "Zebra": _make_textured_mat("MedianZebraMat", textures["Zebra"], roughness=0.58),
        "KeepLeftSign": _make_textured_mat("MedianKeepLeftSignMat", textures["KeepLeftSign"], roughness=0.45),
        "ChevronPlate": _make_textured_mat("MedianChevronPlateMat", textures["ChevronPlate"], roughness=0.50),
        "MetalBrown": _make_solid_mat("MedianMetalBrown", (0.23, 0.18, 0.15, 1.0), roughness=0.52, metallic=0.35),
        "MetalSilver": _make_solid_mat("MedianMetalSilver", (0.65, 0.68, 0.71, 1.0), roughness=0.42, metallic=0.55),
        "LampGlow": _make_solid_mat(
            "MedianLampGlow",
            (0.97, 0.97, 0.94, 1.0),
            roughness=0.25,
            metallic=0.0,
            emissive_rgba=(0.98, 0.95, 0.85, 1.0),
            emissive_strength=0.45,
        ),
        "OrangePost": _make_solid_mat("MedianOrangePost", (0.91, 0.35, 0.11, 1.0), roughness=0.45),
        "GreenPost": _make_solid_mat("MedianGreenPost", (0.11, 0.39, 0.24, 1.0), roughness=0.48),
        "ReflectWhite": _make_solid_mat("MedianReflectWhite", (0.96, 0.96, 0.94, 1.0), roughness=0.30, emissive_rgba=(0.9, 0.9, 0.9, 1.0), emissive_strength=0.12),
        "ReflectAmber": _make_solid_mat("MedianReflectAmber", (0.96, 0.62, 0.05, 1.0), roughness=0.30, emissive_rgba=(0.95, 0.60, 0.05, 1.0), emissive_strength=0.18),
    }
