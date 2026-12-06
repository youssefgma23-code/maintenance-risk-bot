/*
 * Predictive Maintenance Risk Engine
 * ----------------------------------
 * Risk = Likelihood (from a Weibull proportional-hazards model) x Consequence (niche profile).
 *
 * Methods:
 *  - Weibull reliability: conditional probability of failure in the next horizon,
 *    given the asset has survived to its current age.
 *  - Proportional hazards (Cox, 1972; applied to maintenance by Jardine et al.):
 *    condition indicators scale the baseline hazard by a multiplier.
 *  - ISO 20816-3 vibration severity zones (group 2 machines, rigid foundation).
 *  - NETA MTS thermography delta-T bands.
 *  - ISO 31000-style 5x5 likelihood x consequence matrix.
 *
 * Weibull parameters below are indicative starting values for a demo, not certified
 * data. Replace them with manufacturer, IEEE 493 / OREDA or site history data.
 */
(function (root) {
  'use strict';

  const HORIZON_DAYS = 90;

  // beta = shape, eta = characteristic life (operating hours), pm = default PM interval (days),
  // hpd = default operating hours per day, rot = rotating machine (vibration applies)
  const ASSET_TYPES = {
    pump:        { name: 'Centrifugal pump',            beta: 1.4, eta: 35000,  pm: 90,  hpd: 16, rot: true,  action: 'Check seal, bearings and alignment; take a vibration reading' },
    motor:       { name: 'Electric motor',              beta: 1.8, eta: 60000,  pm: 180, hpd: 16, rot: true,  action: 'Bearing lubrication, insulation resistance test, thermal scan' },
    chiller:     { name: 'Chiller',                     beta: 1.5, eta: 70000,  pm: 90,  hpd: 14, rot: true,  action: 'Refrigerant charge, oil analysis, condenser tube cleaning' },
    ahu:         { name: 'Air handling unit / fan',     beta: 1.6, eta: 50000,  pm: 90,  hpd: 18, rot: true,  action: 'Belt and bearing check, filter change, fan balance' },
    crac:        { name: 'CRAC / CRAH unit',            beta: 1.5, eta: 45000,  pm: 90,  hpd: 24, rot: true,  action: 'Coil cleaning, fan check, humidifier and controls test' },
    generator:   { name: 'Standby diesel generator',    beta: 1.3, eta: 110000, pm: 30,  hpd: 24, rot: false, action: 'Load bank test, fuel quality, battery and coolant check' },
    ups:         { name: 'UPS (incl. VRLA batteries)',  beta: 2.2, eta: 40000,  pm: 180, hpd: 24, rot: false, action: 'Battery impedance test, capacitor and fan inspection' },
    transformer: { name: 'Transformer / switchgear',    beta: 2.0, eta: 250000, pm: 365, hpd: 24, rot: false, action: 'Thermographic scan, oil/DGA test, torque check of terminations' },
    compressor:  { name: 'Air compressor',              beta: 1.5, eta: 40000,  pm: 90,  hpd: 16, rot: true,  action: 'Oil and separator change, valve and vibration check' },
    boiler:      { name: 'Boiler',                      beta: 1.6, eta: 80000,  pm: 180, hpd: 14, rot: false, action: 'Burner tune, combustion analysis, safety valve test' },
    tower:       { name: 'Cooling tower',               beta: 1.5, eta: 60000,  pm: 90,  hpd: 14, rot: true,  action: 'Fan and gearbox check, water treatment, fill inspection' },
    elevator:    { name: 'Elevator / lift',             beta: 1.3, eta: 45000,  pm: 30,  hpd: 12, rot: false, action: 'Statutory service: brakes, ropes, door operators' },
    fridge:      { name: 'Commercial refrigeration',    beta: 1.5, eta: 50000,  pm: 90,  hpd: 24, rot: false, action: 'Coil cleaning, door gaskets, refrigerant leak check' },
    conveyor:    { name: 'Conveyor / drive',            beta: 1.4, eta: 30000,  pm: 60,  hpd: 16, rot: true,  action: 'Belt tracking, gearbox oil, bearing vibration check' }
  };

  // Consequence of failure (1-5) per niche. Only listed asset types are offered in that niche.
  const NICHES = {
    hospital:      { name: 'Hospital / healthcare', crit: { chiller: 5, ahu: 5, generator: 5, ups: 5, boiler: 4, pump: 4, elevator: 4, transformer: 5, motor: 3, fridge: 4, tower: 4 } },
    datacenter:    { name: 'Data center',           crit: { ups: 5, generator: 5, crac: 5, chiller: 5, transformer: 5, pump: 4, tower: 4, ahu: 3, motor: 3 } },
    manufacturing: { name: 'Manufacturing plant',   crit: { compressor: 5, motor: 4, conveyor: 5, pump: 4, transformer: 5, boiler: 4, chiller: 3, tower: 3, generator: 3 } },
    hotel:         { name: 'Hotel / hospitality',   crit: { chiller: 4, boiler: 4, elevator: 4, ahu: 3, pump: 3, fridge: 3, generator: 3, tower: 3, transformer: 4 } },
    office:        { name: 'Office building',       crit: { chiller: 3, ahu: 3, elevator: 3, boiler: 3, pump: 2, generator: 2, ups: 3, transformer: 4, tower: 2 } },
    food:          { name: 'Restaurant / food retail', crit: { fridge: 5, ahu: 3, boiler: 3, pump: 2, generator: 3, chiller: 3, motor: 2 } }
  };

  const TIERS = ['Low', 'Medium', 'High', 'Critical'];
  const TIER_DAYS = { Critical: 2, High: 7, Medium: 30, Low: Infinity };

  // ---------- date helpers (local dates, never UTC) ----------
  function parseDate(s) {
    if (s instanceof Date) return new Date(s.getFullYear(), s.getMonth(), s.getDate());
    const [y, m, d] = String(s).split('-').map(Number);
    return new Date(y, (m || 1) - 1, d || 1);
  }
  function fmtDate(d) {
    const p = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  function addDays(d, n) { const r = new Date(d); r.setDate(r.getDate() + n); return r; }
  function daysBetween(a, b) { return Math.round((parseDate(b) - parseDate(a)) / 86400000); }

  // ---------- condition indicators ----------
  function vibrationZone(v) {
    if (v == null || v === '' || isNaN(v)) return null;
    v = Number(v);
    if (v <= 1.4) return { zone: 'A', mult: 1.0, label: 'Zone A (new machine condition)' };
    if (v <= 2.8) return { zone: 'B', mult: 1.3, label: 'Zone B (acceptable long-term)' };
    if (v <= 4.5) return { zone: 'C', mult: 2.5, label: 'Zone C (not acceptable long-term)' };
    return { zone: 'D', mult: 6.0, label: 'Zone D (damage likely)' };
  }
  function thermalBand(dt) {
    if (dt == null || dt === '' || isNaN(dt)) return null;
    dt = Number(dt);
    if (dt <= 3) return { band: 1, mult: 1.0, label: 'ΔT ≤ 3 °C (normal)' };
    if (dt <= 15) return { band: 2, mult: 1.8, label: 'ΔT 4–15 °C (probable deficiency)' };
    return { band: 3, mult: 4.0, label: 'ΔT > 15 °C (major deficiency)' };
  }
  function failureMult(n) { n = Number(n) || 0; return n <= 0 ? 1 : n === 1 ? 1.5 : 2.5; }
  function overdueMult(daysSincePM, interval) {
    const over = Math.max(0, daysSincePM / interval - 1);
    return 1 + Math.min(over, 2);
  }

  // ---------- Weibull ----------
  function cumHazard(t, beta, eta) { return Math.pow(Math.max(t, 0) / eta, beta); }
  // Conditional probability of failure in (t, t+dt] given survival to t, with hazard multiplier m
  function condPF(t, dt, beta, eta, m) {
    return 1 - Math.exp(-m * (cumHazard(t + dt, beta, eta) - cumHazard(t, beta, eta)));
  }

  function likelihoodLevel(p) {
    if (p < 0.02) return 1;
    if (p < 0.05) return 2;
    if (p < 0.15) return 3;
    if (p < 0.35) return 4;
    return 5;
  }
  function tierFor(score) {
    if (score >= 20) return 'Critical';
    if (score >= 10) return 'High';
    if (score >= 5) return 'Medium';
    return 'Low';
  }
  function maxTier(a, b) { return TIERS.indexOf(a) >= TIERS.indexOf(b) ? a : b; }

  // ---------- core assessment ----------
  function assess(asset, niche, today, offsetDays) {
    const type = ASSET_TYPES[asset.type];
    if (!type) throw new Error('Unknown asset type: ' + asset.type);
    const nicheDef = NICHES[niche];
    const off = offsetDays || 0;
    const hpd = clamp(Number(asset.hpd) || type.hpd, 0, 24);
    const interval = Math.max(1, Number(asset.pmInterval) || type.pm);
    const t0 = parseDate(today || new Date());
    const tNow = addDays(t0, off);
    const ageH = Math.max(0, Number(asset.hours) || 0) + off * hpd;
    const daysSincePM = asset.lastPM ? daysBetween(asset.lastPM, tNow) : interval * 2;

    const drivers = [];
    const vib = type.rot ? vibrationZone(asset.vibration) : null;
    const thr = thermalBand(asset.tempDelta);
    const fm = failureMult(asset.failures12m);
    const om = overdueMult(daysSincePM, interval);

    let m = 1;
    if (vib) { m *= vib.mult; drivers.push({ k: 'Vibration ' + Number(asset.vibration) + ' mm/s', v: vib.label, mult: vib.mult }); }
    if (thr) { m *= thr.mult; drivers.push({ k: 'Temperature +' + Number(asset.tempDelta) + ' °C', v: thr.label, mult: thr.mult }); }
    if (fm > 1) { m *= fm; drivers.push({ k: (Number(asset.failures12m)) + ' failure(s) in 12 months', v: 'Recurring failure history', mult: fm }); }
    if (om > 1) { m *= om; drivers.push({ k: 'PM overdue by ' + (daysSincePM - interval) + ' days', v: Math.round((daysSincePM / interval - 1) * 100) + '% past the ' + interval + '-day interval', mult: +om.toFixed(2) }); }

    const dtH = HORIZON_DAYS * hpd;
    const pBase = condPF(ageH, dtH, type.beta, type.eta, 1);
    const p = condPF(ageH, dtH, type.beta, type.eta, m);
    const L = likelihoodLevel(p);
    const critBase = (nicheDef && nicheDef.crit[asset.type]) || 3;
    const C = Math.max(1, critBase - (asset.redundant ? 1 : 0));
    const score = L * C;
    let tier = tierFor(score);
    const overrides = [];
    if (vib && vib.zone === 'D') { tier = maxTier(tier, 'High'); overrides.push('Vibration in ISO zone D forces at least High'); }
    if (thr && thr.band === 3) { tier = maxTier(tier, 'High'); overrides.push('Thermal ΔT > 15 °C forces at least High'); }

    const pmDue = addDays(parseDate(asset.lastPM || fmtDate(tNow)), interval);
    const tierDate = TIER_DAYS[tier] === Infinity ? null : addDays(tNow, TIER_DAYS[tier]);
    let actionDate = tierDate && tierDate < pmDue ? tierDate : pmDue;
    const overdue = pmDue < tNow;
    if (actionDate < tNow) actionDate = tNow;

    return {
      id: asset.id, name: asset.name, type: asset.type, typeName: type.name,
      ageHours: Math.round(ageH), hpd, interval, daysSincePM,
      multiplier: +m.toFixed(2), pBase, p, L, C, critBase, score, tier, overrides, drivers,
      pmDue: fmtDate(pmDue), overdue, actionDate: fmtDate(actionDate),
      action: tier === 'Low' && !overdue ? 'Routine PM: ' + type.action : type.action
    };
  }

  // Project forward (no maintenance done) to find when the asset first reaches High or worse
  function forecastEscalation(asset, niche, today, maxDays) {
    const now = assess(asset, niche, today, 0);
    if (TIERS.indexOf(now.tier) >= 2) return { date: fmtDate(parseDate(today || new Date())), tier: now.tier, already: true };
    for (let d = 7; d <= (maxDays || 730); d += 7) {
      const r = assess(asset, niche, today, d);
      if (TIERS.indexOf(r.tier) >= 2) return { date: fmtDate(addDays(parseDate(today || new Date()), d)), tier: r.tier, already: false };
    }
    return null;
  }

  // Probability curve for charts: cumulative P(fail) from today over `days`, as-is vs after PM
  function curve(asset, niche, today, days, step) {
    const type = ASSET_TYPES[asset.type];
    const base = assess(asset, niche, today, 0);
    const restored = Object.assign({}, asset, { lastPM: fmtDate(parseDate(today || new Date())), vibration: '', tempDelta: '' });
    const after = assess(restored, niche, today, 0);
    const pts = [];
    for (let d = 0; d <= days; d += (step || 7)) {
      const dt = d * base.hpd;
      pts.push({
        d,
        asIs: condPF(base.ageHours, dt, type.beta, type.eta, base.multiplier),
        afterPM: condPF(base.ageHours, dt, type.beta, type.eta, after.multiplier)
      });
    }
    return pts;
  }

  // Maintenance calendar: PM occurrences plus risk-driven actions within `days`
  function schedule(assets, niche, today, days) {
    const t0 = parseDate(today || new Date());
    const end = addDays(t0, days || 90);
    const out = [];
    for (const a of assets) {
      const r = assess(a, niche, today, 0);
      const interval = r.interval;
      if (r.tier !== 'Low' || r.overdue) {
        out.push({ date: r.actionDate, assetId: a.id, name: a.name, kind: r.overdue && r.tier === 'Low' ? 'Overdue PM' : r.tier + ' risk action', tier: r.tier, action: r.action });
      }
      let next = parseDate(r.pmDue);
      if (next < t0) next = addDays(t0, interval);           // overdue PM handled above; resume cycle
      else if (r.tier !== 'Low' && fmtDate(next) === r.actionDate) next = addDays(next, interval);
      while (next <= end) {
        out.push({ date: fmtDate(next), assetId: a.id, name: a.name, kind: 'Planned PM', tier: 'Low', action: ASSET_TYPES[a.type].action });
        next = addDays(next, interval);
      }
    }
    return out.sort((x, y) => x.date.localeCompare(y.date) || TIERS.indexOf(y.tier) - TIERS.indexOf(x.tier));
  }

  function alerts(assets, niche, today, minTier) {
    const min = TIERS.indexOf(minTier || 'High');
    const list = [];
    for (const a of assets) {
      const r = assess(a, niche, today, 0);
      const why = r.drivers.map(d => d.k).concat(r.overrides).join('; ') || 'Age-related wear-out';
      if (TIERS.indexOf(r.tier) >= min) {
        list.push({ level: r.tier, assetId: a.id, title: r.tier + ' risk: ' + a.name, body: (r.p * 100).toFixed(1) + '% chance of failure in the next ' + HORIZON_DAYS + ' days (score ' + r.score + '/25). Why: ' + why + '. Act by ' + r.actionDate + ': ' + r.action + '.' });
      } else if (r.overdue && min <= 2) {
        list.push({ level: 'Medium', assetId: a.id, title: 'Overdue PM: ' + a.name, body: 'Preventive maintenance was due ' + r.pmDue + '. Overdue maintenance raises the failure hazard ×' + r.multiplier + '.' });
      }
    }
    return list.sort((x, y) => TIERS.indexOf(y.level) - TIERS.indexOf(x.level));
  }

  // ---------- streaming condition monitoring ----------
  // Thresholds the trend is projected towards (P-F interval: time from detectable change to failure)
  const STREAM_LIMITS = {
    vibration: [{ v: 2.8, label: 'ISO zone C' }, { v: 4.5, label: 'ISO zone D' }],
    temp:      [{ v: 4,   label: 'probable deficiency (ΔT 4 °C)' }, { v: 15, label: 'major deficiency (ΔT 15 °C)' }]
  };

  function meanSd(xs) {
    const n = xs.length; if (!n) return { mu: 0, sd: 0 };
    const mu = xs.reduce((s, x) => s + x, 0) / n;
    const sd = Math.sqrt(xs.reduce((s, x) => s + (x - mu) ** 2, 0) / Math.max(1, n - 1));
    return { mu, sd };
  }

  // Least-squares line through the last `win` points: slope per hour and R²
  function trend(points, win) {
    const p = points.slice(-(win || 48));
    const n = p.length; if (n < 6) return { slope: 0, r2: 0, n };
    const mx = p.reduce((s, q) => s + q.t, 0) / n, my = p.reduce((s, q) => s + q.v, 0) / n;
    let sxy = 0, sxx = 0, syy = 0;
    for (const q of p) { sxy += (q.t - mx) * (q.v - my); sxx += (q.t - mx) ** 2; syy += (q.v - my) ** 2; }
    const slope = sxx ? sxy / sxx : 0;
    const r2 = sxx && syy ? (sxy * sxy) / (sxx * syy) : 0;
    return { slope, r2, n, intercept: my - slope * mx };
  }

  /*
   * analyzeStream: EWMA control chart (Roberts, 1959) + Shewhart spikes (3.5 sigma above the smoothed level) + trend projection.
   * points: [{t: hours, v: value}] in time order. Baseline = first `base` points.
   */
  function analyzeStream(points, metric, opts) {
    const o = Object.assign({ lambda: 0.2, L: 3, K: 3.5, base: 48, win: 48 }, opts || {});
    const pts = points.filter(p => p && isFinite(p.v));
    if (!pts.length) return null;
    const baseline = meanSd(pts.slice(0, Math.min(o.base, pts.length)).map(p => p.v));
    const sd = Math.max(baseline.sd, 1e-6);
    const sz = sd * Math.sqrt(o.lambda / (2 - o.lambda));
    let z = baseline.mu;
    const ew = [], anomalies = [];
    pts.forEach((p, i) => {
      const prev = z;
      z = o.lambda * p.v + (1 - o.lambda) * z;
      ew.push(z);
      const shewhart = i >= o.base && p.v - prev > o.K * sd;   // sudden jump above the smoothed level
      const shift = i >= o.base && z - baseline.mu > o.L * sz;
      if (shewhart || shift) anomalies.push({ i, t: p.t, kind: shewhart ? 'spike' : 'shift' });
    });
    const tr = trend(pts, o.win);
    const last = pts[pts.length - 1], cur = ew[ew.length - 1];
    const limits = (STREAM_LIMITS[metric] || []).map(l => {
      let eta = null;
      if (cur >= l.v) eta = 0;
      else if (tr.slope > 0 && tr.r2 >= 0.3) eta = (l.v - cur) / tr.slope;
      return { label: l.label, value: l.v, etaHours: eta === null ? null : Math.round(eta) };
    });
    const lastAnom = anomalies.length ? anomalies[anomalies.length - 1] : null;
    return {
      n: pts.length, last: last.v, lastT: last.t, smoothed: +cur.toFixed(2), ewma: ew,
      baseline: { mu: +baseline.mu.toFixed(3), sd: +baseline.sd.toFixed(3) },
      ucl: +(baseline.mu + o.L * sz).toFixed(3),
      anomalies, anomalyNow: !!(lastAnom && lastAnom.i === pts.length - 1), lastAnomaly: lastAnom,
      slopePerDay: +(tr.slope * 24).toFixed(3), r2: +tr.r2.toFixed(2),
      direction: tr.r2 < 0.3 || Math.abs(tr.slope * 24) < 0.02 ? 'stable' : tr.slope > 0 ? 'rising' : 'falling',
      limits
    };
  }

  function clamp(x, a, b) { return Math.min(b, Math.max(a, x)); }

  const api = { HORIZON_DAYS, ASSET_TYPES, NICHES, TIERS, STREAM_LIMITS, analyzeStream, trend, assess, forecastEscalation, curve, schedule, alerts,
    vibrationZone, thermalBand, condPF, likelihoodLevel, tierFor, parseDate, fmtDate, addDays, daysBetween };
  root.PMEngine = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
