// Deterministic test-rig scenario shared by the CLI, the browser bench and
// the unit tests. One driving input, replayed under both blend strategies:
//
//   0–150 m   full SOC, hard brake 1 (same pedal as the event 2)
//   150–460 m coast: accessory fallback drains the pack (window reopens)
//   460–560 m hard brake 2, identical pedal, rear mu collapses (ice)
//   560–700 m brake into the real turn-in markers (wheel-speed slip check)
//   700–1500 m combo: sustained braking + fallback + brake thermal fade,
//             both strategies must hold the 1500 m stop line
//
// The schedule is a pure function of distance so both runs see byte-identical
// pedal and rear-mu inputs.

import { STRATEGY_REGEN_FIRST } from "./hybrid-brake.js";

export const HARD_PEDAL = 0.45;
export const LOW_MU_REAR = 0.08;

export const SEGMENTS = Object.freeze([
  { id: "hard-1", from: 0, to: 150, pedal: HARD_PEDAL, muRear: 1.0,
    label: "重刹一 · 电池将满（同踏板）" },
  { id: "coast", from: 150, to: 460, pedal: 0.0, muRear: 1.0,
    label: "滑行 · 附件耗电回落，回收窗口重新打开" },
  { id: "hard-2", from: 460, to: 560, pedal: HARD_PEDAL, muRear: LOW_MU_REAR,
    label: "重刹二 · 同踏板，后轴可用抓地力骤降" },
  { id: "turn-in", from: 560, to: 700, pedal: 0.30, muRear: LOW_MU_REAR,
    label: "真实入弯段 · 由轮速核验滑移" },
  { id: "combo", from: 700, to: 1500, pedal: 0.30, muRear: 1.0,
    label: "组合段 · 电量回落 + 刹车热衰减 · 共守停车线" },
]);

export function controlsAt(distanceM) {
  for (const seg of SEGMENTS) {
    if (distanceM >= seg.from && distanceM < seg.to) {
      return { pedal: seg.pedal, muRear: seg.muRear, segment: seg.id };
    }
  }
  return { pedal: 0, muRear: 1.0, segment: "past-line" };
}

export const scenarioControls = (state) => {
  const c = controlsAt(state.distance);
  return { pedal: c.pedal, muRear: c.muRear, strategy: STRATEGY_REGEN_FIRST };
};

// Same road/vehicle shape as the downhill engineering case, extended with
// the hybrid chassis parameters.
export const SCENARIO_INPUTS = Object.freeze({
  length: 1600,
  stopLineM: 1500,
  startSpeed: 25,
  socStartKWh: 0.2,
  gradePct: 8,
  pedal: HARD_PEDAL,
  cornerMarkers: [520, 780],
});

// Single-step hand-checkable blended split (dry road, open window).
// Numbers chosen so the arithmetic stays on paper.
export const HAND_STEP = Object.freeze({
  description: "混动手算例：25 m/s、踏板 40%、SOC 起点 0.15 kWh、干燥路面，一步 2 m",
  inputs: {
    start_speed_m_s: 25.0,
    pedal: 0.40,
    soc_start_kwh: 0.15,
    mu_rear: 1.0,
    steps: 1,
  },
});
