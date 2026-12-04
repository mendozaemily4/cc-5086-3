// CLI: replays the hybrid reference scenario under both blend strategies
// with one shared driving input, and reports braking distance, pack energy,
// thermal peak, slip, the per-step ledger delta (with its maximum location)
// and the recommended default setting.
//
//   node src/hybrid-compare.js            human-readable
//   node src/hybrid-compare.js --json     machine-readable

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import * as H from "./hybrid-brake.js";
import { verifyHybridCase } from "./verify-hybrid.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CASE_PATH = resolve(HERE, "..", "engineering", "hybrid-case.json");
const c = JSON.parse(readFileSync(CASE_PATH, "utf8"));
const v = verifyHybridCase(c, H);

const fmt = (x, d = 1) => Number(x).toLocaleString("en-US", {
  minimumFractionDigits: d, maximumFractionDigits: d,
});
const kwh = (j) => (j / 3.6e6).toFixed(4);

if (process.argv.includes("--json")) {
  const payload = {
    case: CASE_PATH,
    ok: v.ok,
    passed: v.passed,
    failed: v.failed,
    default_strategy: v.recommendation.choice,
    strategies: c.runs.map((spec) => {
      const s = v.runs[spec.id].state;
      return { id: spec.id, strategy: spec.strategy, label: spec.label, state: s };
    }),
    max_delta: v.delta.maxRow,
    recommendation: v.recommendation,
    checks: v.checks,
  };
  console.log(JSON.stringify(payload, null, 2));
  process.exit(v.ok ? 0 : 1);
}

console.log("混动制动 · 同一驾驶输入下的两种分摊策略\n");
console.log("赛道:", c.track.length_m, "m · 坡度", c.track.grade_pct + "%",
  "· 停车线", c.track.stop_line_m, "m · 起点车速", c.track.start_speed_m_s,
  "m/s · 起点 SOC", c.track.soc_start_kwh, "kWh\n");

for (const spec of c.runs) {
  const s = v.runs[spec.id].state;
  console.log("— " + spec.label + " (" + spec.strategy + ")");
  console.log("  制动停车距离   ", fmt(s.stopDistanceM, 2), "m  （停车线", c.track.stop_line_m, "m，",
    s.stopDistanceM <= c.track.stop_line_m ? "守线" : "越线", "）");
  console.log("  终点 SOC       ", s.socKWh.toFixed(4), "kWh");
  console.log("  入包储能       ", fmt(s.storedJ), "J =", kwh(s.storedJ), "kWh");
  console.log("  回收轮端功     ", fmt(s.regenWheelJ), "J");
  console.log("  机械制动功     ", fmt(s.mechWheelJ), "J");
  console.log("  轮端耗功       ", fmt(s.wheelEnergyJ), "J   需求功", fmt(s.demandEnergyJ),
    "J   未施加", fmt(s.unmetJ), "J");
  console.log("  附件回落耗电   ", fmt(s.fallbackJ), "J");
  console.log("  刹车热峰       ", fmt(s.peakBrakeTempC), "°C（前", fmt(s.brakeTempFrontC),
    "°C / 后", fmt(s.brakeTempRearC), "°C）");
  console.log("  ABS 滑移       ", s.slipSteps, "步 /", fmt(s.slipDistanceM, 1), "m");
  console.log("  回收窗口       ", JSON.stringify(s.windowCounts));
  for (const corner of s.cornerSnapshots) {
    console.log("  入弯", corner.distanceM, "m: 车速", corner.v.toFixed(2), "m/s · 剩余动能",
      fmt(corner.keJ), "J · SOC", corner.socKWh.toFixed(4), "· 累计滑移事件", corner.slipEventsSoFar);
  }
  console.log();
}

const m = v.delta.maxRow;
console.log("回收能量账差异最大地点：里程", fmt(m.distance, 1), "m");
console.log("  回收轮端功差 ", fmt(m.regenDeltaJ), "J · 入包储能差", fmt(m.storedDeltaJ),
  "J · 机械功差", fmt(m.mechDeltaJ), "J\n");

console.log("默认选择：" + H.STRATEGY_NAMES[v.recommendation.choice] + "（" + v.recommendation.choice + "）");
for (const reason of v.recommendation.reasons) console.log("  - " + reason);

console.log(`\n核验 ${v.passed}/${v.passed + v.failed} — ${v.ok ? "OK" : "FAILED"}`);
if (!v.ok) {
  for (const k of v.checks.filter((x) => !x.ok)) {
    console.log("  FAIL " + k.label + " " + JSON.stringify(k.detail));
  }
}
process.exit(v.ok ? 0 : 1);
