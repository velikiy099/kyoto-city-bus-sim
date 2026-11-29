"""Procedural Kyoto botanical 3D tree and shrub assets (`trees.glb`)."""

from .geometry import TREE_SPECS, build_all_trees
from .materials import build_materials
from .textures import build_textures

__all__ = ["TREE_SPECS", "build_all_trees", "build_materials", "build_textures"]
