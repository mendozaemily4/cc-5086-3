// Verification logic for the hybrid brake-blend reference case. Shared by
// the CLI and the browser bench. Pure: takes the hybrid-case object, the
// physics namespace and the hybrid module, returns check results.

const TOL = 1e-6;
const near = (a, b, tol = TOL) => Math.abs(a - b) <= tol;

function check(checks, ok, label, detail) {
  checks.push({ ok, label, detail: detail || {} });
}

// Replay the hand-checkable single step for one strategy.
function replayHand(c, H, strategy, checks) {
  const v = c.vehicle;
  const h = c.hand;
  const run = H.makeHybridRun({
    mass: v.mass_kg, wheelRadius: v.wheel_radius_m, drag: v.drag_coeff_n_per_mps2,
    rolling: v.rolling_coeff, motorRatio: v.motor_ratio, motorMaxTorque: v.motor_max_torque_nm,
    regenEfficiency: v.regen_efficiency, socMaxKWh: v.pack_capacity_kwh,
    powerLimitW: v.pack_accept_w, maxBrakeForce: v.max_brake_force_n, stepDistance: v.step_m,
    wheelbaseM: v.wheelbase_m, cgHeightM: v.cg_height_m, frontStaticLoad: v.front_static_load,
    mechBiasRear: v.mech_bias_rear, muFront: v.mu_front, muRear: h.inputs.mu_rear,
    marginReserve: v.margin_reserve, fallbackW: h.inputs.fallback_w,
    socStartKWh: h.inputs.soc_start_kwh, startSpeed: h.inputs.start_speed_m_s,
    length: v.step_m * h.inputs.steps,
  });
  const r = H.runHybrid(run, {
    pedal: h.inputs.pedal, strategy, muRear: h.inputs.mu_rear,
  });
  const s = r.state;
  const l = s.last;
  const e = c.hand.expected[strategy];
  const pairs = [
    ["demand_n", l.demand], ["torque_cap_n", l.torqueCap], ["power_cap_n", l.powerCap],
    ["soc_cap_n", l.socCap], ["regen_request_n", l.regenRequest],
    ["regen_force_n", l.regenForce], ["mech_force_n", l.mechForce],
    ["mech_front_n", l.mechFront], ["mech_rear_n", l.mechRear],
    ["wheel_energy_j", s.wheelEnergyJ], ["regen_wheel_j", s.regenWheelJ],
    ["mech_j", s.mechWheelJ], ["stored_j", s.storedJ], ["v_next", s.v],
  ];
  for (const [k, got] of pairs) check(checks, near(e[k], got, 1e-4), "hand." + strategy + "." + k,
    { expected: e[k], got });
  check(checks, l.limiter === e.limiter, "hand." + strategy + ".limiter",
    { expected: e.limiter, got: l.limiter });
  check(checks, l.window === e.window, "hand." + strategy + ".window",
    { expected: e.window, got: l.window });
  check(checks, near(s.regenWheelJ + s.mechWheelJ, s.wheelEnergyJ),
    "hand." + strategy + ".split_closure", { residual: s.regenWheelJ + s.mechWheelJ - s.wheelEnergyJ });
  check(checks, s.storedJ <= s.wheelEnergyJ + TOL,
    "hand." + strategy + ".storage_le_wheel", { stored: s.storedJ, wheel: s.wheelEnergyJ });
}

// Build the distance-driven controls from the engineering segment list.
function controlsFromCase(c) {
  return (state) => {
    const d = state.distance;
    for (const seg of c.pedal_segments) {
      if (d >= seg.from_m && d < seg.to_m) {
        return { pedal: seg.pedal, muRear: seg.mu_rear };
      }
    }
    return { pedal: 0, muRear: c.vehicle.mu_rear_dry };
  };
}

