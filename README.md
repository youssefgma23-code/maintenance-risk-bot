# Maintenance Risk Bot

AI-assisted predictive maintenance for facilities. The bot continuously gathers equipment data (sensor streams or manual entries), analyzes usage patterns and real-time condition indicators, and alerts the team when maintenance is recommended, before a breakdown happens.

It works across niches, from manufacturing to hospitality. The same analysis engine runs in two places:

- **Web app** (`index.html`): runs entirely in the browser. No server, database or monthly cost, and you can host it free on GitHub Pages. It includes a simulated live sensor feed for demos.
- **Ingest server** (`server/ingest-server.js`): a zero-dependency Node service that real devices or gateways post readings to. It pushes alerts to Slack, Teams or any webhook.

## Features

- **6 facility profiles:** hospital, data center, manufacturing plant, hotel, office building, restaurant / food retail. The same chiller failure scores higher in a hospital than in an office.
- **14 equipment types:** pumps, motors, chillers, AHUs, CRAC units, generators, UPS, transformers, compressors, boilers, cooling towers, elevators, refrigeration, conveyors.
- **Risk score** on a 5×5 likelihood × consequence matrix, with an explanation of every factor that drove it.
- **Maintenance schedule:** risk-driven actions plus recurring preventive maintenance for the next 90 days to 12 months.
- **Alerts:** threshold-based alerts with reasons, and a ready-to-send email digest.
- **Forecast:** the date an asset is projected to reach High risk if nothing is done, and a curve comparing "as is" with "after maintenance".
- **Live condition monitoring:** hourly vibration and temperature streams. Each signal gets an EWMA control chart, anomaly detection against the machine's own baseline, trend regression, and a projected time to the next ISO limit. Risk and alerts update automatically, with a timestamped live alert log.
- **Fault scenarios for demos:** bearing wear, overheating and intermittent faults, so you can watch the bot catch each one.
- **Bring your own readings:** paste CSV rows into the app, or POST JSON to the ingest server.
- **Data:** saved in the browser. Export to JSON or CSV and import JSON.

## The science behind the score

| Step | Method | Reference |
|---|---|---|
| Probability of failure | Weibull reliability, conditional on current age: `P = 1 − exp(−M·[H(t+Δt) − H(t)])`, `H(t) = (t/η)^β` | Standard reliability engineering (Weibull, 1951; Abernethy, *The New Weibull Handbook*) |
| Condition adjustment | Proportional hazards: condition readings multiply the hazard | Cox (1972); Jardine & Tsang, *Maintenance, Replacement and Reliability* |
| Vibration | Severity zones A–D (group 2 machines, rigid foundation: 1.4 / 2.8 / 4.5 mm/s RMS) | ISO 20816-3 |
| Thermal | Temperature-rise bands ≤3 °C / 4–15 °C / >15 °C | NETA MTS thermography guidance |
| Risk ranking | 5×5 likelihood × consequence matrix | ISO 31000 / ISO 55000 asset management practice |
| Anomaly detection | EWMA control chart (λ = 0.2, L = 3) plus spike detection (a reading 3.5σ above the smoothed level) | Roberts (1959); Montgomery, *Introduction to Statistical Quality Control* |
| Early warning | Least-squares trend over the last 48 h, projected to the next ISO / thermal limit (P-F interval) | ISO 17359 condition monitoring; Moubray, *RCM II* |

Hazard multipliers: vibration zone A ×1, B ×1.3, C ×2.5, D ×6. Thermal ×1 / ×1.8 / ×4. Failures in the last 12 months ×1.5 (one) or ×2.5 (two or more). Overdue PM ×(1 + fraction overdue), capped at ×3.

Override rules: vibration in zone D, or a thermal rise above 15 °C, always forces at least **High**.

Response times: **Critical** (score ≥ 20) act within 2 days · **High** (≥ 10) within 7 days · **Medium** (≥ 5) within 30 days · **Low** routine PM.

> **Limits.** The Weibull parameters and multipliers in `engine.js` are indicative defaults for demonstration, not certified data. For production use, calibrate them with manufacturer MTBF data, IEEE 493 (Gold Book), OREDA, or the site's own failure history. Scores support maintenance decisions. They are not guarantees.

## Run it

Open `index.html` in a browser. That's it.

Run the engine tests (Node 18+):

```bash
node engine.test.js
```

## Run the ingest server (real devices)

Requires Node 18+. There's nothing to install.

```bash
# demo: simulated devices, one reading per second = one hour of operation
node server/ingest-server.js --simulate

# your own assets (export JSON from the web app) and Slack/Teams alerts
ALERT_WEBHOOK_URL=https://hooks.slack.com/services/... node server/ingest-server.js --assets my-assets.json
```

Send readings from a device, gateway, PLC export or Node-RED flow:

```bash
curl -X POST localhost:8787/readings -H 'Content-Type: application/json' \
  -d '{"asset":"AC-1","vibration":3.6,"temp":2.1,"ts":"2026-12-06T10:00:00Z"}'
curl localhost:8787/status     # risk, trend and next-limit outlook per asset
curl localhost:8787/alerts     # recent alerts
```

Free hosting options for the server: Render, Fly.io or Railway free tiers, or a Raspberry Pi on site.

## Deploy free on GitHub Pages

1. Create a new public repository and upload all the files.
2. Go to **Settings → Pages**, choose **Deploy from a branch**, select `main` / root, and save.
3. Your app will be live at `https://<your-username>.github.io/<repo-name>/`.

## Project structure

```
index.html       UI: forms, risk matrix, register, schedule, alerts
engine.js        Risk engine (pure functions, usable in browser and Node)
engine.test.js   Unit tests (16)
server/
  ingest-server.js     Device ingest API + webhook alerts (no dependencies)
  assets.example.json  Example asset list
```

## Architecture

```
sensors / gateways / manual entry
        │  JSON over HTTP (or CSV paste)
        ▼
 ingest server ──► engine.js ──► risk, schedule, anomalies, trend ETA
        │                              │
        ▼                              ▼
 webhook alerts (Slack/Teams)     web dashboard
```

## Roadmap

- Email/SMS alerts (EmailJS free tier, SendGrid or Twilio)
- MQTT input (most industrial gateways speak MQTT) and persistent storage (SQLite or Postgres)
- CSV import from CMMS work-order history
- Bayesian update of Weibull parameters from the client's own failures
- Multi-site, multi-user accounts

## License

MIT
