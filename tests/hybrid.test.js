// Unit + property tests for the hybrid brake-blending model and its
// engineering reference case. Run: node --test tests/

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as H from "../src/hybrid-brake.js";
import {
  makeHybridRun, initialHybridState, hybridStep, runHybrid,
  compareStrategies, ledgerDelta, recommend, segmentShare, fadeFactor,
  STRATEGY_REGEN_FIRST, STRATEGY_MARGIN_SPLIT, STRATEGIES, DEFAULT_STRATEGY,
  WINDOW, PEDAL_SEGMENTS,
} from "../src/hybrid-brake.js";
import { scenarioControls, controlsAt, HAND_STEP, SEGMENTS } from "../src/hybrid-scenario.js";
import { verifyHybridCase } from "../src/verify-hybrid.js";

const close = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b}`);
const casePath = new URL("../engineering/hybrid-case.json", import.meta.url);
const c = JSON.parse(readFileSync(casePath, "utf8"));

test("two strategies are both exported and the default matches the original sample", () => {
  assert.deepEqual(STRATEGIES, [STRATEGY_REGEN_FIRST, STRATEGY_MARGIN_SPLIT]);
  assert.equal(DEFAULT_STRATEGY, STRATEGY_REGEN_FIRST);
});

test("segment share falls with pedal demand", () => {
  assert.equal(segmentShare(0.1), PEDAL_SEGMENTS[0].share);
  assert.equal(segmentShare(0.4), PEDAL_SEGMENTS[1].share);
  assert.equal(segmentShare(0.8), PEDAL_SEGMENTS[2].share);
  assert.ok(segmentShare(0.1) > segmentShare(0.4));
});

test("fade factor is 1 below onset and bounded below", () => {
  const run = makeHybridRun();
  const p = run.params;
  assert.equal(fadeFactor(20, p), 1);
  assert.equal(fadeFactor(p.fadeStartC, p), 1);
  assert.ok(fadeFactor(400, p) < 1);
  assert.ok(fadeFactor(2000, p) >= p.minFadeFactor);
});

test("full pack immediate braking: window closed and regen force exactly zero", () => {
  for (const strategy of STRATEGIES) {
    const run = makeHybridRun({ socStartKWh: 0.2, fallbackW: 0 });
    const s = hybridStep(run, initialHybridState(run),
      { pedal: 0.4, strategy, muRear: 1 });
    assert.equal(s.last.window, WINDOW.CLOSED_SOC);
    assert.equal(s.last.regenForce, 0);
    assert.equal(s.storedJ, 0);
    assert.equal(s.last.mechForce, s.last.demand);
  }
});

test("storage increment never exceeds wheel work, step by step", () => {
  const cmp = compareStrategies({}, scenarioControls);
  for (const key of ["first", "second"]) {
    const s = cmp[key].state;
    assert.ok(s.storedJ <= s.wheelEnergyJ + 1e-9);
    assert.ok(s.socKWh <= cmp.run.params.socMaxKWh + 1e-9);
    for (const row of cmp[key].log) {
      assert.ok(row.storedJ <= row.wheelEnergyJ + 1e-9);
    }
  }
});

test("applied force never exceeds pedal demand; unmet is tracked separately", () => {
  const cmp = compareStrategies({}, scenarioControls);
  for (const key of ["first", "second"]) {
    for (const row of cmp[key].log) {
      assert.ok(row.regenForce + row.mechForce <= row.pedal * 6000 + 1e-9);
    }
    const s = cmp[key].state;
    close(s.demandEnergyJ, s.wheelEnergyJ + s.unmetJ, 1e-6);
  }
});

test("regen-first meets the full demand on dry tarmac (zero unmet)", () => {
  const cmp = compareStrategies({}, scenarioControls);
  const dry = cmp.first.log.filter((row) => row.muRear >= 1);
  assert.ok(dry.length > 0);
  for (const row of dry) {
    close(row.unmetForce, 0, 1e-9);
  }
});

test("margin-split leaves unmet demand and stretches the braking distance", () => {
  const cmp = compareStrategies({}, scenarioControls);
  assert.ok(cmp.second.state.unmetJ > 0);
  assert.ok(cmp.second.state.stopDistanceM > cmp.first.state.stopDistanceM);
});

test("both strategies hold the shared stop line in the combo segment", () => {
  const cmp = compareStrategies({}, scenarioControls);
  const line = cmp.run.params.stopLineM;
  for (const key of ["first", "second"]) {
    const s = cmp[key].state;
    assert.ok(s.stopDistanceM !== null && s.stopDistanceM <= line);
  }
});

test("wheel-speed slip: regen-first ABS-clips on low mu, margin-split never does", () => {
  const cmp = compareStrategies({}, scenarioControls);
  assert.ok(cmp.first.state.slipSteps > 0);
  assert.equal(cmp.second.state.slipSteps, 0);
  // slip events record wheel speeds below free rolling
  const ev = cmp.first.state.slipEvents[0];
  assert.ok(ev.omegaRear < ev.omegaFree);
  assert.ok(ev.slipRatioRear >= 0);
});

test("same driving input: identical pedal and rear mu reaches both strategies", () => {
  for (const d of [0, 150, 459, 460, 560, 700, 1499]) {
    const ctl = controlsAt(d);
    assert.ok(Number.isFinite(ctl.pedal));
    assert.ok(Number.isFinite(ctl.muRear));
  }
  const hard1 = controlsAt(10), hard2 = controlsAt(500);
  assert.equal(hard1.pedal, hard2.pedal);       // same pedal on both hard events
  assert.equal(hard1.muRear, 1.0);
  assert.ok(hard2.muRear < 0.2);                // rear grip collapses on event 2
});

test("conservation closes within 1 J including fallback and unmet work", () => {
  const cmp = compareStrategies({}, scenarioControls);
  const p = cmp.run.params;
  for (const key of ["first", "second"]) {
    const s = cmp[key].state;
    const ke0 = 0.5 * p.mass * p.startSpeed ** 2;
    const ke1 = 0.5 * p.mass * s.v ** 2;
    const residual = s.gravityWorkJ + (ke0 - ke1) - s.wheelEnergyJ - s.resistEnergyJ;
    assert.ok(Math.abs(residual) <= 1, `residual ${residual}`);
    close(s.regenWheelJ + s.mechWheelJ, s.wheelEnergyJ, 1e-6);
  }
});

test("fallback draw drains SOC and reopens the regen window", () => {
  const run = makeHybridRun({ socStartKWh: 0.2, length: 800 });
  const r = runHybrid(run, (s) => ({
    pedal: s.distance < 50 ? 0.4 : 0, strategy: STRATEGY_REGEN_FIRST, muRear: 1,
  }));
  assert.equal(r.log[0].window, WINDOW.CLOSED_SOC);
  const reopened = r.log.find((row) => row.window === WINDOW.OPEN);
  assert.ok(reopened, "window must reopen once fallback drains headroom");
  assert.ok(reopened.socKWh < 0.2);
  assert.ok(r.state.fallbackJ > 0);
});

test("braking raises brake temperature past the fade threshold in the combo", () => {
  const cmp = compareStrategies({}, scenarioControls);
  for (const key of ["first", "second"]) {
    assert.ok(cmp[key].state.peakBrakeTempC > cmp.run.params.fadeStartC);
  }
});

test("hand step matches the paper derivation for both strategies", () => {
  const hp = HAND_STEP.inputs;
  for (const strategy of STRATEGIES) {
    const run = makeHybridRun({
      startSpeed: hp.start_speed_m_s, socStartKWh: hp.soc_start_kwh,
      length: 2, fallbackW: 0,
    });
    const r = runHybrid(run, { pedal: hp.pedal, strategy, muRear: hp.mu_rear });
    const e = c.hand.expected[strategy];
    const l = r.state.last;
    close(l.regenForce, e.regen_force_n, 1e-6);
    close(l.mechForce, e.mech_force_n, 1e-6);
    close(r.state.storedJ, e.stored_j, 1e-6);
    close(r.state.wheelEnergyJ, e.wheel_energy_j, 1e-6);
    assert.equal(l.limiter, e.limiter);
  }
});

test("recommendation picks regen-first on recovered energy and thermal peak", () => {
  const cmp = compareStrategies({}, scenarioControls);
  assert.equal(cmp.recommendation.choice, STRATEGY_REGEN_FIRST);
  assert.ok(cmp.first.state.storedJ > cmp.second.state.storedJ);
  assert.ok(cmp.first.state.peakBrakeTempC < cmp.second.state.peakBrakeTempC);
});

test("recommendation disqualifies a strategy that crosses the stop line", () => {
  const run = makeHybridRun({});
  const good = runHybrid(run, { pedal: 0.4, strategy: STRATEGY_REGEN_FIRST, muRear: 1 });
  const bad = { state: Object.assign({}, initialHybridState(run), { v: 5, distance: 1600, stopDistanceM: null }) };
  const rec = recommend(good, bad, 1500);
  assert.equal(rec.choice, STRATEGY_REGEN_FIRST);
});

test("ledger delta locates the biggest energy-ledger divergence on the track", () => {
  const cmp = compareStrategies({}, scenarioControls);
  const { rows, maxRow } = ledgerDelta(cmp.first.log, cmp.second.log);
  assert.equal(rows.length, cmp.first.log.length);
  for (const r of rows) {
    assert.ok(Math.abs(r.regenDeltaJ) <= Math.abs(maxRow.regenDeltaJ) + 1e-9);
  }
  assert.ok(maxRow.distance > 0);
});

test("engineering hybrid reference case verifies end to end", () => {
  const v = verifyHybridCase(c, H);
  assert.equal(v.ok, true, JSON.stringify(v.checks.filter((k) => !k.ok)));
  assert.equal(v.failed, 0);
  assert.equal(v.recommendation.choice, c.default_strategy);
});

test("makeHybridRun rejects out-of-domain inputs", () => {
  assert.throws(() => makeHybridRun({ socStartKWh: 0.5 }), /within pack capacity/);
  assert.throws(() => makeHybridRun({ pedal: 2 }), /pedal out of range/);
  assert.throws(() => makeHybridRun({ frontStaticLoad: 2 }), /frontStaticLoad/);
  assert.throws(() => makeHybridRun({ thermalMassJperK: -1 }), /thermalMassJperK/);
});

test("step is pure: the previous state is untouched", () => {
  const run = makeHybridRun({ socStartKWh: 0.15 });
  const st = initialHybridState(run);
  const before = JSON.stringify(st);
  hybridStep(run, st, { pedal: 0.3, strategy: STRATEGY_REGEN_FIRST, muRear: 1 });
  assert.equal(JSON.stringify(st), before);
});

test("scenario covers the full track with five labelled segments in order", () => {
  assert.equal(SEGMENTS.length, 5);
  assert.equal(SEGMENTS[0].id, "hard-1");
  assert.equal(SEGMENTS[4].id, "combo");
  let cursor = 0;
  for (const seg of SEGMENTS) {
    assert.equal(seg.from_m ?? seg.from, cursor);
    cursor = seg.to_m ?? seg.to;
  }
});