function runFromCase(c, H, overrides = {}) {
  const v = c.vehicle;
  const t = c.track;
  return H.makeHybridRun(Object.assign({
    mass: v.mass_kg, wheelRadius: v.wheel_radius_m, drag: v.drag_coeff_n_per_mps2,
    rolling: v.rolling_coeff, motorRatio: v.motor_ratio, motorMaxTorque: v.motor_max_torque_nm,
    regenEfficiency: v.regen_efficiency, socMaxKWh: v.pack_capacity_kwh,
    powerLimitW: v.pack_accept_w, maxBrakeForce: v.max_brake_force_n, stepDistance: v.step_m,
    wheelbaseM: v.wheelbase_m, cgHeightM: v.cg_height_m, frontStaticLoad: v.front_static_load,
    mechBiasRear: v.mech_bias_rear, muFront: v.mu_front, muRear: v.mu_rear_dry,
    marginReserve: v.margin_reserve, absSlipTarget: v.abs_slip_target,
    thermalMassJperK: v.thermal_mass_j_per_k, coolPerSec: v.cool_per_sec,
    ambientC: v.ambient_c, fadeStartC: v.fade_start_c, fadePer100K: v.fade_per_100k,
    minFadeFactor: v.min_fade_factor, fallbackW: v.fallback_w,
    regenMinSpeed: v.regen_min_speed_m_s,
    length: t.length_m, stopLineM: t.stop_line_m, startSpeed: t.start_speed_m_s,
    socStartKWh: t.soc_start_kwh, gradePct: t.grade_pct,
    cornerMarkers: t.corner_markers_m,
  }, overrides));
}

function replayRun(c, H, spec, controls, checks) {
  const run = runFromCase(c, H);
  const r = H.runHybrid(run, (s, i) => Object.assign({}, controls(s, i), { strategy: spec.strategy }));
  const s = r.state;
  const e = spec.expected;
  const scalars = [
    ["steps", s.steps, 0], ["stop_distance_m", s.stopDistanceM, 1e-4],
    ["soc_end_kwh", s.socKWh, 1e-6], ["stored_j", s.storedJ, 1e-2],
    ["regen_wheel_j", s.regenWheelJ, 1e-2], ["mech_j", s.mechWheelJ, 1e-2],
    ["wheel_energy_j", s.wheelEnergyJ, 1e-2], ["demand_energy_j", s.demandEnergyJ, 1e-2],
    ["unmet_j", s.unmetJ, 1e-2], ["fallback_j", s.fallbackJ, 1e-2],
    ["peak_brake_temp_c", s.peakBrakeTempC, 1e-2],
    ["brake_temp_front_c", s.brakeTempFrontC, 1e-2],
    ["brake_temp_rear_c", s.brakeTempRearC, 1e-2],
    ["slip_steps", s.slipSteps, 0], ["slip_distance_m", s.slipDistanceM, 1e-3],
    ["slip_events", s.slipEvents.length, 0],
  ];
  for (const [k, got, tol] of scalars) {
    check(checks, near(e[k], got, tol), spec.id + "." + k, { expected: e[k], got });
  }
  // conservation and split closure
  const p = run.params;
  const ke0 = 0.5 * p.mass * p.startSpeed ** 2;
  const ke1 = 0.5 * p.mass * s.v ** 2;
  const residual = s.gravityWorkJ + (ke0 - ke1) - s.wheelEnergyJ - s.resistEnergyJ;
  check(checks, Math.abs(residual) <= 1, spec.id + ".conservation_residual_j", { residual });
  check(checks, near(s.regenWheelJ + s.mechWheelJ, s.wheelEnergyJ, 1e-6),
    spec.id + ".split_closure", { got: s.regenWheelJ + s.mechWheelJ, wheel: s.wheelEnergyJ });
  check(checks, near(s.demandEnergyJ, s.wheelEnergyJ + s.unmetJ, 1e-6),
    spec.id + ".demand_closure", { demand: s.demandEnergyJ, wheel: s.wheelEnergyJ, unmet: s.unmetJ });
  check(checks, s.storedJ <= s.wheelEnergyJ + TOL, spec.id + ".storage_le_wheel",
    { stored: s.storedJ, wheel: s.wheelEnergyJ });
  check(checks, s.socKWh <= p.socMaxKWh + 1e-9, spec.id + ".soc_under_cap", { soc: s.socKWh });
  check(checks, s.stopDistanceM !== null && s.stopDistanceM <= p.stopLineM + 1e-9,
    spec.id + ".holds_stop_line", { stop: s.stopDistanceM, line: p.stopLineM });
  // window counts
  for (const [k, want] of Object.entries(e.window_counts)) {
    check(checks, s.windowCounts[k] === want, spec.id + ".window." + k,
      { expected: want, got: s.windowCounts[k] });
  }
  // corner snapshots
  for (let i = 0; i < e.corners.length; i++) {
    const want = e.corners[i];
    const got = s.cornerSnapshots[i];
    check(checks, !!got && got.distanceM === want.distance_m, spec.id + ".corner." + i + ".marker",
      { expected: want.distance_m, got: got && got.distanceM });
    check(checks, !!got && near(got.v, want.v, 1e-3), spec.id + ".corner." + i + ".v",
      { expected: want.v, got: got && got.v });
    check(checks, !!got && near(got.keJ, want.ke_j, 50), spec.id + ".corner." + i + ".ke",
      { expected: want.ke_j, got: got && got.keJ });
    check(checks, !!got && near(got.socKWh, want.soc_kwh, 1e-5), spec.id + ".corner." + i + ".soc",
      { expected: want.soc_kwh, got: got && got.socKWh });
    check(checks, !!got && got.slipEventsSoFar === want.slip_events_so_far,
      spec.id + ".corner." + i + ".slips", { expected: want.slip_events_so_far, got: got && got.slipEventsSoFar });
  }
  return { run, result: r, state: s };
}

