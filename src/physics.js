// Shared regen-braking model — imported by the page and by the Node verifier,
// so the on-screen ledger and the saved verification use identical arithmetic.
//
// Conventions (SI): distance along the road is downhill positive; force is
// positive downhill; braking force is a positive magnitude. Energy J, pack
// kWh, power W. One step advances exactly `stepDistance` metres.
//
// Design note: the driver holds a *total* braking demand. The pedal therefore
// fixes the speed profile (when resistances balance), while the regen level,
// pack acceptance and SOC headroom only decide how that demand is split
// between the motor and the friction brakes. Unmet demand is handed to the
// mechanical brakes in the same step.

export const G = 9.81;
export const J_PER_KWH = 3.6e6;

export const TRACK = Object.freeze({
  name: "满电下坡段",
  length: 1200,          // m along the road
  gradePct: 8,           // downhill grade
  height: 1200 * 0.08,   // m vertical drop
});

// Regen-level torque ceiling as a fraction of the motor's max torque.
export const REGEN_LEVELS = Object.freeze([0, 0.25, 0.5, 1.0]);
export const LEVEL_NAMES = Object.freeze(["关闭", "低档", "中档", "高档"]);

// Round numbers on purpose: the reference case must be checkable by hand.
export const DEFAULTS = Object.freeze({
  mass: 1800,            // kg
  wheelRadius: 0.40,     // m
  drag: 0.30,            // N per (m/s)^2
  rolling: 0.012,        // coefficient; force = c * m * g * cos
  motorRatio: 9.0,       // wheel turns per motor turn
  motorMaxTorque: 20,    // N·m at motor shaft at full regen level
  regenEfficiency: 0.90, // wheel -> pack
  socMaxKWh: 0.2,        // usable pack energy (small buffer pack)
  powerLimitW: 7200,     // pack charge acceptance
  maxBrakeForce: 6000,   // N at the contact patch at pedal = 100%
  stepDistance: 2.0,     // m per simulation step
  length: TRACK.length,
  gradePct: TRACK.gradePct,
  regenLevel: 3,
  startSpeed: 20.0,      // m/s
  pedal: 0.18,           // held brake demand, fraction of maxBrakeForce
  socStartKWh: 0.2,      // "full" start by default
});

export function makeRun(inputs) {
  const p = Object.assign({}, DEFAULTS, inputs || {});
  for (const k of ["mass", "wheelRadius", "stepDistance", "socMaxKWh", "length"]) {
    if (!(Number.isFinite(p[k]) && p[k] > 0)) throw new TypeError(k + " must be > 0");
  }
  if (!(p.gradePct >= 0 && p.gradePct < 100)) throw new TypeError("gradePct out of range");
  if (!(p.pedal >= 0 && p.pedal <= 1)) throw new TypeError("pedal out of range");
  if (!(p.socStartKWh >= 0 && p.socStartKWh <= p.socMaxKWh + 1e-12)) {
    throw new TypeError("socStartKWh must be within pack capacity");
  }
  const sinT = p.gradePct / 100;
  const cosT = Math.sqrt(1 - sinT * sinT);
  const gravityForce = p.mass * G * sinT;          // downhill pull
  const rollingForce = p.rolling * p.mass * G * cosT;
  const torqueForce = (p.motorMaxTorque * p.motorRatio) / p.wheelRadius;
  return Object.freeze({
    params: Object.freeze(p),
    sinT, cosT, gravityForce, rollingForce, torqueForce,
    levelFrac: REGEN_LEVELS[p.regenLevel],
    levelName: LEVEL_NAMES[p.regenLevel],
  });
}

// Braking split at one instant. Caps applied in order: pedal demand,
// motor torque, pack acceptance power, remaining SOC room. `remainingJ`
// is the pack headroom (0 at full).
export function splitBrake(run, v, pedal, remainingJ) {
  const p = run.params;
  const demand = Math.max(0, Math.min(1, pedal)) * p.maxBrakeForce;
  const torqueCap = run.torqueForce * run.levelFrac;
  // Pack power accepted by regen at the wheel is F*v; stored power is
  // that times efficiency, and must stay under the acceptance ceiling.
  const powerCap = v > 1e-6 ? p.powerLimitW / (v * p.regenEfficiency) : 0;
  // A force over this step stores F*ds*eta; never more than headroom.
  const socCap = remainingJ > 0 ? remainingJ / (p.stepDistance * p.regenEfficiency) : 0;
  const regenForce = Math.max(0, Math.min(demand, torqueCap, powerCap, socCap));
  return {
    demand, torqueCap, powerCap, socCap,
    regenForce,
    mechForce: Math.max(0, demand - regenForce),
    limiter:
      regenForce <= 0 ? (remainingJ <= 0 ? "soc" : (demand === 0 ? "pedal" : "torque"))
      : regenForce >= torqueCap ? "torque"
      : regenForce >= powerCap ? "power"
      : regenForce >= socCap ? "soc" : "pedal",
  };
}

