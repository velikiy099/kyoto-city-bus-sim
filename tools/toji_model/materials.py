"""Materials for Toji Temple historical structures."""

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


def _make_textured_mat(name: str, image: bpy.types.Image, roughness: float = 0.88, metallic: float = 0.0) -> bpy.types.Material:
    mat = bpy.data.materials.new(name)
    nt, bsdf = _get_bsdf(mat)
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if "Specular IOR Level" in bsdf.inputs:
        bsdf.inputs["Specular IOR Level"].default_value = 0.12 if metallic == 0.0 else 0.45
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = image
    nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    return mat


def _make_solid_mat(name: str, rgba, roughness: float = 0.85, metallic: float = 0.0) -> bpy.types.Material:
    mat = bpy.data.materials.new(name)
    _, bsdf = _get_bsdf(mat)
    bsdf.inputs["Base Color"].default_value = rgba
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if "Specular IOR Level" in bsdf.inputs:
        bsdf.inputs["Specular IOR Level"].default_value = 0.12 if metallic == 0.0 else 0.45
    return mat


def build_materials(textures: dict) -> dict:
    """Create material palette matched to reference photos and lambertize()."""
    return {
        "RoofTile": _make_textured_mat("TojiRoofTile", textures["RoofTile"], roughness=0.86),
        "TimberDark": _make_textured_mat("TojiTimberDark", textures["TimberDark"], roughness=0.92),
        "TimberWarm": _make_textured_mat("TojiTimberWarm", textures["TimberWarm"], roughness=0.90),
        "Clapboard": _make_textured_mat("TojiClapboard", textures["Clapboard"], roughness=0.92),
        "Plaster": _make_textured_mat("TojiPlaster", textures["Plaster"], roughness=0.95),
        "Granite": _make_textured_mat("TojiGranite", textures["Granite"], roughness=0.92),
        "BronzePatina": _make_textured_mat("TojiBronzePatina", textures["BronzePatina"], roughness=0.52, metallic=0.35),
        "Lantern": _make_textured_mat("TojiLantern", textures["Lantern"], roughness=0.80),
        "Noren": _make_textured_mat("TojiNoren", textures["Noren"], roughness=0.95),
        "Signboard": _make_textured_mat("TojiSignboard", textures["Signboard"], roughness=0.88),
        "TsukijiWall": _make_textured_mat("TojiTsukijiWall", textures["TsukijiWall"], roughness=0.94),
        "Renji": _make_textured_mat("TojiRenji", textures["Renji"], roughness=0.92),
        "Lattice": _make_textured_mat("TojiLattice", textures["Lattice"], roughness=0.90),
        "WoodTip": _make_solid_mat("TojiWoodTip", (0.86, 0.83, 0.76, 1.0), roughness=0.88),
        "Brass": _make_solid_mat("TojiBrass", (0.64, 0.51, 0.24, 1.0), roughness=0.45, metallic=0.65),
        "Iron": _make_solid_mat("TojiIron", (0.12, 0.13, 0.15, 1.0), roughness=0.55, metallic=0.45),
        "Bamboo": _make_solid_mat("TojiBamboo", (0.60, 0.52, 0.36, 1.0), roughness=0.84),
    }