export function verifyHybridCase(c, H) {
  const checks = [];
  replayHand(c, H, "regen-first", checks);
  replayHand(c, H, "margin-split", checks);

  const controls = controlsFromCase(c);
  // same-input guarantee: both strategies consume one identical schedule
  const sampleDistances = [0, 150, 300, 460, 560, 700, 1200];
  const probe = { distance: 0 };
  const schedule = sampleDistances.map((d) => {
    probe.distance = d;
    return controls(probe);
  });
  check(checks, schedule.every((x) => Number.isFinite(x.pedal) && Number.isFinite(x.muRear)),
    "same-input.schedule-finite", { schedule });
  check(checks, c.pedal_segments[0].pedal === c.pedal_segments[2].pedal,
    "same-input.hard-events-same-pedal", { pedal: c.pedal_segments[0].pedal });
  check(checks, c.pedal_segments[2].mu_rear === c.vehicle.mu_rear_low,
    "same-input.hard-2-low-mu", { mu: c.pedal_segments[2].mu_rear });

  const runs = {};
  for (const spec of c.runs) {
    runs[spec.id] = replayRun(c, H, spec, controls, checks);
  }

  // ledger delta and its maximum location
  const delta = H.ledgerDelta(runs.first.result.log, runs.second.result.log);
  const wantDelta = c.expected_max_delta;
  check(checks, near(delta.maxRow.distance, wantDelta.distance_m, 1e-3),
    "delta.max-distance", { expected: wantDelta.distance_m, got: delta.maxRow.distance });
  check(checks, near(delta.maxRow.regenDeltaJ, wantDelta.regen_delta_j, 50),
    "delta.max-regen", { expected: wantDelta.regen_delta_j, got: delta.maxRow.regenDeltaJ });
  check(checks, near(delta.maxRow.storedDeltaJ, wantDelta.stored_delta_j, 50),
    "delta.max-stored", { expected: wantDelta.stored_delta_j, got: delta.maxRow.storedDeltaJ });

  // recommendation
  const rec = H.recommend(runs.first.result, runs.second.result, c.track.stop_line_m);
  check(checks, rec.choice === c.default_strategy, "recommendation.default",
    { expected: c.default_strategy, got: rec.choice });

  const ok = checks.every((k) => k.ok);
  return {
    ok,
    passed: checks.filter((k) => k.ok).length,
    failed: checks.filter((k) => !k.ok).length,
    checks,
    runs,
    delta,
    recommendation: rec,
    controls,
    runFactory: (overrides) => runFromCase(c, H, overrides),
  };
}
