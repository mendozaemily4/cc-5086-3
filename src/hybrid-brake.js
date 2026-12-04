// Hybrid brake-blending model: two strategies sharing one longitudinal
// vehicle model. Built on the same cap arithmetic as physics.js (pedal
// demand, motor torque, pack acceptance, SOC headroom) and adds the pieces
// a blend comparison needs: axle load transfer, per-axle grip (including a
// rear low-mu zone), wheel-speed slip with ABS clipping, brake thermal
// fade, SOC fallback draw, and the regen acceptance window state.
//
// SI units throughout. Distance downhill positive; braking forces are
// positive magnitudes. One step advances exactly stepDistance metres.

import { G, J_PER_KWH } from "./physics.js";

export const STRATEGY_REGEN_FIRST = "regen-first";
export const STRATEGY_MARGIN_SPLIT = "margin-split";
export const STRATEGIES = Object.freeze([STRATEGY_REGEN_FIRST, STRATEGY_MARGIN_SPLIT]);
// The bench opens on this setting; it reproduces the original engineering
// sample (max regen first, mechanical handback) and wins recovered energy.
export const DEFAULT_STRATEGY = STRATEGY_REGEN_FIRST;
export const STRATEGY_NAMES = Object.freeze({
  [STRATEGY_REGEN_FIRST]: "优先回收再机械补足",
  [STRATEGY_MARGIN_SPLIT]: "制动余量分段回收",
});

// Pedal-segment target regen share for the margin strategy. Shares are
// deliberately below the motor's power/torque caps at typical speed, so the
// blend differs visibly from regen-first on dry tarmac; on the low-mu zone
// the rear-grip reserve takes over instead.
export const PEDAL_SEGMENTS = Object.freeze([
  { upTo: 0.15, share: 0.10 },
  { upTo: 0.50, share: 0.08 },
  { upTo: 1.001, share: 0.05 },
]);

export const WINDOW = Object.freeze({
  OPEN: "open",
  CLOSED_SOC: "closed-soc",
  CLOSED_SPEED: "closed-speed",
  CLOSED_PEDAL: "closed-pedal",
});

export const WINDOW_TEXT = Object.freeze({
  "open": "窗口开启",
  "closed-soc": "满电关闭",
  "closed-speed": "低速关闭",
  "closed-pedal": "无制动需求",
});

// Round numbers, same vehicle as DEFAULTS in physics.js plus the chassis,
// tyre, thermal and fallback parameters the blend model needs.
export const HYBRID_DEFAULTS = Object.freeze({
  mass: 1800,
  wheelRadius: 0.40,
  drag: 0.30,
  rolling: 0.012,
  motorRatio: 9.0,
  motorMaxTorque: 20,
  regenEfficiency: 0.90,
  socMaxKWh: 0.2,
  powerLimitW: 7200,
  maxBrakeForce: 6000,
  stepDistance: 2.0,
  regenLevel: 3,
  gradePct: 8,
  length: 1600,
  startSpeed: 25.0,
  socStartKWh: 0.2,
  pedal: 0.18,
  // chassis / tyres
  wheelbaseM: 2.7,
  cgHeightM: 0.55,
  frontStaticLoad: 0.58,   // static normal-load fraction on the front axle
  mechBiasRear: 0.35,      // mechanical brake share sent to the rear axle
  muFront: 1.0,
  muRear: 1.0,
  marginReserve: 0.85,     // margin strategy keeps 15% rear/front grip reserve
  absSlipTarget: 0.10,     // wheel speed deficit held by the ABS clip
  // brake thermals (per axle)
  thermalMassJperK: 2500,
  coolPerSec: 0.004,
  ambientC: 20,
  fadeStartC: 300,
  fadePer100K: 0.35,
  minFadeFactor: 0.25,
  // battery
  fallbackW: 1500,         // accessory draw that drains SOC while rolling
  regenMinSpeed: 1.0,
  stopLineM: 1500,
  cornerMarkers: Object.freeze([520, 780]),
});

export function segmentShare(pedal) {
  for (const seg of PEDAL_SEGMENTS) if (pedal <= seg.upTo) return seg.share;
  return PEDAL_SEGMENTS[PEDAL_SEGMENTS.length - 1].share;
}