// Advance one step. Returns a new state; the previous state is untouched.
// Enforced here, not just displayed:
//   * stored pack energy never exceeds capacity
//   * stored (as wheel-equivalent) + mechanical never exceeds wheel removal
//   * at full SOC regen force is exactly zero, so the whole demand is mech
export function step(run, state, controls) {
  const p = run.params;
  const ds = p.stepDistance;
  const pedal = Math.min(1, Math.max(0, controls.pedal));
  const v = state.v;
  const remainingJ = Math.max(0, (p.socMaxKWh - state.socKWh) * J_PER_KWH);
  const split = splitBrake(run, v, pedal, remainingJ);

  const wheelEnergyJ = split.demand * ds;       // removed at the contact patch
  const regenWheelJ = split.regenForce * ds;
  const mechWheelJ = split.mechForce * ds;
  const packEnergyJ = regenWheelJ * p.regenEfficiency;
  const storedAfterJ = state.storedJ + packEnergyJ;

  if (packEnergyJ > remainingJ + 1e-6) {
    throw new Error("regen exceeded pack headroom by " + (packEnergyJ - remainingJ) + " J");
  }
  if (storedAfterJ > p.socMaxKWh * J_PER_KWH + 1e-6) {
    throw new Error("pack capacity overshoot");
  }
  if (packEnergyJ + mechWheelJ > wheelEnergyJ + 1e-6) {
    throw new Error("energy created: stored + mechanical > wheel removal");
  }

  // Longitudinal balance: gravity downhill (+), braking and resistance (-).
  const resistForce = p.drag * v * v + (v > 0 ? run.rollingForce : 0);
  const netAccel = (run.gravityForce - resistForce - split.demand) / p.mass;
  const dt = ds / Math.max(v, 1e-3);            // fixed-distance step
  const vNext = Math.max(0, v + netAccel * dt);
  const resistEnergyJ = resistForce * ds;
  // Gravity work over this step (potential energy released): F_g * ds.
  // Signed acceleration used only for the optional KERS cross-check.
  const gravityWorkJ = run.gravityForce * ds;

  return {
    distance: state.distance + ds,
    v: vNext,
    timeS: state.timeS + dt,
    socKWh: state.socKWh + packEnergyJ / J_PER_KWH,
    wheelEnergyJ: state.wheelEnergyJ + wheelEnergyJ,
    regenWheelJ: state.regenWheelJ + regenWheelJ,
    mechWheelJ: state.mechWheelJ + mechWheelJ,
    storedJ: storedAfterJ,
    resistEnergyJ: state.resistEnergyJ + resistEnergyJ,
    gravityWorkJ: state.gravityWorkJ + gravityWorkJ,
    steps: state.steps + 1,
    last: {
      split, v, vNext, dt, wheelEnergyJ, regenWheelJ, mechWheelJ,
      packEnergyJ, resistForce, resistEnergyJ, gravityWorkJ, netAccel,
    },
  };
}

export function initialState(run) {
  const p = run.params;
  return {
    distance: 0,
    v: p.startSpeed,
    timeS: 0,
    socKWh: p.socStartKWh,
    wheelEnergyJ: 0, regenWheelJ: 0, mechWheelJ: 0, storedJ: 0,
    resistEnergyJ: 0, gravityWorkJ: 0,
    steps: 0,
    last: null,
  };
}

// Run the whole road. `controls` is a fixed object or a function of
// (state, i) returning { pedal, regenLevel }.
export function runTrack(run, controls) {
  const p = run.params;
  const maxSteps = Math.floor(p.length / p.stepDistance + 1e-9);
  let current = run;
  let s = initialState(current);
  const log = [];
  for (let i = 0; i < maxSteps; i++) {
    const c = typeof controls === "function" ? controls(s, i) : controls;
    const pedal = c && c.pedal !== undefined ? c.pedal : p.pedal;
    const lvl = c && c.regenLevel !== undefined ? c.regenLevel : current.params.regenLevel;
    if (lvl !== current.params.regenLevel) {
      current = makeRun(Object.assign({}, current.params, { regenLevel: lvl }));
    }
    s = step(current, s, { pedal });
    log.push({
      i, distance: s.distance, v: s.v, socKWh: s.socKWh,
      regenForce: s.last.split.regenForce,
      mechForce: s.last.split.mechForce,
      limiter: s.last.split.limiter,
      packW: s.last.packEnergyJ / s.last.dt,
    });
  }
  return { state: s, log, steps: s.steps, run: current };
}
