// Verification logic shared by the CLI (`src/verify-reference.js`) and the
// browser test bench. Pure: takes the reference-case object and the physics
// namespace, returns check results. No DOM, no fs, no localStorage.

const TOL = 1e-6;
const near = (a, b, tol = TOL) => Math.abs(a - b) <= tol;
const round = (x, d = 3) => Number(x.toFixed(d));

export function caseParams(c) {
  const v = c.vehicle;
  return {
    mass: v.mass_kg,
    wheelRadius: v.wheel_radius_m,
    drag: v.drag_coeff_n_per_mps2,
    rolling: v.rolling_coeff,
    motorRatio: v.motor_ratio,
    motorMaxTorque: v.motor_max_torque_nm,
    regenEfficiency: v.regen_efficiency,
    socMaxKWh: v.pack_capacity_kwh,
    powerLimitW: v.pack_accept_w,
    maxBrakeForce: v.max_brake_force_n,
    stepDistance: v.step_m,
    length: c.track.length_m,
    gradePct: c.track.grade_pct,
  };
}

function check(checks, ok, label, detail) {
  checks.push({ ok, label, detail: detail || {} });
}

function replayHand(c, P, checks) {
  const h = c.hand;
  const run = P.makeRun(Object.assign(caseParams(c), {
    socStartKWh: h.inputs.soc_start_kwh,
    regenLevel: h.inputs.regen_level,
    startSpeed: h.inputs.start_speed_m_s,
    pedal: h.inputs.pedal,
    length: c.vehicle.step_m * h.inputs.steps,
  }));
  const st = P.initialState(run);
  const st1 = P.step(run, st, { pedal: h.inputs.pedal });
  const last = st1.last.split;
  const e = h.expected;

  const pairs = [
    ["demand_n", last.demand],
    ["torque_cap_n", last.torqueCap],
    ["power_cap_n", last.powerCap],
    ["soc_cap_n", last.socCap],
    ["regen_force_n", last.regenForce],
    ["mech_force_n", last.mechForce],
    ["wheel_energy_j", st1.wheelEnergyJ],
    ["regen_wheel_j", st1.regenWheelJ],
    ["stored_j", st1.storedJ],
    ["mech_j", st1.mechWheelJ],
    ["soc_after_kwh", st1.socKWh],
  ];
  for (const [k, got] of pairs) check(checks, near(e[k], got), "hand." + k, { expected: e[k], got });
  check(checks, last.limiter === e.limiter, "hand.limiter", { expected: e.limiter, got: last.limiter });

  const closure = st1.regenWheelJ + st1.mechWheelJ - st1.wheelEnergyJ;
  check(checks, near(closure, 0), "hand_split_closure", { residualJ: closure });
  check(checks, st1.storedJ <= st1.wheelEnergyJ + TOL, "hand_storage_le_wheel",
    { storedJ: st1.storedJ, wheelJ: st1.wheelEnergyJ });
  return { ledgers: null };
}

function replayRun(c, P, runSpec, checks) {
  const run = P.makeRun(Object.assign(caseParams(c), {
    socStartKWh: runSpec.inputs.soc_start_kwh,
    regenLevel: runSpec.inputs.regen_level,
    startSpeed: runSpec.inputs.start_speed_m_s,
    pedal: runSpec.inputs.pedal,
    length: c.vehicle.step_m * runSpec.inputs.steps,
  }));
  const result = P.runTrack(run, { pedal: runSpec.inputs.pedal, regenLevel: runSpec.inputs.regen_level });
  const s = result.state;
  const e = runSpec.expected;

  check(checks, result.steps === e.steps, runSpec.id + ".steps", { expected: e.steps, got: result.steps });
  const pairs = [
    ["wheel_energy_j", s.wheelEnergyJ],
    ["regen_wheel_j", s.regenWheelJ],
    ["mech_j", s.mechWheelJ],
    ["stored_j", s.storedJ],
    ["soc_end_kwh", s.socKWh],
  ];
  const tols = { soc_end_kwh: 1e-9 };
  for (const [k, got] of pairs) check(checks, near(e[k], got, tols[k] || 1e-3), runSpec.id + "." + k, { expected: e[k], got });
  check(checks, near(e.conservation_residual_j, 0, 1e-3), runSpec.id + ".conservation_residual_j", { expected: 0 });

  if (e.stored_plus_mech_j !== undefined) {
    const got = s.storedJ + s.mechWheelJ;
    check(checks, near(e.stored_plus_mech_j, got, 1e-3), runSpec.id + ".stored_plus_mech_j", { expected: e.stored_plus_mech_j, got });
  }

  const demandMismatch = result.log.filter((row) => !near(row.regenForce + row.mechForce, 1080, 1e-6)).length;
  check(checks, demandMismatch === 0, runSpec.id + ".mech_handback_rows", { mismatchedRows: demandMismatch });
  check(checks, s.storedJ <= s.wheelEnergyJ + TOL, runSpec.id + ".storage_le_wheel",
    { storedJ: s.storedJ, wheelJ: s.wheelEnergyJ });

  const ke0 = 0.5 * run.params.mass * Math.pow(run.params.startSpeed, 2);
  const ke1 = 0.5 * run.params.mass * Math.pow(s.v, 2);
  const residual = s.gravityWorkJ + (ke0 - ke1) - s.wheelEnergyJ - s.resistEnergyJ;
  check(checks, Math.abs(residual) <= 1, runSpec.id + ".wheel_compensation", { residualJ: residual });

  return { run, s, result, residual };
}

function ledgerOf(r) {
  const s = r.s;
  return {
    wheel_energy_j: round(s.wheelEnergyJ),
    regen_wheel_j: round(s.regenWheelJ),
    stored_j: round(s.storedJ),
    mech_j: round(s.mechWheelJ),
    stored_plus_mech_j: round(s.storedJ + s.mechWheelJ),
    soc_end_kwh: round(s.socKWh, 6),
    conservation_residual_j: round(r.residual),
  };
}

export function verifyCase(c, P) {
  const checks = [];
  replayHand(c, P, checks);
  const runs = {};
  for (const spec of c.runs) runs[spec.id] = replayRun(c, P, spec, checks);

  const full = runs.full, nearRun = runs.near;
  check(checks, full.s.regenWheelJ === 0, "saturation.full_zero", { got: full.s.regenWheelJ });
  check(checks, near(nearRun.s.socKWh, c.vehicle.pack_capacity_kwh, 1e-9),
    "saturation.near_reaches_full", { got: nearRun.s.socKWh, cap: c.vehicle.pack_capacity_kwh });
  for (const id of ["full", "near"]) {
    check(checks, runs[id].s.socKWh <= c.vehicle.pack_capacity_kwh + TOL,
      "saturation." + id + "_never_over_cap", { got: runs[id].s.socKWh });
  }

  const ok = checks.every((k) => k.ok);
  return {
    ok,
    passed: checks.filter((k) => k.ok).length,
    failed: checks.filter((k) => !k.ok).length,
    checks,
    ledger: { full: ledgerOf(runs.full), near: ledgerOf(runs.near) },
    runs,
  };
}
