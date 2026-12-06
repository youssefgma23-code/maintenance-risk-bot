#!/usr/bin/env node
/*
 * Maintenance Risk Bot - ingest server (zero dependencies, Node 18+)
 *
 * Devices, gateways or a PLC/SCADA export POST readings here. The server keeps a rolling
 * history per asset, runs the same engine as the web app (EWMA anomaly detection,
 * trend projection, Weibull risk) and pushes alerts to a webhook (Slack, Teams, Discord, n8n...).
 *
 *   node server/ingest-server.js [--assets server/assets.example.json] [--simulate]
 *
 * Env: PORT (default 8787), ALERT_WEBHOOK_URL (optional), MIN_TIER (default High)
 *
 * POST /readings   {"asset":"CH-01 Main chiller","vibration":3.6,"temp":2.1,"ts":"2026-12-06T10:00:00Z"}
 *                  (or an array of those; ts optional, defaults to now; temp = rise above normal, °C)
 * GET  /status     risk, trend and outlook for every asset
 * GET  /alerts     the last 100 alerts
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const E = require('../engine.js');

const args = process.argv.slice(2);
const argVal = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const PORT = Number(process.env.PORT) || 8787;
const WEBHOOK = process.env.ALERT_WEBHOOK_URL || '';
const MIN_TIER = process.env.MIN_TIER || 'High';
const cfgPath = path.resolve(argVal('--assets') || path.join(__dirname, 'assets.example.json'));
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const niche = cfg.niche || 'hospital';
const assets = cfg.assets.map((a, i) => ({ id: String(a.id || i + 1), ...a }));
const streams = Object.fromEntries(assets.map(a => [a.id, []]));
const lastTier = {}, lastAnom = {};
const alertLog = [];
const MAX_POINTS = 24 * 14;
const today = () => E.fmtDate(new Date());

function findAsset(key) {
  const k = String(key || '').toLowerCase();
  return assets.find(a => a.id.toLowerCase() === k || a.name.toLowerCase() === k);
}

function analyze(a) {
  const st = streams[a.id];
  const rot = E.ASSET_TYPES[a.type].rot;
  return {
    vibration: rot ? E.analyzeStream(st.filter(p => p.v != null).map(p => ({ t: p.t, v: p.v })), 'vibration') : null,
    temp: E.analyzeStream(st.filter(p => p.c != null).map(p => ({ t: p.t, v: p.c })), 'temp')
  };
}

async function raise(level, title, body) {
  const alert = { at: new Date().toISOString(), level, title, body };
  alertLog.unshift(alert); alertLog.length = Math.min(alertLog.length, 100);
  console.log(`[${alert.at}] ${level.toUpperCase()} ${title} - ${body}`);
  if (!WEBHOOK || E.TIERS.indexOf(level) < E.TIERS.indexOf(MIN_TIER)) return;
  try {
    await fetch(WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `*${level}*: ${title}\n${body}` }) });
  } catch (err) { console.error('Webhook failed:', err.message); }
}

function ingest(r) {
  const a = findAsset(r.asset);
  if (!a) return { ok: false, error: 'Unknown asset: ' + r.asset };
  const ts = r.ts ? Date.parse(r.ts) : Date.now();
  if (!isFinite(ts)) return { ok: false, error: 'Bad timestamp' };
  const v = r.vibration == null || r.vibration === '' ? null : Number(r.vibration);
  const c = r.temp == null || r.temp === '' ? null : Number(r.temp);
  if ((v !== null && !(v >= 0 && v < 50)) || (c !== null && !(c >= 0 && c < 200))) return { ok: false, error: 'Value out of range' };
  const st = streams[a.id];
  if (!a._t0) a._t0 = ts;
  const t = (ts - a._t0) / 3600e3;                     // hours since first reading
  if (st.length) a.hours = (Number(a.hours) || 0) + Math.max(0, t - st[st.length - 1].t);
  st.push({ t, v, c });
  if (st.length > MAX_POINTS) st.shift();

  const z = analyze(a);
  if (z.vibration) a.vibration = +z.vibration.smoothed.toFixed(1);
  if (z.temp) a.tempDelta = +Math.max(0, z.temp.smoothed).toFixed(1);
  const risk = E.assess(a, niche, today());

  const anomalyNow = (z.vibration && z.vibration.anomalyNow) || (z.temp && z.temp.anomalyNow);
  if (anomalyNow && !lastAnom[a.id]) raise('Medium', 'Anomaly on ' + a.name,
    z.vibration && z.vibration.anomalyNow ? `Vibration ${v} mm/s vs baseline ${z.vibration.baseline.mu}` : `Temperature rise ${c} °C vs baseline ${z.temp.baseline.mu}`);
  lastAnom[a.id] = anomalyNow;
  const prev = lastTier[a.id];
  if (prev && E.TIERS.indexOf(risk.tier) > E.TIERS.indexOf(prev)) {
    raise(risk.tier, `${a.name} escalated ${prev} → ${risk.tier}`,
      `${(risk.p * 100).toFixed(1)}% chance of failure in 90 days. ${risk.overrides.length ? risk.overrides.join('; ') + '. ' : ''}Act by ${risk.actionDate}: ${risk.action}.`);
  }
  lastTier[a.id] = risk.tier;
  return { ok: true, asset: a.name, tier: risk.tier, p90: +risk.p.toFixed(4) };
}

function status() {
  return assets.map(a => {
    const r = E.assess(a, niche, today()), z = analyze(a);
    const lim = [].concat(z.vibration ? z.vibration.limits : [], z.temp ? z.temp.limits : []);
    const next = lim.filter(l => l.etaHours > 0).sort((x, y) => x.etaHours - y.etaHours)[0] || null;
    return { asset: a.name, type: r.typeName, tier: r.tier, score: r.score, p90: +r.p.toFixed(4), actionDate: r.actionDate,
      action: r.action, readings: streams[a.id].length,
      vibration: z.vibration && { smoothed: z.vibration.smoothed, trendPerDay: z.vibration.slopePerDay, direction: z.vibration.direction },
      temp: z.temp && { smoothed: z.temp.smoothed, trendPerDay: z.temp.slopePerDay, direction: z.temp.direction },
      nextLimit: next };
  }).sort((x, y) => y.score - x.score);
}

const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj, null, 2)); };

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/status') return send(res, 200, { niche, assets: status() });
  if (req.method === 'GET' && req.url === '/alerts') return send(res, 200, alertLog);
  if (req.method === 'POST' && req.url === '/readings') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        const out = (Array.isArray(data) ? data : [data]).map(ingest);
        send(res, out.every(o => o.ok) ? 200 : 207, out);
      } catch (e) { send(res, 400, { ok: false, error: 'Body must be JSON' }); }
    });
    return;
  }
  send(res, 404, { error: 'Use POST /readings, GET /status or GET /alerts' });
});

server.listen(PORT, () => {
  console.log(`Maintenance Risk Bot ingest server on http://localhost:${PORT} · ${assets.length} assets · ${E.NICHES[niche].name}`);
  assets.forEach(a => { lastTier[a.id] = E.assess(a, niche, today()).tier; });
  if (args.includes('--simulate')) simulate();
});

// Demo device: one reading per asset per second, each second = 1 simulated hour.
// The first rotating asset develops bearing wear.
function simulate() {
  let h = 0, s = 7;
  const rnd = () => (s = s * 16807 % 2147483647) / 2147483647 - 0.5;
  const wear = assets.find(a => E.ASSET_TYPES[a.type].rot);
  const start = Date.now();
  console.log('Simulating sensors' + (wear ? `; ${wear.name} will develop bearing wear` : ''));
  setInterval(() => {
    h++;
    const ts = new Date(start + h * 3600e3).toISOString();
    for (const a of assets) {
      const drift = a === wear && h > 48 ? 2 * ((h - 48) / 200) ** 2 : 0;
      ingest({ asset: a.id, ts,
        vibration: E.ASSET_TYPES[a.type].rot ? +(1.1 + drift + rnd() * 0.2).toFixed(2) : null,
        temp: +(1.5 + drift + rnd()).toFixed(1) });
    }
  }, 1000);
}
