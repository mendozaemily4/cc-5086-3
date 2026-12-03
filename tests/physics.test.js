// Unit + property tests for the shared regen model and the reference case.
// Run: node --test tests/

import test from "node:test";
import assert from "node:assert/strict";

const close = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b}`);
import {
  makeRun, splitBrake, step, initialState, runTrack, DEFAULTS, J_PER_KWH,
} from "../src/physics.js";
import { verifyCase } from "../src/verify-core.js";
import * as P from "../src/physics.js";
import { readFileSync } from "node:fs";

test("split: pedal demand always fully accounted for", () => {
  const run = makeRun();
  for (const v of [5, 12, 20, 40]) {
    for (const pedal of [0, 0.1, 0.18, 0.5, 1]) {
      const s = splitBrake(run, v, pedal, 1e9);
      assert.ok(Math.abs(s.regenForce + s.mechForce - s.demand) < 1e-9,
        `v=${v} pedal=${pedal}`);
      assert.ok(s.regenForce >= 0 && s.mechForce >= 0);
    }
  }
});

test("regen is capped by torque, power and SOC room", () => {
  const run = makeRun();
  const s = splitBrake(run, 20, 0.18, 1e9);
  assert.equal(s.powerCap, 400);
  assert.equal(s.regenForce, 400);
  assert.equal(s.limiter, "power");

  const t = splitBrake(run, 10, 0.18, 1e9);
  assert.equal(t.regenForce, 450);
  assert.equal(t.limiter, "torque");

  const atFull = splitBrake(run, 20, 0.18, 0);
  assert.equal(atFull.regenForce, 0);
  assert.equal(atFull.limiter, "soc");
  assert.equal(atFull.mechForce, 1080);
});

test("full pack: every step goes mechanical, storage stays zero", () => {
  const run = makeRun({ socStartKWh: 0.2 });
  const r = runTrack(run, { pedal: 0.18, regenLevel: 3 });
  assert.equal(r.steps, 600);
  assert.equal(r.state.regenWheelJ, 0);
  assert.equal(r.state.storedJ, 0);
  close(r.state.wheelEnergyJ, 1296000);
  close(r.state.mechWheelJ, 1296000);
  assert.equal(r.state.socKWh, 0.2);
});

test("near-full pack: fills exactly to capacity, remainder to mechanics", () => {
  const run = makeRun({ socStartKWh: 0.15 });
  const r = runTrack(run, { pedal: 0.18, regenLevel: 3 });
  assert.equal(r.steps, 600);
  assert.equal(r.state.socKWh, 0.2);
  close(r.state.storedJ, 180000);
  close(r.state.regenWheelJ, 200000);
  close(r.state.mechWheelJ, 1096000);
  close(r.state.storedJ + r.state.mechWheelJ, 1276000);
});

test("storage never exceeds wheel work, in any step", () => {
  const run = makeRun({ socStartKWh: 0.16 });
  const r = runTrack(run, { pedal: 0.18, regenLevel: 3 });
  for (const row of r.log) {
    assert.ok(row.regenForce + row.mechForce <= 1080 + 1e-9);
  }
  assert.ok(r.state.storedJ <= r.state.wheelEnergyJ);
});

test("wheel-end energy closes against gravity + kinetic change", () => {
  for (const soc of [0.2, 0.15, 0.0]) {
    const run = makeRun({ socStartKWh: soc });
    const r = runTrack(run, { pedal: 0.18, regenLevel: 3 });
    const ke0 = 0.5 * run.params.mass * run.params.startSpeed ** 2;
    const ke1 = 0.5 * run.params.mass * r.state.v ** 2;
    const residual = r.state.gravityWorkJ + (ke0 - ke1) - r.state.wheelEnergyJ - r.state.resistEnergyJ;
    assert.ok(Math.abs(residual) <= 1, `soc=${soc} residual=${residual}`);
  }
});

test("changing regen level changes the split, not the pedal-locked demand", () => {
  for (let level = 0; level <= 3; level++) {
    const run = makeRun({ socStartKWh: 0.2, regenLevel: level });
    const s = splitBrake(run, 20, 0.18, (0.2 - 0.2) * J_PER_KWH);
    assert.equal(s.demand, 1080);
    if (level === 0) assert.equal(s.regenForce, 0);
  }
  const lo = splitBrake(makeRun({ regenLevel: 1 }), 20, 0.18, 1e9).regenForce;
  const hi = splitBrake(makeRun({ regenLevel: 3 }), 20, 0.18, 1e9).regenForce;
  assert.ok(lo < hi);
});

test("step is pure: previous state is not mutated", () => {
  const run = makeRun({ socStartKWh: 0.15 });
  const st = initialState(run);
  const before = JSON.stringify(st);
  const next = step(run, st, { pedal: 0.18 });
  assert.equal(JSON.stringify(st), before);
  assert.equal(next.steps, 1);
});

test("makeRun rejects inputs outside its domain", () => {
  assert.throws(() => makeRun({ socStartKWh: 0.5 }), /within pack capacity/);
  assert.throws(() => makeRun({ mass: -1 }), /must be > 0/);
  assert.throws(() => makeRun({ pedal: 2 }), /pedal out of range/);
});

test("reference case in engineering/ref-case.json verifies", () => {
  const c = JSON.parse(readFileSync(new URL("../engineering/ref-case.json", import.meta.url), "utf8"));
  const v = verifyCase(c, P);
  assert.equal(v.ok, true, JSON.stringify(v.checks.filter((k) => !k.ok)));
  assert.equal(v.passed, v.checks.length);
  assert.equal(v.ledger.full.regen_wheel_j, 0);
  assert.equal(v.ledger.near.stored_j, 180000);
});

test("hand case matches the paper derivation exactly", () => {
  const c = JSON.parse(readFileSync(new URL("../engineering/ref-case.json", import.meta.url), "utf8"));
  const h = c.hand;
  const run = makeRun({
    socStartKWh: h.inputs.soc_start_kwh,
    regenLevel: h.inputs.regen_level,
    startSpeed: h.inputs.start_speed_m_s,
    pedal: h.inputs.pedal,
  });
  const st = step(run, initialState(run), { pedal: h.inputs.pedal });
  assert.equal(st.last.split.regenForce, 400);
  assert.equal(st.last.split.mechForce, 680);
  assert.equal(st.wheelEnergyJ, 2160);
  assert.equal(st.storedJ, 720);
});
