"""Modular Blender geometry & material builders for Kyoto NPC traffic vehicles.

Exports:
- `materials`: PBR & packed-PNG materials (`CarPaint`, `TruckCab`, `CarGlass`, badges, plates, siding)
- `prius`: Toyota Prius 50系後期 (ZVW51) passenger car (`Sedan`)
- `canter`: Mitsubishi Fuso Canter 9代目 ワイド・アルミバン (`Truck`)
"""
from . import canter, materials, prius

__all__ = ["canter", "materials", "prius"]
