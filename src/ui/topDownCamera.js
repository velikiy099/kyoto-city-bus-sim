import * as THREE from "three";
import { input } from "../input.js";
import {
  DEFAULT_PROJ_ORIGIN,
  buildGoogleEarthUrl,
  latLonToXZ,
  xzToLatLon,
} from "../util/geoProjection.js";

const DEFAULT_SPAN_M = 200;
const MIN_SPAN_M = 15;
const MAX_SPAN_M = 5000;
const CAM_HEIGHT_ABOVE_GROUND = 350;
const CAM_NEAR = 1;
const CAM_FAR = 700;

/**
 * Kyoto Route 18 quick-jump inspection checkpoints (aligned with Google Earth aerial survey).
 */
export const KYOTO_18_CHECKPOINTS = [
  { id: "senbon-oike", name: "千本御池", s: 492.8, x: 24.86, z: -4192.56, lat: 35.012352, lon: 135.742562, spanM: 200 },
  { id: "nijo-station", name: "二条駅前", s: 618.0, x: 35.53, z: -4069.85, lat: 35.011250, lon: 135.742679, spanM: 200 },
  { id: "senbon-sanjo", name: "千本三条", s: 914.1, x: 43.50, z: -3774.21, lat: 35.008594, lon: 135.742766, spanM: 200 },
  { id: "shijo-omiya", name: "四条大宮", s: 1706.3, x: 605.31, z: -3220.54, lat: 35.003621, lon: 135.748925, spanM: 200 },
  { id: "gojo-omiya", name: "五条大宮", s: 2506.2, x: 631.54, z: -2422.78, lat: 34.996454, lon: 135.749213, spanM: 200 },
  { id: "omiya-overpass-north", name: "大宮跨線橋北端", s: 3480.4, x: 639.82, z: -1448.88, lat: 34.987706, lon: 135.749304, spanM: 200 },
  { id: "omiya-overpass-south", name: "大宮跨線橋南端", s: 4020.6, x: 646.41, z: -908.92, lat: 34.982855, lon: 135.749376, spanM: 200 },
  { id: "kujo-omiya", name: "九条大宮", s: 4426.3, x: 636.05, z: -507.40, lat: 34.979248, lon: 135.749262, spanM: 200 },
  { id: "senbon-jujo", name: "千本十条", s: 5834.0, x: 20.54, z: 149.58, lat: 34.973347, lon: 135.742514, spanM: 200 },
  { id: "jonangu-michi", name: "城南宮道", s: 8620.0, x: 77.75, z: 2688.40, lat: 34.950540, lon: 135.743142, spanM: 200 },
];

function clampSpan(value) {
  return Math.max(MIN_SPAN_M, Math.min(MAX_SPAN_M, Number(value) || DEFAULT_SPAN_M));
}

function buildRouteCheckpoints(route, path, projOrigin) {
  if (route?.id === "kyoto-18") {
    return KYOTO_18_CHECKPOINTS.map((cp) => ({ ...cp }));
  }
  const stops = route?.stops ?? [];
  if (!stops.length || !path) return [];
  const step = Math.max(1, Math.floor(stops.length / 10));
  const list = [];
  for (let i = 0; i < stops.length && list.length < 10; i += step) {
    const stop = stops[i];
    const [x, z] = path.getPoint(stop.s);
    const [lat, lon] = xzToLatLon(x, z, projOrigin);
    list.push({
      id: `stop-${i}`,
      name: stop.name,
      s: +stop.s.toFixed(1),
      x: +x.toFixed(2),
      z: +z.toFixed(2),
      lat: +lat.toFixed(6),
      lon: +lon.toFixed(6),
      spanM: DEFAULT_SPAN_M,
    });
  }
  return list;
}

