// Browser logic for the hybrid brake-blend bench. Mirrors the CLI
// (src/hybrid-compare.js) and the verifier (src/verify-hybrid.js) so the
// on-screen numbers come from the same shared arithmetic.

import * as H from "./hybrid-brake.js";
import { verifyHybridCase } from "./verify-hybrid.js";
import { SEGMENTS } from "./hybrid-scenario.js";

const $ = (id) => document.getElementById(id);
const fmt = (x, d = 1) => Number(x).toLocaleString("en-US", {
  minimumFractionDigits: d, maximumFractionDigits: d,
});
const kwh = (j) => (j / 3.6e6).toFixed(4);

let hybridCase = null;
let hybridVerify = null;
let hybridOverrides = {};
let selectedStrategy = H.DEFAULT_STRATEGY;
let persist = null;       // injected record persistence helpers

export function initHybrid(persistence) {
  persist = persistence;
  wire();
  loadHybridCase();
}

async function loadHybridCase() {
  try {
    const res = await fetch("./engineering/hybrid-case.json", { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    hybridCase = await res.json();
    runHybridBench();
  } catch (err) {
    $("hb-cards").innerHTML = '<p class="muted pad">无法载入 engineering/hybrid-case.json：' + err.message + "</p>";
  }
}

function readOverrides() {
  const soc = Number($("hb-soc").value);
  const speed = Number($("hb-speed").value);
  const fallback = Number($("hb-fallback").value);
  const mu = Number($("hb-mu").value);
  return {
    socStartKWh: Number.isFinite(soc) ? soc : undefined,
    startSpeed: Number.isFinite(speed) ? speed : undefined,
    fallbackW: Number.isFinite(fallback) ? fallback : undefined,
  };
}

// The low-mu input replaces the rear coefficient used by the low-mu segments
// in the shared controls, instead of the vehicle default.
function controlsWithMu(baseControls, muLow) {
  return (state) => {
    const c = baseControls(state);
    if (c.muRear < 1) return { pedal: c.pedal, muRear: muLow };
    return c;
  };
}

function runHybridBench() {
  if (!hybridCase) return;
  const muLow = Number($("hb-mu").value) || hybridCase.vehicle.mu_rear_low;
  const base = verifyHybridCase(hybridCase, H);
  const run = base.runFactory(hybridOverrides);
  const controls = controlsWithMu(base.controls, muLow);
  const first = H.runHybrid(run, (s, i) =>
    Object.assign({}, controls(s, i), { strategy: H.STRATEGY_REGEN_FIRST }));
  const second = H.runHybrid(run, (s, i) =>
    Object.assign({}, controls(s, i), { strategy: H.STRATEGY_MARGIN_SPLIT }));
  const delta = H.ledgerDelta(first.log, second.log);
  const recommendation = H.recommend(first, second, run.params.stopLineM);

  // verification always runs against the pristine engineering case
  hybridVerify = base;
  renderCards(run, first, second, recommendation);
  renderCorners(first, second);
  renderDelta(delta, first, second);
  renderChecklist(base);
  renderReco(recommendation);
  $("hb-default-badge").textContent =
    "默认 · " + H.STRATEGY_NAMES[H.DEFAULT_STRATEGY];
  $("hybrid-save").disabled = !base.ok;

  hybridVerify._live = { run, first, second, delta, recommendation, muLow };
}

function renderCards(run, first, second, reco) {
  const line = run.params.stopLineM;
  const stopText = (s) => s.stopDistanceM !== null ? fmt(s.stopDistanceM, 1) : `越线（${fmt(s.distance, 0)} m 仍有 ${s.v.toFixed(1)} m/s）`;
  const holds = (s) => s.stopDistanceM !== null && s.stopDistanceM <= line;
  const host = $("hb-cards");
  host.textContent = "";
  const cards = [
    { r: first, tag: "first", name: H.STRATEGY_NAMES[H.STRATEGY_REGEN_FIRST] },
    { r: second, tag: "second", name: H.STRATEGY_NAMES[H.STRATEGY_MARGIN_SPLIT] },
  ];
  for (const { r, tag, name } of cards) {
    const s = r.state;
    const card = document.createElement("div");
    card.className = "run-card " + tag;
    const head = document.createElement("h4");
    head.textContent = name;
    const grid = document.createElement("div");
    grid.className = "hb-card-grid";
    const other = (tag === "first" ? second : first).state;
    const row = (label, value, cls = "") =>
      `<div class="hb-row-label">${label}</div><div class="hb-val ${cls}">${value}</div>`;
    const rows = [
      row("制动停车距离", `${stopText(s)} m`),
      row(`守停车线 ${line} m`, holds(s) ? "守线" : "越线", holds(s) ? "win" : "warn"),
      row("终点 SOC", `${s.socKWh.toFixed(4)} kWh`),
      row("入包储能", `${fmt(s.storedJ)} J`, s.storedJ > other.storedJ ? "win" : ""),
      row("回收轮端功", `${fmt(s.regenWheelJ)} J`),
      row("机械制动功", `${fmt(s.mechWheelJ)} J`),
      row("未施加需求", `${fmt(s.unmetJ)} J`, s.unmetJ > 1 ? "warn" : ""),
      row("附件回落耗电", `${fmt(s.fallbackJ)} J`),
      row("刹车热峰", `${fmt(s.peakBrakeTempC)} °C`, s.peakBrakeTempC < other.peakBrakeTempC ? "win" : ""),
      row("ABS 滑移步", `${String(s.slipSteps)} 步`, s.slipSteps > 0 ? "warn" : ""),
    ];
    grid.innerHTML = rows.join("");
    card.append(head, grid);

    const dots = document.createElement("div");
    dots.className = "hb-windowdots";
    for (const [k, n] of Object.entries(s.windowCounts)) {
      const span = document.createElement("span");
      span.className = k === "open" ? "on" : "";
      span.textContent = `${windowText(k)} ×${n}`;
      dots.append(span);
    }
    card.append(dots);
    host.append(card);
  }
}

function windowText(k) {
  return { open: "窗口开启", "closed-soc": "满电关闭", "closed-speed": "低速关闭", "closed-pedal": "无需求" }[k] || k;
}

function renderCorners(first, second) {
  const host = $("hb-corners");
  host.textContent = "";
  const markers = first.run.params.cornerMarkers;
  markers.forEach((marker, idx) => {
    const a = first.state.cornerSnapshots[idx];
    const b = second.state.cornerSnapshots[idx];
    if (!a || !b) return;
    const div = document.createElement("div");
    div.className = "hb-corner";
    div.innerHTML =
      `<div>入弯标记 <b>${marker} m</b>（真实 turn-in 位置）</div>
       <div class="hb-grid" style="margin-top:6px">
         <span class="hb-row-label">车速 m/s</span><span class="hb-val">${a.v.toFixed(2)}</span><span class="hb-val">${b.v.toFixed(2)}</span>
         <span class="hb-row-label">剩余动能 J</span><span class="hb-val">${fmt(a.keJ)}</span><span class="hb-val">${fmt(b.keJ)}</span>
         <span class="hb-row-label">SOC kWh</span><span class="hb-val">${a.socKWh.toFixed(4)}</span><span class="hb-val">${b.socKWh.toFixed(4)}</span>
         <span class="hb-row-label">累计滑移事件</span><span class="hb-val ${a.slipEventsSoFar ? "warn" : ""}">${a.slipEventsSoFar}</span><span class="hb-val ${b.slipEventsSoFar ? "warn" : ""}">${b.slipEventsSoFar}</span>
       </div>`;
    host.append(div);
  });
}

function renderDelta(delta, first, second) {
  const m = delta.maxRow;
  const host = $("hb-delta");
  host.innerHTML =
    `<div class="hb-delta-big">里程 ${fmt(m.distance, 1)} m</div>
     <p class="muted" style="margin:6px 0 12px">沿同一条驾驶输入，两策略回收能量账在这里相差最大。</p>
     <div class="hb-grid">
       <span class="hb-row-label">回收轮端功差</span><span class="hb-val" style="grid-column:span 2">${fmt(m.regenDeltaJ)} J</span>
       <span class="hb-row-label">入包储能差</span><span class="hb-val" style="grid-column:span 2">${fmt(m.storedDeltaJ)} J</span>
       <span class="hb-row-label">机械制动功差</span><span class="hb-val" style="grid-column:span 2">${fmt(m.mechDeltaJ)} J</span>
     </div>`;
}

function renderChecklist(base) {
  const list = $("hb-checklist");
  list.textContent = "";
  for (const k of base.checks) {
    const li = document.createElement("li");
    li.className = k.ok ? "ok" : "bad";
    const mark = document.createElement("span");
    mark.className = "mark " + (k.ok ? "ok" : "bad");
    mark.textContent = k.ok ? "✓" : "✗";
    const body = document.createElement("div");
    const lab = document.createElement("div");
    lab.textContent = k.label;
    body.append(lab);
    if (Object.keys(k.detail).length) {
      const code = document.createElement("code");
      code.textContent = JSON.stringify(k.detail);
      body.append(code);
    }
    li.append(mark, body);
    list.append(li);
  }
  $("hb-count").textContent = `${base.passed}/${base.passed + base.failed}`;
}

function renderReco(reco) {
  const $btn = (s) => document.querySelector(`#hb-strategy [data-strategy="${s}"]`);
  $btn(H.STRATEGY_REGEN_FIRST).classList.toggle("on", selectedStrategy === H.STRATEGY_REGEN_FIRST);
  $btn(H.STRATEGY_MARGIN_SPLIT).classList.toggle("on", selectedStrategy === H.STRATEGY_MARGIN_SPLIT);
  const lines = [
    `推荐默认：${H.STRATEGY_NAMES[reco.choice]}（${reco.choice}）`,
    ...reco.reasons,
  ];
  $("hb-reco").innerHTML = lines.map((x) => "· " + x).join("<br>");
}

function wire() {
  $("hybrid-run").addEventListener("click", () => {
    hybridOverrides = readOverrides();
    runHybridBench();
  });
  $("hb-apply").addEventListener("click", () => {
    hybridOverrides = readOverrides();
    runHybridBench();
    $("hb-input-note").textContent =
      "已替换输入并重算：SOC " + $("hb-soc").value + " kWh、车速 " + $("hb-speed").value +
      " m/s、回落 " + $("hb-fallback").value + " W、低附着 μ " + $("hb-mu").value + "。";
  });
  $("hb-reset").addEventListener("click", () => {
    $("hb-soc").value = "0.20";
    $("hb-speed").value = "25";
    $("hb-fallback").value = "1500";
    $("hb-mu").value = "0.08";
    hybridOverrides = {};
    selectedStrategy = H.DEFAULT_STRATEGY;
    runHybridBench();
    $("hb-input-note").textContent = "已恢复工程初始样例，能量账按初始输入重算。";
  });
  for (const btn of document.querySelectorAll("#hb-strategy button")) {
    btn.addEventListener("click", () => {
      selectedStrategy = btn.dataset.strategy;
      if (hybridVerify && hybridVerify._live) renderReco(hybridVerify._live.recommendation);
    });
  }
  $("hybrid-save").addEventListener("click", saveHybridRecord);
}

async function saveHybridRecord() {
  if (!hybridVerify || !hybridVerify._live || !persist) return;
  const { run, first, second, recommendation, muLow } = hybridVerify._live;
  const inputs = {
    socStartKWh: run.params.socStartKWh,
    startSpeed: run.params.startSpeed,
    fallbackW: run.params.fallbackW,
    lowMuRear: muLow,
    stopLineM: run.params.stopLineM,
    segments: SEGMENTS.map((g) => ({ id: g.id, pedal: g.pedal, muRear: g.muRear })),
    selectedStrategy,
  };
  const pick = (s) => ({
    stopDistanceM: s.stopDistanceM, socEnd: s.socKWh, storedJ: s.storedJ,
    regenWheelJ: s.regenWheelJ, mechWheelJ: s.mechWheelJ, unmetJ: s.unmetJ,
    fallbackJ: s.fallbackJ, peakBrakeTempC: s.peakBrakeTempC,
    slipSteps: s.slipSteps, windowCounts: s.windowCounts,
    corners: s.cornerSnapshots,
  });
  const payload = {
    inputs,
    result: { first: pick(first.state), second: pick(second.state) },
    maxDelta: hybridVerify._live.delta.maxRow,
    recommendation,
    checks: { passed: hybridVerify.passed, failed: hybridVerify.failed },
  };
  persist.saveHybrid(payload);
  const btn = $("hybrid-save");
  btn.textContent = "已保存 ✓";
  setTimeout(() => { btn.textContent = "保存对比与输入"; }, 2200);
}