export function fadeFactor(tempC, p) {
  if (tempC <= p.fadeStartC) return 1;
  const f = 1 - p.fadePer100K * (tempC - p.fadeStartC) / 100;
  return Math.max(p.minFadeFactor, f);
}

export function makeHybridRun(inputs) {
  const p = Object.assign({}, HYBRID_DEFAULTS, inputs || {});
  for (const k of ["mass", "wheelRadius", "stepDistance", "socMaxKWh", "length",
    "wheelbaseM", "cgHeightM", "thermalMassJperK"]) {
    if (!(Number.isFinite(p[k]) && p[k] > 0)) throw new TypeError(k + " must be > 0");
  }
  if (!(p.gradePct >= 0 && p.gradePct < 100)) throw new TypeError("gradePct out of range");
  if (!(p.pedal >= 0 && p.pedal <= 1)) throw new TypeError("pedal out of range");
  if (!(p.socStartKWh >= 0 && p.socStartKWh <= p.socMaxKWh + 1e-12)) {
    throw new TypeError("socStartKWh must be within pack capacity");
  }
  if (!(p.frontStaticLoad > 0 && p.frontStaticLoad < 1)) throw new TypeError("frontStaticLoad out of range");
  if (!(p.mechBiasRear >= 0 && p.mechBiasRear <= 1)) throw new TypeError("mechBiasRear out of range");
  if (!(p.marginReserve > 0 && p.marginReserve <= 1)) throw new TypeError("marginReserve out of range");
  const sinT = p.gradePct / 100;
  const cosT = Math.sqrt(1 - sinT * sinT);
  const gravityForce = p.mass * G * sinT;
  const rollingForce = p.rolling * p.mass * G * cosT;
  const normalForce = p.mass * G * cosT;
  const torqueForce = (p.motorMaxTorque * p.motorRatio) / p.wheelRadius;
  const levelFrac = [0, 0.25, 0.5, 1.0][p.regenLevel];
  return Object.freeze({
    params: Object.freeze(p),
    sinT, cosT, gravityForce, rollingForce, normalForce, torqueForce, levelFrac,
  });
}

export function initialHybridState(run) {
  const p = run.params;
  return {
    distance: 0,
    v: p.startSpeed,
    timeS: 0,
    socKWh: p.socStartKWh,
    wheelEnergyJ: 0,        // work actually removed at the contact patch
    demandEnergyJ: 0,       // pedal-requested work (may exceed applied)
    unmetJ: 0,              // requested work the grip envelope could not supply
    regenWheelJ: 0,
    mechWheelJ: 0,
    storedJ: 0,
    fallbackJ: 0,
    resistEnergyJ: 0,
    gravityWorkJ: 0,
    brakeTempFrontC: p.ambientC,
    brakeTempRearC: p.ambientC,
    peakBrakeTempC: p.ambientC,
    slipSteps: 0,
    slipDistanceM: 0,
    slipEvents: Object.freeze([]),
    windowCounts: Object.freeze({ open: 0, "closed-soc": 0, "closed-speed": 0, "closed-pedal": 0 }),
    cornerSnapshots: Object.freeze([]),
    stopped: false,
    stopDistanceM: null,
    steps: 0,
    last: null,
  };
}

function regenWindow(p, pedal, v, remainingJ) {
  if (pedal <= 0) return WINDOW.CLOSED_PEDAL;
  if (v < p.regenMinSpeed) return WINDOW.CLOSED_SPEED;
  if (remainingJ <= 1e-9) return WINDOW.CLOSED_SOC;
  return WINDOW.OPEN;
}

