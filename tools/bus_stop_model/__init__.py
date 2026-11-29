"""Modular Blender builders for Kyoto City Bus stops (pole-only & Kyoto Model shelter).

Exports:
- `materials`: PBR & packed-PNG materials (poles, Kyoto bronze frame, glazing, wood, signs)
- `pole`: Standard Kyoto City Bus pole (`BusStopPole`)
- `shelter`: Kyoto Model cantilevered bus shelter (`BusStopShelter`)
"""
from . import materials, pole, shelter

__all__ = ["materials", "pole", "shelter"]
