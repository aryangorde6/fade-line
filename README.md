# Fade Line

A live brake-heat budget and safe speed for every heavy truck on a ghat descent, computed on [Condense](https://www.condense.io) from the AIS-140 GPS tracker the truck already carries.

Built for Configure 2026 (team CFG-T8UB). Work in progress: this README is filled in as the build goes.

## Status

- [x] Brake model (GSRS, two published calibrations) with oracle tests
- [x] AIS-140 `$,NRM` sentence parser and formatter with tests
- [x] Corridor profile: Mumbai-Pune Expressway descent past the Adoshi tunnel (12.7 km, 494 m drop; `tools/build-corridor.js`)
- [x] Truck simulator v1 and Kafka producer (`MODE=sim`): three demo trucks from `config/demo.json`, an ignition-off event packet, GPS loss in the tunnel
- [x] Parser stage: raw sentences to typed events keyed by IMEI, bad rows to the dead-letter topic (`MODE=parser`)
- [ ] Condense apps: sim, parser, zone, twin, rules, out (one image, `MODE` switch)
- [x] Zone stage (`MODE=zone`: chainage and zone on the corridor) and brake twin (`MODE=twin`: four temperature tracks per truck, projection to the bottom, fade point, advisory speed; rebuilt by replay on restart)
- [x] Rules stage (`MODE=rules`: ENGINE_OFF, FADE_RISK, OVERSPEED from `config/rules.json`, overridable per deployment with `RULES_JSON`; deterministic episode IDs)
- [x] Output stage (`MODE=out`: topics to the backend) and backend (`MODE=web`: `/ingest` behind a bearer token, live `/stream` over Server-Sent Events, a pipe-check page)
- [x] Fleet desk screen (`/`): side view of the descent with each truck, its heat band and the selected truck's fade line; trucks ranked by risk; RED, engine-off and overspeed cards with call scripts; brake band now and at the bottom; advisory speed. Pipe check at `/pipe.html`
- [x] Police route: the rules stage sends HOT_TRUCK_INBOUND (a truck still RED, or with its engine off, about 10 minutes from the bottom) to its own topic, `alerts.police.v1`; a second output deployment (`OUT_TOPICS=policeAlerts`) feeds the traffic-post view at `/police.html` (live ETA to the bottom, what to do). Fleet cards show when the traffic post has been alerted
- [x] Recorded run: `tools/record-run.js` saves what `/stream` sent during a pipeline run to `public/recorded/run.json`; the screen plays it back at `/?replay`, labelled with where the data came from (no recording committed yet)

## Run the tests

Needs Node.js 20 or newer.

```bash
npm install
npm test
```

## Run the simulator against Kafka

```bash
cp .env.example .env   # then fill in the Kafka values
node tools/create-topics.js
SPEEDUP=10 MODE=sim node src/app.js   # terminal 1: the three demo trucks, 10x
MODE=parser node src/app.js           # terminal 2: typed events and DLQ
```

## Backend (Cloud Run)

```bash
openssl rand -hex 32               # put it in .env as INGEST_TOKEN
GCLOUD=gcloud deploy/cloudrun.sh   # prints the URL: put it in .env as INGEST_URL
MODE=out node src/app.js           # terminal 3: forwards the topics to the backend
```

The token is stored in Secret Manager, the service runs as its own service account with no project roles, on one instance (state is in memory). Open the printed URL to watch records arrive. `node tools/push-sim.js` skips Kafka and Condense and posts simulated packets straight to the backend: a check of the backend and page only, not the pipeline.

## Recorded run

While the pipeline plays the demo, record what the backend streams, so the screen can replay it when the pipeline is idle:

```bash
node tools/record-run.js --source "Condense pipeline"   # stops 60 s after the last record
```

It writes `public/recorded/run.json` (one record per line, with its arrival time); redeploy the backend to serve it. Both screens then offer "Watch a recorded run" (`/?replay`, `/police.html?replay`) and shows the `--source` text and the capture time in the header.

## Physics

Brake temperature follows the Grade Severity Rating System:

```
T = T0 + (T_ambient - T0 + K2 * HPB) * (1 - exp(-K1 * t))
```

under two calibrations, shown side by side:

| | K1 (1/h) | K2 (°F/hp) | Drag (lb) | Source |
|---|---|---|---|---|
| Conservative | 1.23 + 0.0256 V | 1 / (0.100 + 0.00208 V) | 450 + 17.25 V | FHWA-RD-79-116 (1980) |
| Optimistic | 1.5 (1.1852 + 0.0331 V) | 1 / (0.1602 + 0.0078 V) | 459.35 + 0.132 V² | MPC-23-496 (2023), eqs 15-23 |

V in mph. One emergency stop's heat, TE = 3.11e-7 W V², is added to every peak. GREEN: both calibrations stay under 500 °F. AMBER: only the conservative one crosses. RED: both cross. The band is the gap between two calibrations, not a confidence interval.

## Data

`data/corridor.json` is built by `node tools/build-corridor.js` from the cached raw responses in `data/raw/` (`--fetch` downloads them again): road geometry © OpenStreetMap contributors (ODbL) via the OSRM demo server, elevations from SRTM 30 m via OpenTopoData. The profile is fitted downhill-only (which masks the Adoshi tunnel, where the terrain model shows the hill above the road) and smoothed over 500 m.

## Configuration

Copy `.env.example` to `.env` and fill it in. Never commit `.env`. Every Kafka topic and consumer group starts with `TOPIC_PREFIX`.

| Variable | Used by | What |
|---|---|---|
| `KAFKA_BROKERS`, `KAFKA_USERNAME`, `KAFKA_PASSWORD`, `KAFKA_SASL_MECHANISM`, `KAFKA_SSL` | sim, parser, out | the shared Kafka |
| `TOPIC_PREFIX` | sim, parser, out | team prefix for topics and consumer groups |
| `MODE` | all | `sim`, `parser`, `zone`, `twin`, `rules`, `out` or `web` |
| `INGEST_URL`, `INGEST_TOKEN` | out, web | backend URL and the shared bearer token (32+ characters) |
| `RULES_JSON` | rules | the whole rules object, replacing `config/rules.json` without a rebuild |
| `OUT_TOPICS`, `OUT_GROUP` | out | which topics to forward (default all four) and the consumer group suffix; the police route runs as a second deployment with `OUT_TOPICS=policeAlerts` and `OUT_GROUP=police-out-cg` |
| `SIM_PLAN_JSON`, `SIM_LOOP`, `SPEEDUP` | sim | the run (replaces `config/demo.json`), repeat it, play faster |
| `PORT` | web | set by Cloud Run |

## Licence

MIT. See `LICENSE`.