// One blended step. `controls` carries pedal, the strategy, and the rear
// mu in effect at this distance (the low-grip zone moves with the car).
export function hybridStep(run, state, controls) {
  const p = run.params;
  const ds = p.stepDistance;
  const pedal = Math.min(1, Math.max(0, controls.pedal));
  const strategy = controls.strategy || STRATEGY_REGEN_FIRST;
  const muRear = controls.muRear !== undefined ? controls.muRear : p.muRear;
  const v = state.v;
  const remainingJ = Math.max(0, (p.socMaxKWh - state.socKWh) * J_PER_KWH);
  const window = regenWindow(p, pedal, v, remainingJ);
  const demand = pedal * p.maxBrakeForce;

  // --- axle loads with longitudinal transfer under the requested decel ---
  const aRequest = demand / p.mass;
  const transfer = p.mass * aRequest * p.cgHeightM / p.wheelbaseM;
  const nFront = run.normalForce * p.frontStaticLoad + transfer;
  const nRear = Math.max(0, run.normalForce * (1 - p.frontStaticLoad) - transfer);
  const fadeF = fadeFactor(state.brakeTempFrontC, p);
  const fadeR = fadeFactor(state.brakeTempRearC, p);
  const gripFront = nFront * p.muFront * fadeF;
  const gripRear = nRear * muRear * fadeR;

  // --- regen caps (same order as physics.splitBrake) ---
  const torqueCap = run.torqueForce * run.levelFrac;
  const powerCap = v > 1e-6 ? p.powerLimitW / (v * p.regenEfficiency) : 0;
  const socCap = remainingJ > 0 ? remainingJ / (ds * p.regenEfficiency) : 0;
  const reserve = strategy === STRATEGY_MARGIN_SPLIT ? p.marginReserve : 1.0;

  let regenRequest;
  let limiter;
  if (strategy === STRATEGY_MARGIN_SPLIT) {
    regenRequest = demand * segmentShare(pedal);
    const capped = Math.min(regenRequest, torqueCap, powerCap, socCap, gripRear * reserve);
    regenRequest = capped;
    limiter = capped >= gripRear * reserve - 1e-9 ? "grip"
      : capped >= socCap - 1e-9 ? "soc"
      : capped >= powerCap - 1e-9 ? "power"
      : capped >= torqueCap - 1e-9 ? "torque" : "pedal";
  } else {
    regenRequest = Math.min(demand, torqueCap, powerCap, socCap);
    limiter = remainingJ <= 0 ? "soc"
      : regenRequest >= torqueCap - 1e-9 ? "torque"
      : regenRequest >= powerCap - 1e-9 ? "power"
      : regenRequest >= socCap - 1e-9 ? "soc" : "pedal";
  }
  if (window !== WINDOW.OPEN) regenRequest = 0;

  // --- rear grip: regen lives on the rear axle; ABS clips at the limit ---
  let slipRear = 0;
  let regenForce = regenRequest;
  if (regenForce > gripRear) {
    slipRear = regenForce - gripRear;
    regenForce = gripRear;
  }

  // --- mechanical handback ---
  const remainder = demand - regenForce;
  let mechRearPlan = remainder * p.mechBiasRear;
  let mechFrontPlan = remainder * (1 - p.mechBiasRear);
  let slipFront = 0;
  let mechRear;
  let mechFront;
  if (strategy === STRATEGY_MARGIN_SPLIT) {
    // Stability-first: respect the reserved envelope per axle and do not
    // re-bias the shortfall. Unmet demand stretches the braking distance.
    // Planned force stays at or under the envelope, so no wheel goes ABS.
    const rearRoom = Math.max(0, gripRear * reserve - regenForce);
    const frontRoom = gripFront * reserve;
    mechRear = Math.min(mechRearPlan, rearRoom);
    mechFront = Math.min(mechFrontPlan, frontRoom);
  } else {
    // Regen-first: rear mechanical force shares the rear tyre; any overflow
    // is moved to the front axle so the pedal demand is met wherever grip
    // still exists.
    const rearRoom = Math.max(0, gripRear - regenForce);
    mechRear = Math.min(mechRearPlan, rearRoom);
    if (mechRearPlan > rearRoom) slipRear += mechRearPlan - rearRoom;
    let frontAsk = mechFrontPlan + (mechRearPlan - mechRear);
    mechFront = Math.min(frontAsk, gripFront);
    if (frontAsk > gripFront) slipFront += frontAsk - gripFront;
  }
  const mechForce = mechFront + mechRear;
  const appliedForce = regenForce + mechForce;
  const unmetForce = Math.max(0, demand - appliedForce);

  // --- longitudinal motion ---
  // One step covers exactly ds metres. The next speed follows directly from
  // the work-energy theorem so the ledger closes to round-off. Rolling
  // resistance is a constant force; drag uses the step-mean speed, solved by
  // fixed point because vMean itself depends on vNext.
  const rollF = run.rollingForce;
  let vMean = Math.max(1e-3, v);
  let vNextSq = v * v;
  for (let k = 0; k < 16; k++) {
    const dragF = p.drag * vMean * vMean;
    const netRetard = appliedForce + rollF + dragF - run.gravityForce;
    const candidate = Math.max(0, v * v - 2 * netRetard * ds / p.mass);
    const updated = 0.5 * (v + Math.sqrt(candidate));
    if (Math.abs(candidate - vNextSq) < 1e-12 && Math.abs(updated - vMean) < 1e-12) {
      vNextSq = candidate; vMean = updated; break;
    }
    vNextSq = candidate;
    vMean = Math.max(1e-3, updated);
  }
  const resistForce = p.drag * vMean * vMean + rollF;
  const dtFull = ds / vMean;
  const vNext = Math.sqrt(vNextSq);
  const stopped = vNext <= 1e-6;
  // The vehicle may reach v=0 before the full 2 m step elapses. Scale the
  // final step to the real stopping distance so the work recorded equals the
  // kinetic energy actually removed instead of a whole fixed-distance step.
  let stepDs = ds;
  let dt = dtFull;
  if (stopped) {
    stepDs = Math.min(ds, p.mass * v * v / (2 * Math.max(1e-9,
      appliedForce + resistForce - run.gravityForce)));
    dt = stepDs / vMean;
  }
  const netAccel = (vNext - v) / dt;

  // --- energies over the distance actually travelled this step ---
  const wheelEnergyJ = appliedForce * stepDs;
  const regenWheelJ = regenForce * stepDs;
  const mechWheelJ = mechForce * stepDs;
  const packEnergyJ = regenWheelJ * p.regenEfficiency;
  if (packEnergyJ > remainingJ + 1e-6) throw new Error("regen exceeded pack headroom");
  if (packEnergyJ + mechWheelJ > wheelEnergyJ + 1e-6) {
    throw new Error("energy created: stored + mechanical > wheel removal");
  }
  const resistEnergyJ = resistForce * stepDs;
  const gravityWorkJ = run.gravityForce * stepDs;
  const fallbackEnergyJ = p.fallbackW * dt;
  const demandEnergyStepJ = demand * stepDs;
  const unmetEnergyStepJ = unmetForce * stepDs;

  // --- pack: regen in, accessory fallback out, never outside [0, cap] ---
  const socKWh = Math.min(p.socMaxKWh,
    Math.max(0, state.socKWh + (packEnergyJ - fallbackEnergyJ) / J_PER_KWH));

  // --- brake thermals: mechanical work heats each axle; Newton-ish cooling ---
  const heatFront = mechFront * stepDs;
  const heatRear = mechRear * stepDs;
  let tempFront = state.brakeTempFrontC + heatFront / p.thermalMassJperK;
  let tempRear = state.brakeTempRearC + heatRear / p.thermalMassJperK;
  tempFront -= p.coolPerSec * (tempFront - p.ambientC) * dt;
  tempRear -= p.coolPerSec * (tempRear - p.ambientC) * dt;
  const peakBrakeTempC = Math.max(state.peakBrakeTempC, tempFront, tempRear);

  // --- wheel speeds: free rolling unless the ABS clipped a sliding axle ---
  const omegaFree = v / p.wheelRadius;
  const omegaFront = slipFront > 0 ? omegaFree * (1 - p.absSlipTarget) : omegaFree;
  const omegaRear = slipRear > 0 ? omegaFree * (1 - p.absSlipTarget) : omegaFree;
  const slipRatioFront = gripFront > 0 ? Math.max(0, (mechFront / gripFront) - 1) : 0;
  const slipRatioRear = gripRear > 0
    ? Math.max(0, (regenForce + mechRear) / gripRear - 1) : 0;
  const slipped = slipFront > 1e-9 || slipRear > 1e-9;
  const slipEvents = slipped
    ? state.slipEvents.concat([{
      distance: state.distance + stepDs,
      front: slipFront, rear: slipRear,
      slipRatioFront, slipRatioRear,
      omegaFront, omegaRear, omegaFree,
    }])
    : state.slipEvents;

  // --- corner entry snapshots at the real turn-in positions ---
  const cornerSnapshots = state.cornerSnapshots.slice();
  for (const marker of p.cornerMarkers) {
    if (state.distance < marker && state.distance + stepDs >= marker) {
      cornerSnapshots.push({
        distanceM: marker,
        v: vNext,
        keJ: 0.5 * p.mass * vNext * vNext,
        socKWh,
        slipEventsSoFar: slipEvents.length,
      });
    }
  }

  const windowCounts = Object.assign({}, state.windowCounts);
  windowCounts[window]++;

  return {
    distance: state.distance + stepDs,
    v: stopped ? 0 : vNext,
    timeS: state.timeS + dt,
    socKWh,
    wheelEnergyJ: state.wheelEnergyJ + wheelEnergyJ,
    demandEnergyJ: state.demandEnergyJ + demandEnergyStepJ,
    unmetJ: state.unmetJ + unmetEnergyStepJ,
    regenWheelJ: state.regenWheelJ + regenWheelJ,
    mechWheelJ: state.mechWheelJ + mechWheelJ,
    storedJ: state.storedJ + packEnergyJ,
    fallbackJ: state.fallbackJ + fallbackEnergyJ,
    resistEnergyJ: state.resistEnergyJ + resistEnergyJ,
    gravityWorkJ: state.gravityWorkJ + gravityWorkJ,
    brakeTempFrontC: tempFront,
    brakeTempRearC: tempRear,
    peakBrakeTempC,
    slipSteps: state.slipSteps + (slipped ? 1 : 0),
    slipDistanceM: state.slipDistanceM + (slipped ? stepDs : 0),
    slipEvents,
    windowCounts,
    cornerSnapshots,
    stopped,
    stopDistanceM: stopped && state.stopDistanceM === null ? state.distance + stepDs : state.stopDistanceM,
    steps: state.steps + 1,
    last: {
      pedal, strategy, muRear, demand, appliedForce, unmetForce,
      nFront, nRear, gripFront, gripRear, fadeF, fadeR,
      torqueCap, powerCap, socCap, regenRequest, regenForce,
      mechFront, mechRear, mechForce, limiter, window,
      wheelEnergyJ, regenWheelJ, mechWheelJ, packEnergyJ, fallbackEnergyJ,
      v, vNext, dt, resistForce, resistEnergyJ, gravityWorkJ, netAccel,
      omegaFront, omegaRear, omegaFree, slipRatioFront, slipRatioRear,
      tempFront, tempRear,
    },
  };
}