function nextAnimationFrame() {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

/**
 * North-Up Orthographic Top-Down camera controller + interactive overlay + programmatic API.
 *
 * Frustum convention:
 *   `span` controls the **vertical (North-South) ground span in meters** across
 *   the full viewport height. Horizontal (East-West) ground span is `span * aspect`,
 *   where `aspect = viewportWidth / viewportHeight`.
 */
export function createTopDownController({
  scene,
  renderer,
  path,
  route,
  region,
  bus,
  busModel,
  terrainHeightAtWorld,
  worldReady,
  onActiveChange,
  onDismissOverlays,
}) {
  const projOrigin = region?.projOrigin ?? DEFAULT_PROJ_ORIGIN;
  const checkpoints = buildRouteCheckpoints(route, path, projOrigin);

  let active = false;
  let worldLoaded = false;
  let centerX = bus.x;
  let centerZ = bus.z;
  let cachedS = 0;
  let span = DEFAULT_SPAN_M;

  // Display options
  let clean = false;
  let showBuildings = true;
  let showBus = true;
  let showHud = true;

  // Saved scene state restored upon exiting top-down mode
  let hasSavedFog = false;
  let savedFog = null;
  let hasSavedBusVis = false;
  let savedBusVis = true;
  const savedFrustumCulled = new Map();
  const savedBuildingVis = new Map();

  // Orthographic camera configured for North-Up (-Z = up, +X = right, looking straight down -Y)
  const orthoCamera = new THREE.OrthographicCamera(-100, 100, 100, -100, CAM_NEAR, CAM_FAR);
  orthoCamera.up.set(0, 0, -1);

  function viewportSize() {
    const w = renderer.domElement.clientWidth || window.innerWidth || 1280;
    const h = renderer.domElement.clientHeight || window.innerHeight || 720;
    return { width: Math.max(1, w), height: Math.max(1, h) };
  }

  function clampS(s) {
    return Math.max(0, Math.min(path.length - 0.01, Number(s) || 0));
  }

  function updateCachedS(hintS = null) {
    if (!path) return;
    let proj =
      hintS != null
        ? path.closestS([centerX, centerZ], hintS, 400)
        : path.closestS([centerX, centerZ], cachedS, 400);
    if (proj.dist > 80) {
      const full = path.closestS([centerX, centerZ]);
      if (full.dist < proj.dist) proj = full;
    }
    cachedS = proj.s;
  }

  function setTargetXZ(x, z, hintS = null) {
    centerX = Number(x) || 0;
    centerZ = Number(z) || 0;
    updateCachedS(hintS);
    updateOrthoCamera();
    updateOverlay();
  }

  function setTargetLatLon(lat, lon) {
    const [x, z] = latLonToXZ(lat, lon, projOrigin);
    setTargetXZ(x, z);
  }

  function setTargetS(s) {
    const clamped = clampS(s);
    const [x, z] = path.getPoint(clamped);
    centerX = x;
    centerZ = z;
    cachedS = clamped;
    updateOrthoCamera();
    updateOverlay();
  }

  function updateOrthoCamera() {
    const { width, height } = viewportSize();
    const aspect = width / height;
    const halfH = span * 0.5;
    const halfW = halfH * aspect;

    orthoCamera.left = -halfW;
    orthoCamera.right = halfW;
    orthoCamera.top = halfH;
    orthoCamera.bottom = -halfH;
    orthoCamera.near = CAM_NEAR;
    orthoCamera.far = CAM_FAR;
    orthoCamera.updateProjectionMatrix();

    const sampledGround = terrainHeightAtWorld ? terrainHeightAtWorld(centerX, centerZ) : 0;
    const groundY = Number.isFinite(sampledGround) ? sampledGround : 0;
    orthoCamera.position.set(centerX, groundY + CAM_HEIGHT_ABOVE_GROUND, centerZ);
    orthoCamera.up.set(0, 0, -1);
    orthoCamera.lookAt(centerX, groundY, centerZ);
    orthoCamera.updateMatrixWorld(true);
  }

  // ---------------------------------------------------------------- scene state sync
  function applySceneState() {
    if (!active) return;

    if (!hasSavedFog) {
      savedFog = scene.fog;
      hasSavedFog = true;
    }
    scene.fog = null;

    if (busModel?.root) {
      if (!hasSavedBusVis) {
        savedBusVis = busModel.root.visible;
        hasSavedBusVis = true;
      }
      busModel.root.visible = showBus;
    }

    scene.traverse((obj) => {
      if (obj.isInstancedMesh) {
        if (!savedFrustumCulled.has(obj)) {
          savedFrustumCulled.set(obj, obj.frustumCulled);
        }
        obj.frustumCulled = false;
      }
      if (typeof obj.name === "string" && obj.name.startsWith("plateau-buildings:")) {
        if (!savedBuildingVis.has(obj)) {
          savedBuildingVis.set(obj, obj.visible);
        }
        obj.visible = showBuildings;
      }
    });

    const hudEl = document.getElementById("hud");
    if (hudEl) {
      hudEl.style.display = "none";
    }
    renderer.domElement.classList.add("topdown-cursor");
    updateOverlayVisibility();
  }

  function restoreSceneState() {
    if (hasSavedFog) {
      scene.fog = savedFog;
      hasSavedFog = false;
      savedFog = null;
    }
    if (hasSavedBusVis && busModel?.root) {
      busModel.root.visible = savedBusVis;
      hasSavedBusVis = false;
    }
    for (const [obj, prev] of savedFrustumCulled.entries()) {
      obj.frustumCulled = prev;
    }
    savedFrustumCulled.clear();

    for (const [obj, prev] of savedBuildingVis.entries()) {
      obj.visible = prev;
    }
    savedBuildingVis.clear();

    const hudEl = document.getElementById("hud");
    if (hudEl) {
      hudEl.style.display = "";
    }
    renderer.domElement.classList.remove("topdown-cursor", "topdown-dragging");
    updateOverlayVisibility();
  }

  // ---------------------------------------------------------------- overlay UI
  const panel = document.createElement("div");
  panel.id = "topdown-panel";
  panel.style.display = "none";
  panel.innerHTML = `
    <div class="td-header">
      <span class="td-title">真上ビュー (North-Up)</span>
      <button type="button" class="td-close" title="終了 (V)">× 終了</button>
    </div>
    <div class="td-readout">
      <div><span class="td-lbl">s</span><span class="td-val" data-td="s">--</span></div>
      <div><span class="td-lbl">Lat/Lon</span><span class="td-val" data-td="latlon">--</span></div>
      <div><span class="td-lbl">X, Z</span><span class="td-val" data-td="xz">--</span></div>
      <div><span class="td-lbl">Span</span><span class="td-val" data-td="span">--</span></div>
    </div>
    <div class="td-row td-zoom-row">
      <button type="button" data-td-zoom="in">＋</button>
      <button type="button" data-td-zoom="out">－</button>
      <button type="button" data-td-span="100">100m</button>
      <button type="button" data-td-span="200">200m</button>
      <button type="button" data-td-span="280">280m</button>
      <button type="button" data-td-span="500">500m</button>
    </div>
    <div class="td-row td-toggles">
      <label><input type="checkbox" data-td-opt="buildings" checked> 建物</label>
      <label><input type="checkbox" data-td-opt="bus"> バス</label>
      <button type="button" data-td-action="center-bus">自車へ</button>
      <a class="td-earth-link" data-td="earth" href="#" target="_blank" rel="noopener">Google Earth ↗</a>
    </div>
    <div class="td-checkpoints"></div>
    <div class="td-hint">ドラッグ:移動 / ホイール:ズーム / WASD・矢印:移動 / V:切替</div>
  `;
  document.body.appendChild(panel);

  const compass = document.createElement("div");
  compass.id = "topdown-compass";
  compass.style.display = "none";
  compass.innerHTML = `<div class="td-compass-n">N</div><div class="td-compass-arrow">▲</div>`;
  document.body.appendChild(compass);

  const uiEls = {
    s: panel.querySelector('[data-td="s"]'),
    latlon: panel.querySelector('[data-td="latlon"]'),
    xz: panel.querySelector('[data-td="xz"]'),
    span: panel.querySelector('[data-td="span"]'),
    earth: panel.querySelector('[data-td="earth"]'),
    buildingsChk: panel.querySelector('[data-td-opt="buildings"]'),
    busChk: panel.querySelector('[data-td-opt="bus"]'),
    checkpoints: panel.querySelector(".td-checkpoints"),
  };

  for (const cp of checkpoints) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "td-cp-btn";
    btn.textContent = cp.name;
    btn.title = `${cp.name} (s=${cp.s}m)`;
    btn.addEventListener("click", () => {
      span = clampSpan(cp.spanM ?? span);
      setTargetLatLon(cp.lat, cp.lon);
    });
    uiEls.checkpoints.appendChild(btn);
  }

  panel.querySelector(".td-close").addEventListener("click", () => setActive(false));
  panel.querySelector('[data-td-zoom="in"]').addEventListener("click", () => {
    span = clampSpan(span / 1.35);
    updateOrthoCamera();
    updateOverlay();
  });
  panel.querySelector('[data-td-zoom="out"]').addEventListener("click", () => {
    span = clampSpan(span * 1.35);
    updateOrthoCamera();
    updateOverlay();
  });
  panel.querySelectorAll("[data-td-span]").forEach((btn) => {
    btn.addEventListener("click", () => {
      span = clampSpan(Number(btn.getAttribute("data-td-span")));
      updateOrthoCamera();
      updateOverlay();
    });
  });
  uiEls.buildingsChk.addEventListener("change", () => {
    showBuildings = uiEls.buildingsChk.checked;
    applySceneState();
  });
  uiEls.busChk.addEventListener("change", () => {
    showBus = uiEls.busChk.checked;
    applySceneState();
  });
  panel.querySelector('[data-td-action="center-bus"]').addEventListener("click", () => {
    setTargetXZ(bus.x, bus.z);
  });

  function updateOverlayVisibility() {
    const visible = active && showHud;
    panel.style.display = visible ? "block" : "none";
    compass.style.display = visible ? "flex" : "none";
  }

  function updateOverlay() {
    if (!active) return;
    const [lat, lon] = xzToLatLon(centerX, centerZ, projOrigin);
    const { width, height } = viewportSize();
    const horizM = span * (width / height);
    uiEls.s.textContent = `${cachedS.toFixed(1)} m`;
    uiEls.latlon.textContent = `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
    uiEls.xz.textContent = `${centerX.toFixed(1)}, ${centerZ.toFixed(1)}`;
    uiEls.span.textContent = `${span.toFixed(0)}m (N-S) × ${horizM.toFixed(0)}m (E-W)`;
    uiEls.earth.href = buildGoogleEarthUrl(lat, lon, span);
    uiEls.buildingsChk.checked = showBuildings;
    uiEls.busChk.checked = showBus;
  }

  // ---------------------------------------------------------------- mouse pan / wheel zoom
  let dragging = false;
  let lastClientX = 0;
  let lastClientY = 0;

  const canvas = renderer.domElement;
  canvas.addEventListener("pointerdown", (e) => {
    if (!active || e.button !== 0) return;
    dragging = true;
    lastClientX = e.clientX;
    lastClientY = e.clientY;
    canvas.classList.add("topdown-dragging");
    canvas.setPointerCapture?.(e.pointerId);
  });

  canvas.addEventListener("pointermove", (e) => {
    if (!active || !dragging) return;
    const dx = e.clientX - lastClientX;
    const dy = e.clientY - lastClientY;
    lastClientX = e.clientX;
    lastClientY = e.clientY;
    const { height } = viewportSize();
    const metersPerPx = span / height;
    // +X = East (right), +Z = South (down), so dragging right/down shifts camera center West/North
    centerX -= dx * metersPerPx;
    centerZ -= dy * metersPerPx;
    updateCachedS();
    updateOrthoCamera();
    updateOverlay();
  });

  function endDrag(e) {
    if (!dragging) return;
    dragging = false;
    canvas.classList.remove("topdown-dragging");
    if (e?.pointerId != null) {
      try {
        canvas.releasePointerCapture?.(e.pointerId);
      } catch {
        // ignore if pointer was not captured
      }
    }
  }
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);
  window.addEventListener("blur", endDrag);

  canvas.addEventListener(
    "wheel",
    (e) => {
      if (!active) return;
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const width = Math.max(1, rect.width);
      const height = Math.max(1, rect.height);
      const aspect = width / height;
      const nx = (e.clientX - rect.left) / width - 0.5;
      const ny = (e.clientY - rect.top) / height - 0.5;

      const wx = centerX + nx * span * aspect;
      const wz = centerZ + ny * span;

      const step = Math.sign(e.deltaY) * Math.min(2, Math.abs(e.deltaY) / 100 || 1);
      const nextSpan = clampSpan(span * Math.pow(1.16, step));
      if (nextSpan === span) return;
      span = nextSpan;

      centerX = wx - nx * span * aspect;
      centerZ = wz - ny * span;
      updateCachedS();
      updateOrthoCamera();
      updateOverlay();
    },
    { passive: false },
  );

  // ---------------------------------------------------------------- public controls
  function setActive(on, options = {}) {
    const next = Boolean(on);
    if (next === active) {
      if (active) {
        applySceneState();
        updateOrthoCamera();
        updateOverlay();
      }
      return getState();
    }
    active = next;
    if (active) {
      if (options.centerOnBus) {
        centerX = bus.x;
        centerZ = bus.z;
        updateCachedS();
      }
      applySceneState();
      updateOrthoCamera();
      updateOverlay();
    } else {
      dragging = false;
      restoreSceneState();
    }
    onActiveChange?.(active);
    return getState();
  }

  function update(dt) {
    if (!active) return;
    let dx = 0;
    let dz = 0;
    if (input.held("KeyW") || input.held("ArrowUp")) dz -= 1;
    if (input.held("KeyS") || input.held("ArrowDown")) dz += 1;
    if (input.held("KeyA") || input.held("ArrowLeft")) dx -= 1;
    if (input.held("KeyD") || input.held("ArrowRight")) dx += 1;

    let zoomDir = 0;
    if (input.held("Equal") || input.held("NumpadAdd")) zoomDir -= 1;
    if (input.held("Minus") || input.held("NumpadSubtract")) zoomDir += 1;

    let changed = false;
    if (dx !== 0 || dz !== 0) {
      const len = Math.hypot(dx, dz) || 1;
      const boost = input.held("ShiftLeft") || input.held("ShiftRight") ? 2.4 : 1;
      const speed = span * 0.55 * boost;
      centerX += (dx / len) * speed * dt;
      centerZ += (dz / len) * speed * dt;
      changed = true;
    }
    if (zoomDir !== 0) {
      span = clampSpan(span * Math.exp(zoomDir * 0.9 * dt));
      changed = true;
    }
    if (changed) {
      updateCachedS();
      updateOrthoCamera();
      updateOverlay();
    }
  }

  function onResize() {
    if (active) {
      updateOrthoCamera();
      updateOverlay();
    }
  }

  function onWorldReady() {
    worldLoaded = true;
    if (active) {
      applySceneState();
      updateOrthoCamera();
      updateOverlay();
    }
  }

  function getState() {
    const [lat, lon] = xzToLatLon(centerX, centerZ, projOrigin);
    const { width, height } = viewportSize();
    const aspect = width / height;
    const horizontalSpanM = span * aspect;
    return {
      active,
      worldLoaded,
      x: +centerX.toFixed(3),
      z: +centerZ.toFixed(3),
      s: +cachedS.toFixed(2),
      lat: +lat.toFixed(6),
      lon: +lon.toFixed(6),
      span: +span.toFixed(2),
      verticalSpanM: +span.toFixed(2),
      horizontalSpanM: +horizontalSpanM.toFixed(2),
      viewportWidth: width,
      viewportHeight: height,
      aspect: +aspect.toFixed(4),
      clean,
      buildings: showBuildings,
      bus: showBus,
      hud: showHud,
      googleEarthUrl: buildGoogleEarthUrl(lat, lon, span),
    };
  }

  async function setView(opts = {}) {
    if (worldReady) {
      await worldReady;
    }
    onDismissOverlays?.();

    if (typeof opts.clean === "boolean") {
      clean = opts.clean;
      if (typeof opts.hud !== "boolean") {
        showHud = !clean;
      }
    }
    if (typeof opts.hud === "boolean") showHud = opts.hud;
    if (typeof opts.buildings === "boolean") showBuildings = opts.buildings;
    if (typeof opts.bus === "boolean") showBus = opts.bus;
    if (Number.isFinite(opts.span)) span = clampSpan(opts.span);

    if (Number.isFinite(opts.lat) && Number.isFinite(opts.lon)) {
      const [x, z] = latLonToXZ(opts.lat, opts.lon, projOrigin);
      centerX = x;
      centerZ = z;
      updateCachedS();
    } else if (Number.isFinite(opts.x) && Number.isFinite(opts.z)) {
      centerX = opts.x;
      centerZ = opts.z;
      updateCachedS();
    } else if (Number.isFinite(opts.s)) {
      const clamped = clampS(opts.s);
      const [x, z] = path.getPoint(clamped);
      centerX = x;
      centerZ = z;
      cachedS = clamped;
    }

    setActive(true);
    applySceneState();
    updateOrthoCamera();
    updateOverlay();
    renderer.render(scene, orthoCamera);
    await nextAnimationFrame();
    await nextAnimationFrame();
    return getState();
  }

  updateCachedS();

  const api = {
    ready: worldReady ?? Promise.resolve(),
    checkpoints,
    setView,
    getState,
    toggle(on) {
      const next = typeof on === "boolean" ? on : !active;
      if (next && !active) {
        onDismissOverlays?.();
      }
      return setActive(next, { centerOnBus: next });
    },
    latLonToXZ: (lat, lon) => latLonToXZ(lat, lon, projOrigin),
    xzToLatLon: (x, z) => xzToLatLon(x, z, projOrigin),
  };

  return {
    get active() {
      return active;
    },
    get camera() {
      return orthoCamera;
    },
    api,
    setActive,
    toggleInteractive() {
      const next = !active;
      if (next) {
        clean = false;
        showHud = true;
        showBus = true;
      }
      return setActive(next, { centerOnBus: next });
    },
    update,
    onResize,
    onWorldReady,
    getState,
  };
}
