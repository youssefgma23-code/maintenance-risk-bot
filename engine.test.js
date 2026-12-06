// Run with: node engine.test.js
const E = require('./engine.js');
const assert = require('assert');
let passed = 0;
const t = (name, fn) => { fn(); passed++; console.log('ok -', name); };
const today = '2026-12-06';

t('Weibull conditional probability matches closed form', () => {
  // beta=1 (exponential): P = 1 - exp(-dt/eta), independent of age
  const p = E.condPF(10000, 1000, 1, 10000, 1);
  assert(Math.abs(p - (1 - Math.exp(-0.1))) < 1e-12);
  assert(Math.abs(E.condPF(0, 1000, 1, 10000, 1) - p) < 1e-12);
});

t('Wear-out (beta>1): older asset has higher conditional risk', () => {
  assert(E.condPF(40000, 2000, 2, 50000, 1) > E.condPF(5000, 2000, 2, 50000, 1));
});

t('ISO 20816-3 zone boundaries (group 2, rigid)', () => {
  assert.strictEqual(E.vibrationZone(1.4).zone, 'A');
  assert.strictEqual(E.vibrationZone(2.0).zone, 'B');
  assert.strictEqual(E.vibrationZone(4.5).zone, 'C');
  assert.strictEqual(E.vibrationZone(7.1).zone, 'D');
  assert.strictEqual(E.vibrationZone(''), null);
});

t('Healthy new asset scores Low', () => {
  const r = E.assess({ id: 1, name: 'P1', type: 'pump', hours: 2000, hpd: 16, lastPM: '2026-11-20', failures12m: 0, vibration: 1.1 }, 'office', today);
  assert.strictEqual(r.tier, 'Low');
  assert(r.p < 0.05);
});

t('Zone D vibration forces at least High', () => {
  const r = E.assess({ id: 2, name: 'P2', type: 'pump', hours: 2000, hpd: 16, lastPM: '2026-11-20', vibration: 8 }, 'office', today);
  assert(['High', 'Critical'].includes(r.tier));
});

t('Redundancy lowers consequence by one', () => {
  const a = { id: 3, name: 'G', type: 'generator', hours: 60000, hpd: 24, lastPM: '2026-11-01' };
  assert.strictEqual(E.assess(a, 'hospital', today).C, 5);
  assert.strictEqual(E.assess({ ...a, redundant: true }, 'hospital', today).C, 4);
});

t('Same asset is riskier in a hospital than an office', () => {
  const a = { id: 4, name: 'CH', type: 'chiller', hours: 60000, hpd: 14, lastPM: '2026-08-01', failures12m: 1 };
  assert(E.assess(a, 'hospital', today).score > E.assess(a, 'office', today).score);
});

t('Overdue PM increases probability and is flagged', () => {
  const base = { id: 5, name: 'AHU', type: 'ahu', hours: 30000, hpd: 18 };
  const fresh = E.assess({ ...base, lastPM: '2026-11-30' }, 'office', today);
  const late = E.assess({ ...base, lastPM: '2026-03-01' }, 'office', today);
  assert(late.p > fresh.p && late.overdue && !fresh.overdue);
});

t('Action date is never in the past and never after PM due', () => {
  const r = E.assess({ id: 6, name: 'X', type: 'boiler', hours: 70000, hpd: 14, lastPM: '2025-01-01', failures12m: 2 }, 'hotel', today);
  assert(r.actionDate >= today);
  const r2 = E.assess({ id: 7, name: 'Y', type: 'boiler', hours: 1000, hpd: 14, lastPM: '2026-12-01' }, 'hotel', today);
  assert(r2.actionDate <= r2.pmDue);
});

t('Schedule is sorted and within horizon', () => {
  const s = E.schedule([{ id: 8, name: 'L', type: 'elevator', hours: 20000, hpd: 12, lastPM: '2026-11-20' }], 'hotel', today, 90);
  assert(s.length >= 2);
  for (let i = 1; i < s.length; i++) assert(s[i - 1].date <= s[i].date);
  assert(s.every(x => x.date <= E.fmtDate(E.addDays(E.parseDate(today), 90))));
});

t('Forecast finds escalation for a deteriorating asset', () => {
  const f = E.forecastEscalation({ id: 9, name: 'C', type: 'compressor', hours: 38000, hpd: 20, lastPM: '2026-10-01', vibration: 3.2 }, 'manufacturing', today);
  assert(f && f.date >= today);
});

t('Alerts include High/Critical assets with reasons', () => {
  const a = E.alerts([{ id: 10, name: 'UPS-A', type: 'ups', hours: 38000, hpd: 24, lastPM: '2026-02-01', failures12m: 1 }], 'datacenter', today, 'High');
  assert(a.length === 1 && /Why:/.test(a[0].body));
});

// ---------- streaming ----------
const series = (n, f) => Array.from({ length: n }, (_, t) => ({ t, v: f(t) }));
const noise = (s => () => { s = s * 16807 % 2147483647; return (s / 2147483647 - 0.5) * 0.2; })(42);

t('Stable stream: no anomalies, direction stable, no ETA', () => {
  const a = E.analyzeStream(series(120, () => 1.2 + noise()), 'vibration');
  assert.strictEqual(a.anomalies.length, 0);
  assert.strictEqual(a.direction, 'stable');
  assert.strictEqual(a.limits[0].etaHours, null);
});

t('Rising stream: trend detected and time to ISO zone C projected', () => {
  const a = E.analyzeStream(series(120, t => 1.0 + 0.01 * t + noise()), 'vibration');
  assert.strictEqual(a.direction, 'rising');
  assert(Math.abs(a.slopePerDay - 0.24) < 0.03);
  const eta = a.limits[0].etaHours; // (2.8 - ~2.2) / 0.01 ≈ 60 h
  assert(eta > 30 && eta < 90, 'eta ' + eta);
  assert(a.anomalies.some(x => x.kind === 'shift'));
});

t('Single spike is flagged as an anomaly', () => {
  const a = E.analyzeStream(series(80, t => (t === 79 ? 4 : 1.2 + noise())), 'vibration');
  assert(a.anomalyNow && a.lastAnomaly.kind === 'spike');
});

t('Already past a limit gives ETA 0', () => {
  const a = E.analyzeStream(series(40, () => 5 + noise()), 'vibration');
  assert.strictEqual(a.limits[1].etaHours, 0);
});

console.log(`\n${passed} tests passed`);