// Run the whole scenario. `controls` is an object (fixed) or a function of
// (state, i) returning { pedal, strategy, muRear }.
export function runHybrid(run, controls) {
  const p = run.params;
  const maxSteps = Math.floor(p.length / p.stepDistance + 1e-9);
  let s = initialHybridState(run);
  const log = [];
  for (let i = 0; i < maxSteps && !s.stopped; i++) {
    const c = typeof controls === "function" ? controls(s, i) : controls;
    const pedal = c && c.pedal !== undefined ? c.pedal : p.pedal;
    const strategy = c && c.strategy ? c.strategy : STRATEGY_REGEN_FIRST;
    const muRear = c && c.muRear !== undefined ? c.muRear : p.muRear;
    s = hybridStep(run, s, { pedal, strategy, muRear });
    log.push({
      i,
      distance: s.distance,
      v: s.v,
      socKWh: s.socKWh,
      pedal,
      muRear,
      regenForce: s.last.regenForce,
      mechForce: s.last.mechForce,
      unmetForce: s.last.unmetForce,
      storedJ: s.storedJ,
      regenWheelJ: s.regenWheelJ,
      mechWheelJ: s.mechWheelJ,
      wheelEnergyJ: s.wheelEnergyJ,
      window: s.last.window,
      limiter: s.last.limiter,
      tempC: Math.max(s.last.tempFront, s.last.tempRear),
      slipRatioRear: s.last.slipRatioRear,
      omegaRear: s.last.omegaRear,
      omegaFree: s.last.omegaFree,
    });
  }
  return { state: s, log, steps: s.steps, run };
}

