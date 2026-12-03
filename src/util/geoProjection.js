/**
 * Equirectangular coordinate projection matching Kyoto/PLATEAU world data
 * (`data/regions/kyoto/region.json`, `tools/lib/channelization-geometry.mjs`,
 * `tools/world/convert_citygml.py`).
 *
 * World axes in Three.js:
 *   +X = East  (+lon)
 *   -X = West  (-lon)
 *   -Z = North (+lat)
 *   +Z = South (-lat)
 *   +Y = Up    (elevation)
 */

export const METERS_PER_DEG_LAT = 111320;
export const DEFAULT_PROJ_ORIGIN = [34.9746902, 135.7422893];

export function metersPerDegLon(originLat = DEFAULT_PROJ_ORIGIN[0]) {
  return METERS_PER_DEG_LAT * Math.cos((originLat * Math.PI) / 180);
}

/** Convert geographic [lat, lon] (degrees) to Three.js world [x, z] (meters). */
export function latLonToXZ(lat, lon, projOrigin = DEFAULT_PROJ_ORIGIN) {
  const [oLat, oLon] = projOrigin ?? DEFAULT_PROJ_ORIGIN;
  const mLon = metersPerDegLon(oLat);
  return [(lon - oLon) * mLon, -(lat - oLat) * METERS_PER_DEG_LAT];
}

/** Convert Three.js world [x, z] (meters) to geographic [lat, lon] (degrees). */
export function xzToLatLon(x, z, projOrigin = DEFAULT_PROJ_ORIGIN) {
  const [oLat, oLon] = projOrigin ?? DEFAULT_PROJ_ORIGIN;
  const mLon = metersPerDegLon(oLat);
  return [oLat - z / METERS_PER_DEG_LAT, oLon + x / mLon];
}

/**
 * Compute Google Earth camera distance (`<alt>d` in `earth.google.com/web/@...`)
 * corresponding to a target vertical ground span in meters for vertical FOV `fovDeg`.
 */
export function googleEarthDistanceForVerticalSpan(verticalSpanM, fovDeg = 35) {
  const halfFovRad = ((fovDeg * 0.5) * Math.PI) / 180;
  return verticalSpanM / (2 * Math.tan(halfFovRad));
}

/** Build a north-up, straight-down (`0h,0t`) Google Earth Web URL for (lat, lon, verticalSpanM). */
export function buildGoogleEarthUrl(lat, lon, verticalSpanM = 200, fovDeg = 35) {
  const dist = Math.max(10, googleEarthDistanceForVerticalSpan(verticalSpanM, fovDeg));
  return `https://earth.google.com/web/@${lat.toFixed(6)},${lon.toFixed(6)},0a,${dist.toFixed(1)}d,${fovDeg}y,0h,0t,0r`;
}
