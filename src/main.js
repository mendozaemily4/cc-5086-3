// UI, live driving session, and the test bench.
// Physics and verification come from shared modules so the page, the bench,
// and the CLI verifier always agree.

import * as P from "./physics.js";
import { verifyCase } from "./verify-core.js";
import { initHybrid } from "./hybrid-ui.js";

const $ = (id) => document.getElementById(id);
const CANVAS_FONT = '"Noto Sans SC Subset", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif';
const CANVAS_MONO = 'ui-monospace, "Noto Sans SC Subset", monospace';
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const kwh = (j) => (j / 3.6e6).toFixed(4);
const mj = (j) => (j / 1e6).toFixed(3);
const int = (x) => Math.round(x).toLocaleString("en-US");
const pct = (a, b) => (b > 0 ? ((a / b) * 100).toFixed(1) + "%" : "—");

const LIMITER_TEXT = {
  torque: "电机扭矩上限",
  power: "电池接受上限",
  soc: "电量余量上限",
  pedal: "踏板需求",
};

const CHECK_TEXT = {
  demand_n: "踏板需求力 N",
  torque_cap_n: "电机扭矩上限 N",
  power_cap_n: "电池接受上限力 N",
  soc_cap_n: "电量余量上限力 N",
  regen_force_n: "回收力 N",
  mech_force_n: "机械力 N",
  wheel_energy_j: "轮端耗功 J",
  regen_wheel_j: "回收轮端功 J",
  stored_j: "入包储能 J",
  mech_j: "机械制动功 J",
  soc_after_kwh: "步末 SOC kWh",
  limiter: "限制来源",
  hand_split_closure: "单步分配闭合（回收+机械=轮端）",
  hand_storage_le_wheel: "单步储能 ≤ 轮端",
  steps: "步数",
  soc_end_kwh: "终点 SOC kWh",
  conservation_residual_j: "守恒残差 J",
  stored_plus_mech_j: "储能+机械 J",
  mech_handback_rows: "逐步交还机械（每步和 = 需求）",
  storage_le_wheel: "储能 ≤ 轮端耗功",
  wheel_compensation: "轮端补偿核对",
  full_zero: "满电起点回收恰为 0",
  near_reaches_full: "接近满电恰充满",
  never_over_cap: "SOC 不超上限",
};

function labelFor(raw) {
  const parts = raw.split(".");
  const key = parts[parts.length - 1];
  const prefix = parts.length > 1 ? parts[0] : "";
  const base = CHECK_TEXT[key] || key;
  if (prefix === "hand") return "手算例 · " + base;
  if (prefix === "full") return "满电入坡 · " + base;
  if (prefix === "near") return "接近满电 · " + base;
  if (prefix === "saturation") return "饱和保护 · " + base;
  return base;
}

// ------------------------------------------------------------------ storage
const STORE_KEY = "regen-downhill.records.v1";

function loadRecords() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}
function persistRecords(records) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(records)); } catch { /* ignore */ }
}

async function digestOf(obj) {
  const text = JSON.stringify(obj);
  try {
    const bits = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return "sha256:" + [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = (h * 0x01000193) >>> 0; }
    return "fnv1a:" + h.toString(16).padStart(8, "0");
  }
}

// ------------------------------------------------------------------ drawing
function roadGeom(W, y0Frac, y1Frac) {
  return {
    x0: W * 0.06, x1: W * 0.94,
    y0: W * y0Frac, y1: W * y1Frac, // heights scale with width for aspect
  };
}

function drawBackground(ctx, W, H) {
  const sky = ctx.createLinearGradient(0, 0, 0, H);
  sky.addColorStop(0, "#0a1520");
  sky.addColorStop(0.55, "#0c1a27");
  sky.addColorStop(1, "#081018");
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, H);

  // distant hills
  ctx.fillStyle = "#0d1c29";
  hill(ctx, W, H, 0.47, 60);
  ctx.fillStyle = "#0b1823";
  hill(ctx, W, H, 0.53, 90);

  // stars
  ctx.save();
  ctx.fillStyle = "rgba(150, 190, 220, 0.5)";
  for (let i = 0; i < 46; i++) {
    const x = ((i * 137.5) % 100) / 100 * W;
    const y = ((i * 61.7) % 38) / 100 * H;
    ctx.globalAlpha = 0.2 + ((i * 7) % 10) / 30;
    ctx.fillRect(x, y, 1.4, 1.4);
  }
  ctx.restore();
}

function hill(ctx, W, H, base, height) {
  ctx.beginPath();
  ctx.moveTo(0, H);
  const points = [[0, base], [0.15, base - 0.6], [0.3, base - 0.2], [0.48, base - 1],
    [0.66, base - 0.3], [0.82, base - 0.75], [1, base - 0.35]];
  for (const [fx, fy] of points) {
    ctx.lineTo(fx * W, fy * H + (fy === base ? 0 : -height));
  }
  ctx.lineTo(W, H);
  ctx.closePath();
  ctx.fill();
}

function drawRoad(ctx, W, H, opts = {}) {
  const g = { x0: W * 0.06, x1: W * 0.94, y0: H * 0.50, y1: H * 0.74 };
  const angle = Math.atan2(g.y1 - g.y0, g.x1 - g.x0);
  const th = Math.max(10, W * 0.014);
  const nx = Math.sin(angle), ny = -Math.cos(angle);

  // shoulder
  ctx.save();
  ctx.lineCap = "butt";
  ctx.strokeStyle = "rgba(40, 60, 78, 0.32)";
  ctx.lineWidth = th * 2.4;
  ctx.beginPath();
  ctx.moveTo(g.x0, g.y0);
  ctx.lineTo(g.x1, g.y1);
  ctx.stroke();

  // asphalt
  const grad = ctx.createLinearGradient(g.x0, g.y0, g.x1, g.y1);
  grad.addColorStop(0, "#1b2735");
  grad.addColorStop(1, "#16212e");
  ctx.strokeStyle = grad;
  ctx.lineWidth = th;
  ctx.beginPath();
  ctx.moveTo(g.x0, g.y0);
  ctx.lineTo(g.x1, g.y1);
  ctx.stroke();

  // dashed centre line
  ctx.strokeStyle = "rgba(200, 220, 235, 0.28)";
  ctx.lineWidth = th * 0.12;
  ctx.setLineDash([18, 22]);
  ctx.beginPath();
  ctx.moveTo(g.x0, g.y0);
  ctx.lineTo(g.x1, g.y1);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.restore();

  return { ...g, angle, th };
}