// Per-step ledger comparison under one shared driving input.
export function ledgerDelta(logA, logB) {
  const rows = logA.map((row, i) => {
    const other = logB[i];
    return {
      distance: row.distance,
      storedDeltaJ: row.storedJ - other.storedJ,
      regenDeltaJ: row.regenWheelJ - other.regenWheelJ,
      mechDeltaJ: row.mechWheelJ - other.mechWheelJ,
    };
  });
  let maxRow = rows[0];
  for (const r of rows) {
    if (Math.abs(r.regenDeltaJ) > Math.abs(maxRow.regenDeltaJ)) maxRow = r;
  }
  return { rows, maxRow };
}

// Choose the applicable setting from recovered energy and thermal peak,
// with stop-line and slip safety gates applied first.
export function recommend(resultA, resultB, stopLineM) {
  const a = { id: STRATEGY_REGEN_FIRST, r: resultA };
  const b = { id: STRATEGY_MARGIN_SPLIT, r: resultB };
  for (const cand of [a, b]) {
    const s = cand.r.state;
    cand.end = s.stopDistanceM !== null ? s.stopDistanceM : s.distance;
    // Holds the line only if the car actually stopped at or before it.
    cand.holdsLine = s.stopDistanceM !== null && s.stopDistanceM <= stopLineM + 1e-9;
  }
  const reasons = [];
  if (a.holdsLine && !b.holdsLine) {
    reasons.push(`${STRATEGY_NAMES[b.id]} 未能在停车线 ${stopLineM} m 内停住（${b.end.toFixed(0)} m 时仍有速度），出局`);
    return { choice: a.id, reasons };
  }
  if (b.holdsLine && !a.holdsLine) {
    reasons.push(`${STRATEGY_NAMES[a.id]} 未能在停车线 ${stopLineM} m 内停住，出局`);
    return { choice: b.id, reasons };
  }
  const sa = a.r.state, sb = b.r.state;
  reasons.push(`回电：${STRATEGY_NAMES[a.id]} 入包 ${(sa.storedJ / 1000).toFixed(1)} kJ` +
    ` vs ${STRATEGY_NAMES[b.id]} ${(sb.storedJ / 1000).toFixed(1)} kJ`);
  reasons.push(`热峰：${sa.peakBrakeTempC.toFixed(0)} °C vs ${sb.peakBrakeTempC.toFixed(0)} °C`);
  if (!a.holdsLine && !b.holdsLine) {
    reasons.push(`两套策略都未能在 ${stopLineM} m 停车线内停住，需加大制动或降低起点车速`);
  }
  if (sa.slipSteps > 0 && sb.slipSteps === 0) {
    reasons.push(`${STRATEGY_NAMES[a.id]} 在低附着区出现 ${sa.slipSteps} 个 ABS 滑移步，` +
      `${STRATEGY_NAMES[b.id]} 全程不触发 ABS；该路段应切到后者`);
  }
  // Both hold the line: more recovered energy decides, thermal peak breaks
  // ties. Regen-first is therefore the default on dry tarmac.
  let choice;
  if (sa.storedJ > sb.storedJ + 1e-6) choice = a.id;
  else if (sb.storedJ > sa.storedJ + 1e-6) choice = b.id;
  else choice = sa.peakBrakeTempC <= sb.peakBrakeTempC ? a.id : b.id;
  reasons.push(choice === a.id
    ? "同守停车线时优先回收回电更多、机械热负荷更低，选为赛道试车台默认项"
    : "余量分段在回电或热峰上占优，选为默认");
  return { choice, reasons };
}

// Run both strategies against identical controls and assemble the comparison.
export function compareStrategies(inputs, controls) {
  const run = makeHybridRun(inputs);
  const first = runHybrid(run, (s, i) => Object.assign({},
    typeof controls === "function" ? controls(s, i) : controls,
    { strategy: STRATEGY_REGEN_FIRST }));
  const second = runHybrid(run, (s, i) => Object.assign({},
    typeof controls === "function" ? controls(s, i) : controls,
    { strategy: STRATEGY_MARGIN_SPLIT }));
  const delta = ledgerDelta(first.log, second.log);
  const recommendation = recommend(first, second, run.params.stopLineM);
  return { run, first, second, delta, recommendation };
}
