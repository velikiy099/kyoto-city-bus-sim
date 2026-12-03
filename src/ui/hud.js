/** HUD: DOM オーバーレイ */
let els = {};

export function initHud() {
  const hud = document.createElement("div");
  hud.id = "hud";
  hud.innerHTML = `
    <div id="next-stop" class="hud-panel">
      <div class="label">つぎは NEXT STOP</div>
      <div class="name">--</div>
      <div class="schedule">発車予定 --:--:--</div>
      <div class="sub"></div>
    </div>
    <div id="ops" class="hud-panel">
      <div class="clock">--:--:--</div>
      <div class="delay">--</div>
      <div class="pax">乗客 0人</div>
      <div class="fare">運賃箱 ¥0</div>
    </div>
    <div id="score-panel" class="hud-panel">
      <div class="demo-badge" style="display:none">DEMO 自動運転</div>
      <div class="score">0</div>
      <div style="font-size:11px;color:#aab">SCORE</div>
      <div class="cam" style="font-size:12px;color:#9db4d8;margin-top:4px">C: カメラ切替</div>
      <button id="topdown-toggle-btn" type="button" class="hud-btn">V: 真上ビュー</button>
    </div>
    <div id="speedo" class="hud-panel">
      <div><span class="gear-r" style="display:none">R</span><span class="kmh">0</span> <span class="unit">km/h</span></div>
      <div class="limit">40</div>
    </div>
    <div id="prompt" class="hud-panel"></div>
    <div id="door-status" class="hud-panel"></div>
    <div id="toasts"></div>
  `;
  document.body.appendChild(hud);
  els = {
    nextName: hud.querySelector("#next-stop .name"),
    nextSchedule: hud.querySelector("#next-stop .schedule"),
    nextSub: hud.querySelector("#next-stop .sub"),
    clock: hud.querySelector("#ops .clock"),
    delay: hud.querySelector("#ops .delay"),
    pax: hud.querySelector("#ops .pax"),
    fare: hud.querySelector("#ops .fare"),
    demoBadge: hud.querySelector("#score-panel .demo-badge"),
    score: hud.querySelector("#score-panel .score"),
    gearR: hud.querySelector("#speedo .gear-r"),
    kmh: hud.querySelector("#speedo .kmh"),
    limit: hud.querySelector("#speedo .limit"),
    prompt: hud.querySelector("#prompt"),
    doorStatus: hud.querySelector("#door-status"),
    toasts: hud.querySelector("#toasts"),
  };
}

export function fmtClock(sec) {
  const h = Math.floor(sec / 3600) % 24;
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function updateHud(st) {
  if (!els.kmh) return;
  els.kmh.textContent = Math.round(Math.abs(st.speedKmh));
  els.kmh.classList.toggle("over", st.speedKmh > st.limitKmh + 5);
  if (els.gearR) {
    els.gearR.style.display = st.speedKmh < -0.1 ? "inline-block" : "none";
  }
  if (els.demoBadge) {
    els.demoBadge.style.display = st.demoMode ? "inline-block" : "none";
  }
  els.limit.textContent = st.limitKmh;
  els.clock.textContent = fmtClock(st.clock);
  els.score.textContent = st.score;
  els.pax.textContent = `乗客 ${st.passengers}人`;
  els.fare.textContent = `運賃箱 ¥${st.fareTotal.toLocaleString()}`;
  els.nextName.textContent = st.nextStopName ?? "--";
  els.nextSchedule.textContent = st.nextStopSchedule
    ? `発車予定 ${st.nextStopSchedule}`
    : "";
  els.nextSub.textContent = st.nextStopSub ?? "";
  if (st.delayText == null) {
    els.delay.textContent = "";
  } else {
    els.delay.textContent = st.delayText;
    els.delay.className = `delay delay-${st.delayKind}`;
  }
}

export function setPrompt(text, warn = false) {
  if (!els.prompt) return;
  if (!text) {
    els.prompt.style.display = "none";
    return;
  }
  els.prompt.textContent = text;
  els.prompt.className = `hud-panel${warn ? " warn" : ""}`;
  els.prompt.style.display = "block";
}

export function setDoorStatus(text) {
  if (!els.doorStatus) return;
  els.doorStatus.style.display = text ? "block" : "none";
  if (text) els.doorStatus.innerHTML = text;
}

export function showToast(text, kind = "") {
  if (!els.toasts) return null;
  const div = document.createElement("div");
  div.className = `toast ${kind}`;
  div.textContent = text;
  els.toasts.appendChild(div);
  setTimeout(() => div.remove(), 2700);
  return div;
}

export function clearHudMessages() {
  setPrompt(null, false);
  setDoorStatus(null);
  if (els.toasts) els.toasts.innerHTML = "";
}