function roadPoint(g, frac) {
  return { x: g.x0 + frac * (g.x1 - g.x0), y: g.y0 + frac * (g.y1 - g.y0) };
}

function drawMarkers(ctx, g, W, H) {
  ctx.save();
  ctx.font = `500 ${Math.max(10, W * 0.012)}px ${CANVAS_MONO}`;
  ctx.fillStyle = "rgba(138, 160, 181, 0.65)";
  ctx.textAlign = "center";
  const nx = Math.sin(g.angle), ny = -Math.cos(g.angle); // road normal (up-left)
  for (let d = 0; d <= 1200; d += 200) {
    const p = roadPoint(g, d / 1200);
    const tickX = p.x - nx * 18, tickY = p.y - ny * 18; // opposite the normal → below road
    ctx.fillStyle = "rgba(90, 112, 132, 0.55)";
    ctx.fillRect(tickX - 1, tickY - 1, 2, 2);
    ctx.fillStyle = "rgba(138, 160, 181, 0.62)";
    ctx.fillText(String(d), tickX, tickY + 16);
  }
  ctx.restore();
}

function drawCar(ctx, x, y, angle, spin, opts = {}) {
  const s = opts.scale || 1;
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.scale(s, s);

  // shadow
  ctx.fillStyle = "rgba(0,0,0,0.5)";
  ctx.beginPath();
  ctx.ellipse(0, 7, 30, 5, 0, 0, Math.PI * 2);
  ctx.fill();

  // body
  const body = ctx.createLinearGradient(0, -12, 0, 8);
  body.addColorStop(0, opts.color || "#d7e3ee");
  body.addColorStop(1, "#8ea4b7");
  ctx.fillStyle = body;
  roundRect(ctx, -26, -10, 52, 18, 6);
  ctx.fill();

  // cabin
  ctx.fillStyle = "#243342";
  roundRect(ctx, -13, -19, 26, 12, 5);
  ctx.fill();
  // windscreen glint
  ctx.fillStyle = "rgba(120, 200, 255, 0.22)";
  roundRect(ctx, -10, -17, 20, 5, 2);
  ctx.fill();

  // battery stripe
  ctx.fillStyle = opts.regen > 0 ? "#36d399" : "#5b6f83";
  ctx.fillRect(-26, 1, 52, 2);

  // wheels
  for (const wx of [-16, 16]) {
    ctx.save();
    ctx.translate(wx, 8);
    ctx.rotate(spin);
    ctx.fillStyle = "#0c1219";
    ctx.beginPath(); ctx.arc(0, 0, 7, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = "#4b5d6f";
    ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.arc(0, 0, 4, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(-3.8, 0); ctx.lineTo(3.8, 0); ctx.stroke();
    ctx.restore();
  }

  // regen / mech glow at wheels
  if (opts.regen > 0) {
    ctx.strokeStyle = "rgba(54, 211, 153, 0.85)";
    ctx.lineWidth = 2;
    for (const wx of [-16, 16]) {
      ctx.beginPath(); ctx.arc(wx, 8, 9 + Math.sin(opts.pulse || 0) * 1.5, 0, Math.PI * 2); ctx.stroke();
    }
  }
  if (opts.mech > 0) {
    ctx.fillStyle = "rgba(240, 100, 73, 0.28)";
    for (const wx of [-16, 16]) {
      ctx.beginPath(); ctx.arc(wx, 8, 8, 0, Math.PI * 2); ctx.fill();
    }
  }
  ctx.restore();
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawBattery(ctx, W, H, socFrac, label) {
  const w = Math.max(70, W * 0.11), h = 30;
  const x = W - w - 22, y = 20;
  ctx.save();
  ctx.fillStyle = "rgba(8, 16, 24, 0.86)";
  roundRect(ctx, x, y, w, h, 7); ctx.fill();
  ctx.strokeStyle = "#2a3b4c"; ctx.lineWidth = 1; ctx.stroke();

  const pad = 5, innerW = w - pad * 2 - 5;
  ctx.fillStyle = "#0a1119";
  roundRect(ctx, x + pad, y + 8, innerW, h - 16, 3); ctx.fill();
  const fillW = innerW * clamp(socFrac, 0, 1);
  const col = ctx.createLinearGradient(x + pad, 0, x + pad + innerW, 0);
  if (socFrac >= 0.995) { col.addColorStop(0, "#ffd166"); col.addColorStop(1, "#ffe6a6"); }
  else { col.addColorStop(0, "#2b7fff"); col.addColorStop(1, "#78c6ff"); }
  ctx.fillStyle = col;
  roundRect(ctx, x + pad, y + 8, fillW, h - 16, 3); ctx.fill();
  // terminal
  ctx.fillStyle = "#39495a";
  ctx.fillRect(x + w, y + h / 2 - 5, 4, 10);

  ctx.fillStyle = "#cfe0ee";
  ctx.font = `600 ${Math.max(10, W * 0.012)}px ${CANVAS_FONT}`;
  ctx.textAlign = "right";
  ctx.fillText(label, x + w + 4, y + h + 14);
  ctx.restore();
}

function drawEnergyStream(ctx, fromX, fromY, W, t, strength) {
  if (strength <= 0) return;
  const w = Math.max(70, W * 0.11);
  const tx = W - w * 0.6 - 22, ty = 36;
  const cx = (fromX + tx) / 2, cy = Math.min(fromY, ty) - 46;
  ctx.save();
  for (let i = 0; i < 7; i++) {
    const phase = (t * 0.6 + i / 7) % 1;
    const u = 1 - phase;
    const px = u * u * fromX + 2 * u * phase * cx + phase * phase * tx;
    const py = u * u * fromY + 2 * u * phase * cy + phase * phase * ty;
    ctx.globalAlpha = Math.min(1, strength) * (0.35 + 0.65 * phase);
    ctx.fillStyle = "#36d399";
    ctx.beginPath(); ctx.arc(px, py, 2.2, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
}

// ------------------------------------------------------------------- hero
const heroCanvas = $("hero-canvas");
let heroCtx = heroCanvas.getContext("2d");

function drawHero(t) {
  const W = heroCanvas.width, H = heroCanvas.height;
  drawBackground(heroCtx, W, H);
  const g = drawRoad(heroCtx, W, H);
  drawMarkers(heroCtx, g, W, H);

  const prog = 0.72;
  const p = roadPoint(g, prog);
  heroCtx.save();
  heroCtx.font = `600 ${W * 0.014}px ${CANVAS_FONT}`;
  heroCtx.fillStyle = "rgba(232,240,247,0.9)";
  heroCtx.fillText("满电下坡段", g.x0, H * 0.17);
  heroCtx.font = `500 ${W * 0.0115}px ${CANVAS_MONO}`;
  heroCtx.fillStyle = "rgba(138,160,181,0.85)";
  heroCtx.fillText("1.2 km · 8% · 落差 96 m", g.x0, H * 0.17 + 22);
  heroCtx.restore();

  // two start flags at the crest
  const crest = roadPoint(g, 0.015);
  flag(heroCtx, crest.x - 6, crest.y - 30, "#f06449", "满电");
  flag(heroCtx, crest.x + 44, crest.y - 26, "#36d399", "接近满电");

  const carX = p.x, carY = p.y;
  drawCar(heroCtx, carX, carY, g.angle, t * 6, {
    scale: W / 620, color: "#d7e3ee", regen: 420, mech: 680, pulse: t * 3,
  });

  // callouts
  const boxX = W * 0.56, boxY = H * 0.18;
  callout(heroCtx, boxX, boxY, "回收力 = min(踏板, 扭矩, 电池功率, 电量余量)");
  callout(heroCtx, boxX, boxY + 44, "剩下多少 → 机械制动同步补上");
  callout(heroCtx, boxX, boxY + 88, "入包储能 ≤ 轮端耗功");

  // slow moving car
  requestAnimationFrame(drawHeroLoop);
}

let heroLast = 0;
function drawHeroLoop(ts) {
  if (state.view !== "start") return;
  if (!heroLast) heroLast = ts;
  const dt = Math.min(0.1, (ts - heroLast) / 1000);
  heroLast = ts;
  state.heroT += dt;
  drawHero(state.heroT);
}

function flag(ctx, x, y, color, text) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(x, y + 26); ctx.lineTo(x, y); ctx.stroke();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(x, y); ctx.lineTo(x + 30, y + 5); ctx.lineTo(x, y + 12); ctx.closePath(); ctx.fill();
  ctx.fillStyle = "#dce8f3";
  ctx.font = `600 10px ${CANVAS_FONT}`;
  ctx.fillText(text, x + 2, y + 26);
  ctx.restore();
}

function callout(ctx, x, y, text) {
  ctx.save();
  ctx.font = `500 12px ${CANVAS_MONO}`;
  const w = ctx.measureText(text).width + 20;
  ctx.fillStyle = "rgba(12, 20, 29, 0.9)";
  ctx.strokeStyle = "#22303f";
  ctx.lineWidth = 1;
  roundRect(ctx, x, y, w, 28, 8);
  ctx.fill(); ctx.stroke();
  ctx.fillStyle = "#b9cad9";
  ctx.fillText(text, x + 10, y + 18);
  ctx.restore();
}

// ------------------------------------------------------------------- LIVE SESSION
class Session {
  constructor(socStart) {
    this.socStart = socStart;
    this.level = 3;
    this.pedal = P.DEFAULTS.pedal;
    this.mul = 1;
    this.reset();
  }

  reset() {
    this.run = P.makeRun({ socStartKWh: this.socStart, regenLevel: this.level, pedal: this.pedal });
    this.st = P.initialState(this.run);
    this.finished = false;
    this.running = false;
    this.acc = 0;
    this.spin = 0;
    this.regenSteps = 0;
    this.sawRegen = false;
    this.cutoff = null;       // regen fell to zero after filling
    this.limiters = { torque: 0, power: 0, soc: 0, pedal: 0 };
    this.lastSplit = P.splitBrake(this.run, this.st.v, this.pedal,
      (this.run.params.socMaxKWh - this.st.socKWh) * 3.6e6);
    this.ke0 = 0.5 * this.run.params.mass * this.st.v * this.st.v;
  }

  setLevel(level) {
    this.level = clamp(level, 0, 3);
    this.run = P.makeRun(Object.assign({}, this.run.params, { regenLevel: this.level }));
  }

  setPedal(frac) {
    this.pedal = clamp(frac, 0, 1);
  }

  stepOnce() {
    if (this.finished) return;
    const p = this.run.params;
    if (this.st.distance >= p.length - 1e-9) { this.finish(); return; }
    if (this.st.v < 0.15) { this.finish("stopped"); return; }

    this.st = P.step(this.run, this.st, { pedal: this.pedal });
    this.spin += 2.0;
    const split = this.st.last.split;
    this.lastSplit = split;
    if (split.regenForce > 1e-9) {
      this.regenSteps++;
      this.sawRegen = true;
      if (split.limiter in this.limiters) this.limiters[split.limiter]++;
    } else if (this.sawRegen && this.cutoff === null && split.demand > 0) {
      this.cutoff = { step: this.st.steps, distance: this.st.distance, soc: this.st.socKWh };
    } else if (split.demand > 0 && split.limiter === "soc") {
      this.limiters.soc++;
    }
    if (this.st.distance >= p.length - 1e-9) this.finish();
  }

  finish(reason) {
    if (this.finished) return;
    this.finished = true;
    this.running = false;
    this.stopReason = reason || "end";
    renderSettle(this);
    syncButtons();
  }

  speedWork() {
    const p = this.run.params;
    const s = this.st;
    const ke1 = 0.5 * p.mass * s.v * s.v;
    return {
      deltaKE: this.ke0 - ke1,
      gravity: s.gravityWorkJ,
      resist: s.resistEnergyJ,
      residual: s.gravityWorkJ + (this.ke0 - ke1) - s.wheelEnergyJ - s.resistEnergyJ,
    };
  }
}

const state = {
  view: "start",
  session: null,
  heroT: 0,
  caseData: null,
  caseVerify: null,
  records: loadRecords(),
  trackCtx: null,
  trackT: 0,
};

// ------------------------------------------------------------------- game UI
const trackCanvas = $("track-canvas");
state.trackCtx = trackCanvas.getContext("2d");

function beginGame(socStart) {
  state.session = new Session(socStart);
  $("hud-soc").closest(".soc").classList.toggle("full-start", socStart >= 0.2);
  $("stage-mode").textContent = socStart >= 0.2 ? "满电入坡" : "接近满电入坡";
  $("settle").hidden = true;
  syncControls();
  renderHud();
  syncButtons();
  show("game");
}

function syncControls() {
  const s = state.session;
  if (!s) return;
  $("pedal").value = String(Math.round(s.pedal * 100));
  $("pedal-val").textContent = Math.round(s.pedal * 100) + "%";
  $("lvl-name").textContent = P.LEVEL_NAMES[s.level];
  for (const b of $("regen-levels").querySelectorAll("button")) {
    b.classList.toggle("on", Number(b.dataset.level) === s.level);
  }
  $("speed-mul").value = String(s.mul);
}

function syncButtons() {
  const s = state.session;
  if (!s) return;
  const btn = $("btn-run");
  btn.textContent = s.running ? "暂停" : (s.finished ? "已结束" : "开始");
  $("btn-run").disabled = s.finished;
  $("btn-step").disabled = s.finished;
  $("btn-finish").disabled = s.finished || s.st.distance >= 1200;
  $("stage-status").textContent = s.finished
    ? (s.stopReason === "stopped" ? "车辆停住" : "已到坡底")
    : (s.running ? "行驶中" : (s.st.distance > 0 ? "已暂停" : "准备"));
}

function renderHud() {
  const s = state.session;
  if (!s) return;
  const p = s.run.params;
  const st = s.st;
  const split = st.last ? st.last.split : s.lastSplit;

  $("hud-speed").textContent = st.v.toFixed(1);
  $("hud-dist").textContent = Math.floor(st.distance);
  $("hud-soc").textContent = st.socKWh.toFixed(3);
  const frac = st.socKWh / p.socMaxKWh;
  $("hud-soc-pct").textContent = Math.round(frac * 100) + "%";
  $("soc-fill").style.width = (frac * 100).toFixed(1) + "%";
  $("soc-fill").classList.toggle("full", frac >= 0.995);
  const headroomWh = Math.max(0, (p.socMaxKWh - st.socKWh) * 1000);
  $("hud-headroom").textContent = headroomWh.toFixed(1) + " Wh";
  $("hud-steps-full").textContent = frac >= 0.995
    ? "已满 · 回收力归零，全交机械"
    : "还能回收 " + headroomWh.toFixed(1) + " Wh";

  const demand = split.demand;
  $("split-demand-n").textContent = Math.round(demand);
  $("split-regen-n").textContent = Math.round(split.regenForce);
  $("split-mech-n").textContent = Math.round(split.mechForce);
  const regShare = demand > 0 ? split.regenForce / demand : 0;
  const mechShare = demand > 0 ? split.mechForce / demand : 0;
  $("split-regen").style.width = (regShare * 100).toFixed(1) + "%";
  $("split-mech").style.width = (mechShare * 100).toFixed(1) + "%";

  const lim = $("limiter");
  lim.className = "badge" + (split.limiter ? " " + split.limiter : "");
  lim.textContent = demand === 0 ? "无制动需求" : (LIMITER_TEXT[split.limiter] || split.limiter);

  const wheel = st.wheelEnergyJ;
  $("led-wheel").textContent = mj(wheel) + " MJ";
  $("led-regenwheel").textContent = mj(st.regenWheelJ) + " MJ";
  $("led-stored").textContent = kwh(st.storedJ) + " kWh";
  $("led-mech").textContent = mj(st.mechWheelJ) + " MJ";
  $("led-ratio").textContent = wheel > 0 ? pct(st.storedJ, wheel) : "—";
  const residual = st.wheelEnergyJ - st.regenWheelJ - st.mechWheelJ;
  $("led-residual").textContent = st.steps > 0 ? int(residual) + " J" : "—";
  const sealOk = Math.abs(residual) < 1;
  $("led-check").textContent = sealOk
    ? "对账通过：回收 + 机械 = 轮端，储能增量 ≤ 轮端耗功"
    : "对账失败：回收 + 机械 与 轮端 不符";
  $("led-check").classList.toggle("bad", !sealOk);
}

// ------------------------------------------------------------------ settle UI
function renderSettle(s) {
  const st = s.st;
  const p = s.run.params;
  const work = s.speedWork();
  const grid = $("settle-grid");
  grid.textContent = "";

  const cells = [
    ["轮端耗功", mj(st.wheelEnergyJ) + " MJ", "contact patch × 2 m steps"],
    ["回收轮端功", mj(st.regenWheelJ) + " MJ", "电机实际吸收"],
    ["入包储能", kwh(st.storedJ) + " kWh", "回收 × 效率 " + p.regenEfficiency],
    ["机械制动功", mj(st.mechWheelJ) + " MJ", "同一步交还"],
    ["储能 / 轮端", pct(st.storedJ, st.wheelEnergyJ), "储能增量 ≤ 轮端耗功"],
    ["SOC 起→终", s.socStart.toFixed(3) + " → " + st.socKWh.toFixed(3), "kWh"],
    ["重力做功", mj(work.gravity) + " MJ", "落差 96 m × mg sinθ"],
    ["阻力耗散", mj(work.resist) + " MJ", "滚动 + 风阻"],
    ["动能变化", mj(work.deltaKE) + " MJ", "起点 → 终点"],
    ["补偿残差", int(work.residual) + " J", "重力+Δ动能−轮端−阻力"],
  ];
  for (const [label, value, sub] of cells) {
    const cell = document.createElement("div");
    cell.className = "settle-cell";
    const l = document.createElement("label"); l.textContent = label;
    const b = document.createElement("b"); b.textContent = value;
    const small = document.createElement("small"); small.textContent = sub;
    cell.append(l, b, small);
    grid.append(cell);
  }

  $("settle-mode").textContent = s.socStart >= p.socMaxKWh - 1e-9 ? "满电入坡" : "接近满电入坡";

  let note = "";
  if (s.stopReason === "stopped") {
    note = "车辆在坡中停住，结算到停住为止。";
  } else if (s.socStart >= p.socMaxKWh - 1e-9) {
    note = `满电入坡：从 0.200 kWh 出发没有余量，${st.steps} 步里回收力恒为 0；` +
      `轮端耗功 ${mj(st.wheelEnergyJ)} MJ 全部由机械系统承担。` +
      `储能增量 0，显然不超过轮端耗功。`;
  } else {
    const cutoffText = s.cutoff
      ? `第 ${s.cutoff.step} 步到位（里程 ${Math.round(s.cutoff.distance)} m）后电量到顶，下一步起回收力归零，机械补满需求。`
      : "电量未充满，回收全程有效。";
    note = `接近满电入坡：起点 ${s.socStart.toFixed(3)} kWh。先按电池接受功率回收 ${s.regenSteps} 步，` +
      `入包 ${kwh(st.storedJ)} kWh；${cutoffText}` +
      `本程回收轮端 ${mj(st.regenWheelJ)} MJ、机械 ${mj(st.mechWheelJ)} MJ，两项之和 ${mj(st.regenWheelJ + st.mechWheelJ)} MJ ` +
      `= 轮端耗功 ${mj(st.wheelEnergyJ)} MJ；入包储能 ${mj(st.storedJ)} MJ 未超过轮端耗功。`;
  }
  $("settle-note").textContent = note;
  $("settle").hidden = false;
  $("settle").scrollIntoView({ behavior: "smooth", block: "nearest" });

  state.lastSettle = { session: s, note };
  $("btn-save").disabled = false;
  $("btn-save").textContent = "保存这次账本";
}

// ------------------------------------------------------------------ track render
function drawTrack(t) {
  const s = state.session;
  if (!s) return;
  const ctx = state.trackCtx;
  const W = trackCanvas.width, H = trackCanvas.height;
  drawBackground(ctx, W, H);
  const g = drawRoad(ctx, W, H);
  drawMarkers(ctx, g, W, H);

  const frac = clamp(s.st.distance / s.run.params.length, 0, 1);
  const pt = roadPoint(g, frac);
  const split = s.st.last ? s.st.last.split : s.lastSplit;
  const regen = split.regenForce;
  const mech = split.mechForce;

  // battery icon + stream
  const socFrac = s.st.socKWh / s.run.params.socMaxKWh;
  drawBattery(ctx, W, H, socFrac, `SOC ${(socFrac * 100).toFixed(0)}% · ${s.st.socKWh.toFixed(3)} kWh`);
  if (regen > 0) {
    const strength = Math.min(1, regen / Math.max(1, split.demand));
    drawEnergyStream(ctx, pt.x, pt.y - 12, W, t, strength);
  }

  // car
  drawCar(ctx, pt.x, pt.y, g.angle, s.spin, {
    scale: W / 620,
    regen, mech,
    pulse: t * 3,
    color: socFrac >= 0.995 ? "#ffe0a3" : "#d7e3ee",
  });

  // force annotation near the car
  ctx.save();
  ctx.font = `600 12px ${CANVAS_MONO}`;
  ctx.textAlign = "center";
  const label = `${Math.round(regen)} N 回收 · ${Math.round(mech)} N 机械`;
  const tw = ctx.measureText(label).width + 16;
  let bx = pt.x - tw / 2, by = pt.y - 58;
  bx = clamp(bx, 8, W - tw - 8);
  by = clamp(by, 34, H - 30);
  ctx.fillStyle = "rgba(8,16,24,0.9)";
  ctx.strokeStyle = "#22303f";
  roundRect(ctx, bx, by, tw, 24, 7); ctx.fill(); ctx.stroke();
  ctx.fillStyle = "#c9d8e6";
  ctx.fillText(label, bx + tw / 2, by + 16);
  ctx.restore();

  // crest marker
  ctx.save();
  ctx.fillStyle = "rgba(138,160,181,0.8)";
  ctx.font = `500 11px ${CANVAS_FONT}`;
  ctx.fillText("坡顶 · 满电出发", g.x0, Math.max(14, g.y0 - 42));
  ctx.restore();
}

// ------------------------------------------------------------------ bench
const bench = {
  runId: null,
  saveDigest: null,
};

async function loadCase() {
  try {
    const res = await fetch("./engineering/ref-case.json", { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    state.caseData = await res.json();
    state.caseVerify = verifyCase(state.caseData, P);
    $("foot-ok").textContent = `参考例核验：${state.caseVerify.passed}/${state.caseVerify.passed + state.caseVerify.failed} 通过`;
    $("foot-ok").className = state.caseVerify.ok ? "ok" : "warn";
    renderBench();
    renderSaved();
  } catch (err) {
    $("foot-ok").textContent = "参考例未载入";
    $("foot-ok").className = "warn";
    $("hand-inputs").textContent = "无法载入 engineering/ref-case.json：" + err.message;
  }
}

function renderBench() {
  if (!state.caseVerify) return;
  const c = state.caseData;
  const v = state.caseVerify;

  // run cards
  const wrap = $("run-tables");
  wrap.textContent = "";
  for (const spec of c.runs) {
    const run = v.runs[spec.id];
    const s = run.s;
    const ld = v.ledger[spec.id];
    const card = document.createElement("div");
    card.className = "run-card " + spec.id;
    const title = document.createElement("h4");
    title.textContent = spec.label + " · " + spec.description;
    const table = document.createElement("table");
    const rows = [
      ["起点 SOC", spec.inputs.soc_start_kwh.toFixed(3) + " kWh"],
      ["踏板 / 档位", (spec.inputs.pedal * 100).toFixed(0) + "% / " + P.LEVEL_NAMES[spec.inputs.regen_level]],
      ["步数", run.result.steps + " × 2 m"],
      ["轮端耗功", mj(s.wheelEnergyJ) + " MJ"],
      ["回收轮端功", mj(s.regenWheelJ) + " MJ"],
      ["入包储能", ld.stored_j + " J"],
      ["机械制动功", mj(s.mechWheelJ) + " MJ"],
      ["回收 + 机械", mj(s.regenWheelJ + s.mechWheelJ) + " MJ"],
      ["终点 SOC", s.socKWh.toFixed(3) + " kWh"],
    ];
    for (const [k, val] of rows) {
      const tr = document.createElement("tr");
      if (k === "入包储能" || k === "机械制动功") tr.className = "hl";
      const a = document.createElement("td"); a.textContent = k;
      const b = document.createElement("td"); b.textContent = val;
      tr.append(a, b); table.append(tr);
    }
    const actions = document.createElement("div");
    actions.className = "run-card-actions";
    const open = document.createElement("button");
    open.className = "ghost sm";
    open.textContent = spec.id === "full" ? "在赛道重开满电入坡" : "在赛道重开接近满电入坡";
    open.addEventListener("click", () => beginGame(spec.inputs.soc_start_kwh));
    actions.append(open);

    const head = document.createElement("h4");
    head.textContent = spec.label;
    const desc = document.createElement("div");
    desc.className = "desc";
    desc.textContent = spec.description;
    card.append(head, desc, table, actions);
    wrap.append(card);
  }

  // checklist
  const list = $("checklist");
  list.textContent = "";
  for (const k of v.checks) {
    const li = document.createElement("li");
    li.className = k.ok ? "ok" : "bad";
    const mark = document.createElement("span");
    mark.className = "mark " + (k.ok ? "ok" : "bad");
    mark.textContent = k.ok ? "✓" : "✗";
    const body = document.createElement("div");
    const lab = document.createElement("div");
    lab.textContent = labelFor(k.label);
    body.append(lab);
    if (Object.keys(k.detail).length) {
      const code = document.createElement("code");
      code.textContent = k.label + " " + JSON.stringify(k.detail);
      body.append(code);
    }
    li.append(mark, body);
    list.append(li);
  }
  $("bench-count").textContent = `${v.passed}/${v.passed + v.failed}`;
  $("bench-save").disabled = !v.ok;

  // hand case
  const h = c.hand;
  $("hand-inputs").textContent = [
    `车速        ${h.inputs.start_speed_m_s} m/s`,
    `踏板        ${(h.inputs.pedal * 100)}%（需求 ${h.expected.demand_n} N）`,
    `回收档      ${P.LEVEL_NAMES[h.inputs.regen_level]}`,
    `起点 SOC    ${h.inputs.soc_start_kwh} kWh / 容量 ${c.vehicle.pack_capacity_kwh} kWh`,
    `步长        ${c.vehicle.step_m} m（共 ${h.inputs.steps} 步）`,
    `电机扭矩    ${c.vehicle.motor_max_torque_nm} N·m × ${c.vehicle.motor_ratio} / ${c.vehicle.wheel_radius_m} m = ${h.expected.torque_cap_n} N`,
    `电池接受    ${c.vehicle.pack_accept_w} W → ${h.expected.power_cap_n} N`,
    `效率        ${c.vehicle.regen_efficiency}`,
  ].join("\n");

  const table = $("hand-expected");
  table.textContent = "";
  const labels = {
    demand_n: "踏板需求 N", torque_cap_n: "扭矩上限 N", power_cap_n: "功率上限 N",
    soc_cap_n: "SOC 上限 N", regen_force_n: "回收力 N", mech_force_n: "机械力 N",
    wheel_energy_j: "轮端耗功 J", regen_wheel_j: "回收轮端功 J",
    stored_j: "入包储能 J", mech_j: "机械制动功 J",
    soc_after_kwh: "步末 SOC kWh", limiter: "限制来源",
  };
  for (const [k, label] of Object.entries(labels)) {
    const tr = document.createElement("tr");
    const a = document.createElement("td"); a.className = "name"; a.textContent = label;
    const b = document.createElement("td");
    b.textContent = k === "limiter"
      ? (LIMITER_TEXT[h.expected[k]] || h.expected[k])
      : String(h.expected[k]);
    tr.append(a, b); table.append(tr);
  }

  const steps = $("hand-steps");
  steps.textContent = "";
  for (const line of h.derivation) {
    const li = document.createElement("li");
    li.textContent = line;
    steps.append(li);
  }
}

async function saveBench() {
  const c = state.caseData;
  const v = state.caseVerify;
  if (!c || !v) return;
  const payload = canonicalBenchPayload(c, v);
  const digest = await digestOf(payload);
  bench.saveDigest = digest;
  const rec = {
    kind: "bench",
    title: "满电下坡段 · 试车台核验",
    when: new Date().toISOString(),
    payload,
    digest,
    ok: v.ok,
    passed: v.passed,
    failed: v.failed,
  };
  state.records.unshift(rec);
  state.records = state.records.slice(0, 30);
  persistRecords(state.records);
  renderSaved();
  $("bench-save").textContent = "已保存 ✓ " + digest.slice(0, 15);
  setTimeout(() => { $("bench-save").textContent = "保存核验结果与输入"; }, 2600);
}

function canonicalBenchPayload(c, v) {
  return {
    schema: c.schema,
    track: c.track,
    vehicle: c.vehicle,
    hand_inputs: c.hand.inputs,
    run_inputs: c.runs.map((r) => ({ id: r.id, inputs: r.inputs })),
    result: {
      ok: v.ok,
      passed: v.passed,
      failed: v.failed,
      ledger: v.ledger,
    },
  };
}

function renderSaved() {
  const host = $("saved-list");
  const n = state.records.length;
  $("saved-count").textContent = String(n);
  if (n === 0) {
    host.innerHTML = '<p class="muted pad">暂无记录。</p>';
    return;
  }
  host.textContent = "";
  for (const rec of state.records) {
    const item = document.createElement("div");
    item.className = "saved-item";
    const top = document.createElement("div");
    top.className = "top";
    const title = document.createElement("b");
    const kindLabel = { bench: "试车台 · ", game: "赛道 · ", hybrid: "混动制动 · " }[rec.kind] || "";
    title.textContent = kindLabel + (rec.title || "记录");
    const when = document.createElement("span");
    when.className = "when";
    when.textContent = new Date(rec.when).toLocaleString("zh-CN", { hour12: false });
    top.append(title, when);

    const inputs = document.createElement("div");
    inputs.className = "inputs";
    const inp = rec.payload ? rec.payload : rec.inputs;
    if (rec.kind === "hybrid") {
      const tag = document.createElement("span");
      tag.textContent = `SOC ${rec.payload.inputs.socStartKWh} kWh · 车速 ${rec.payload.inputs.startSpeed} m/s · 回落 ${rec.payload.inputs.fallbackW} W · 低附着 μ ${rec.payload.inputs.lowMuRear}`;
      inputs.append(tag);
      const tag2 = document.createElement("span");
      tag2.textContent = `停车线 ${rec.payload.inputs.stopLineM} m · 当前选择 ${rec.payload.inputs.selectedStrategy}`;
      inputs.append(tag2);
    } else if (rec.kind === "bench") {
      for (const r of rec.payload.run_inputs) {
        const tag = document.createElement("span");
        tag.textContent = `${r.id}: SOC ${r.inputs.soc_start_kwh} kWh · 踏板 ${(r.inputs.pedal * 100)}% · ${P.LEVEL_NAMES[r.inputs.regen_level]}`;
        inputs.append(tag);
      }
      const tag = document.createElement("span");
      tag.textContent = `手算例 SOC ${rec.payload.hand_inputs.soc_start_kwh} kWh`;
      inputs.append(tag);
    } else {
      const tag = document.createElement("span");
      tag.textContent = `SOC ${inp.socStart.toFixed(3)} → ${rec.result.socEnd.toFixed(3)} kWh · 踏板 ${(inp.pedal * 100).toFixed(0)}% · ${P.LEVEL_NAMES[inp.regenLevel]}`;
      inputs.append(tag);
      const tag2 = document.createElement("span");
      tag2.textContent = `步长 ${inp.stepDistance} m · ${inp.startSpeed} m/s · ${inp.gradePct}%`;
      inputs.append(tag2);
    }

    const result = document.createElement("div");
    result.className = "inputs";
    if (rec.kind === "hybrid") {
      const f = rec.payload.result.first, s2 = rec.payload.result.second;
      const t = document.createElement("span");
      t.textContent = `优先回收：停车 ${f.stopDistanceM.toFixed(1)} m · 入包 ${kwh(f.storedJ)} kWh · 热峰 ${f.peakBrakeTempC.toFixed(0)}°C · 滑移 ${f.slipSteps} 步`;
      result.append(t);
      const t2 = document.createElement("span");
      t2.textContent = `余量分段：停车 ${s2.stopDistanceM.toFixed(1)} m · 入包 ${kwh(s2.storedJ)} kWh · 热峰 ${s2.peakBrakeTempC.toFixed(0)}°C · 滑移 ${s2.slipSteps} 步`;
      result.append(t2);
    } else if (rec.kind === "bench") {
      const t = document.createElement("span");
      t.textContent = `核验 ${rec.passed}/${rec.passed + rec.failed} 通过 · 满电储能 ${rec.payload.result.ledger.full.stored_j} J · 接近满电储能 ${rec.payload.result.ledger.near.stored_j} J`;
      result.append(t);
    } else {
      const t = document.createElement("span");
      t.textContent = `轮端 ${mj(rec.result.wheelEnergyJ)} MJ · 回收轮端 ${mj(rec.result.regenWheelJ)} MJ · 入包 ${kwh(rec.result.storedJ)} kWh · 机械 ${mj(rec.result.mechWheelJ)} MJ`;
      result.append(t);
    }

    const dig = document.createElement("div");
    dig.className = "digest";
    dig.textContent = "输入+结果摘要 " + rec.digest;

    item.append(top, inputs, result, dig);
    host.append(item);
  }
}

// ------------------------------------------------------------------ save game run
async function saveGame() {
  const s = state.session;
  if (!s || !s.finished) return;
  const p = s.run.params;
  const st = s.st;
  const work = s.speedWork();
  const inputs = {
    socStart: s.socStart,
    socMax: p.socMaxKWh,
    pedal: s.pedal,
    regenLevel: s.level,
    startSpeed: p.startSpeed,
    gradePct: p.gradePct,
    stepDistance: p.stepDistance,
    length: p.length,
    powerLimitW: p.powerLimitW,
    regenEfficiency: p.regenEfficiency,
    maxBrakeForce: p.maxBrakeForce,
  };
  const result = {
    steps: st.steps,
    socEnd: Number(st.socKWh.toFixed(6)),
    wheelEnergyJ: st.wheelEnergyJ,
    regenWheelJ: st.regenWheelJ,
    storedJ: st.storedJ,
    mechWheelJ: st.mechWheelJ,
    regenSteps: s.regenSteps,
    cutoff: s.cutoff,
    gravityWorkJ: work.gravity,
    resistEnergyJ: work.resist,
    deltaKE: work.deltaKE,
    residualJ: work.residual,
  };
  const payload = { inputs, result };
  const digest = await digestOf(payload);
  state.records.unshift({
    kind: "game",
    title: s.socStart >= p.socMaxKWh - 1e-9 ? "满电入坡" : "接近满电入坡",
    when: new Date().toISOString(),
    inputs,
    result,
    digest,
  });
  state.records = state.records.slice(0, 30);
  persistRecords(state.records);
  renderSaved();
  $("btn-save").textContent = "已保存 ✓ " + digest.slice(0, 15);
  $("btn-save").disabled = true;
}

// Persistence bridge used by the hybrid bench module.
async function saveHybridRecord(payload) {
  const digest = await digestOf(payload);
  state.records.unshift({
    kind: "hybrid",
    title: "两策略同输入对比",
    when: new Date().toISOString(),
    payload,
    digest,
  });
  state.records = state.records.slice(0, 30);
  persistRecords(state.records);
  renderSaved();
}

// ------------------------------------------------------------------ routing
function show(view) {
  state.view = view;
  for (const sec of document.querySelectorAll(".view")) {
    sec.hidden = sec.dataset.view !== view;
  }
  for (const tab of document.querySelectorAll(".tab")) {
    tab.setAttribute("aria-current", tab.dataset.view === view ? "page" : "false");
  }
  if (view === "start") { heroLast = 0; requestAnimationFrame(drawHeroLoop); }
  if (view === "game") { renderHud(); syncControls(); syncButtons(); }
  if (view === "bench") { renderBench(); renderSaved(); }
  if (view === "hybrid") { /* hybrid bench renders itself on data load */ }
}

// ------------------------------------------------------------------ wire up
function wire() {
  for (const tab of document.querySelectorAll(".tab")) {
    tab.addEventListener("click", () => show(tab.dataset.view));
  }
  $("start-full").addEventListener("click", () => { beginGame(0.20); state.session.running = true; syncButtons(); });
  $("start-near").addEventListener("click", () => { beginGame(0.15); state.session.running = true; syncButtons(); });

  $("btn-run").addEventListener("click", () => {
    const s = state.session;
    if (!s || s.finished) return;
    s.running = !s.running;
    syncButtons();
  });
  $("btn-step").addEventListener("click", () => {
    const s = state.session;
    if (!s || s.finished) return;
    s.running = false;
    s.stepOnce();
    renderHud();
    syncButtons();
  });
  $("btn-finish").addEventListener("click", () => {
    const s = state.session;
    if (!s || s.finished) return;
    s.running = false;
    let guard = 0;
    while (!s.finished && guard++ < 700) s.stepOnce();
    renderHud();
    syncButtons();
  });
  $("btn-reset").addEventListener("click", () => {
    const s = state.session;
    if (!s) return;
    s.reset();
    $("settle").hidden = true;
    renderHud();
    syncControls();
    syncButtons();
  });
  $("btn-again").addEventListener("click", () => {
    const s = state.session;
    if (!s) return;
    s.reset();
    s.running = true;
    $("settle").hidden = true;
    renderHud();
    syncButtons();
  });
  $("btn-bench").addEventListener("click", () => show("bench"));

  $("speed-mul").addEventListener("change", (e) => {
    if (state.session) state.session.mul = Number(e.target.value);
  });

  $("pedal").addEventListener("input", (e) => {
    const s = state.session;
    if (!s) return;
    s.setPedal(Number(e.target.value) / 100);
    $("pedal-val").textContent = e.target.value + "%";
    renderHud();
  });

  for (const b of $("regen-levels").querySelectorAll("button")) {
    b.addEventListener("click", () => {
      const s = state.session;
      if (!s) return;
      s.setLevel(Number(b.dataset.level));
      syncControls();
      renderHud();
    });
  }

  $("btn-save").addEventListener("click", saveGame);
  $("bench-run").addEventListener("click", async () => {
    if (!state.caseData) await loadCase();
    else {
      state.caseVerify = verifyCase(state.caseData, P);
      renderBench();
    }
  });
  $("bench-save").addEventListener("click", saveBench);

  document.addEventListener("keydown", (e) => {
    if (state.view !== "game") return;
    const s = state.session;
    if (!s) return;
    if (e.code === "Space") {
      e.preventDefault();
      if (!s.finished) { s.running = !s.running; syncButtons(); }
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const delta = e.key === "ArrowUp" ? 0.02 : -0.02;
      s.setPedal(s.pedal + delta);
      syncControls(); renderHud();
    } else if (e.key === "[" || e.key === "]") {
      const d = e.key === "]" ? 1 : -1;
      s.setLevel(s.level + d);
      syncControls(); renderHud();
    }
  });
}

// ------------------------------------------------------------------ frame loop
let lastT = 0;
function loop(ts) {
  if (!lastT) lastT = ts;
  const dt = clamp((ts - lastT) / 1000, 0, 0.1);
  lastT = ts;
  state.trackT += dt;

  if (state.view === "game" && state.session) {
    const s = state.session;
    if (s.running && !s.finished) {
      s.acc += s.st.v * dt * s.mul;
      let guard = 0;
      while (s.acc >= s.run.params.stepDistance && !s.finished && guard++ < 40) {
        s.acc -= s.run.params.stepDistance;
        s.stepOnce();
        if (s.running) { /* still */ }
      }
      renderHud();
      syncButtons();
    }
    drawTrack(state.trackT);
  }
  requestAnimationFrame(loop);
}

// ------------------------------------------------------------------ boot
wire();
beginGame(0.20);
show("start");
if (document.fonts && document.fonts.load) {
  document.fonts.load('600 16px "Noto Sans SC Subset"').catch(() => {}).finally(() => {
    requestAnimationFrame(drawHeroLoop);
  });
} else {
  requestAnimationFrame(drawHeroLoop);
}
requestAnimationFrame(loop);
loadCase();
initHybrid({ saveHybrid: saveHybridRecord });
renderSaved();
