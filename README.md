# Fade Line

A live brake-heat budget and safe speed for every heavy truck on a ghat descent, computed on [Condense](https://www.condense.io) from the AIS-140 GPS tracker the truck already carries.

Built for Configure 2026 (team CFG-T8UB). Work in progress: this README is filled in as the build goes.

## Status

- [x] Brake model (GSRS, two published calibrations) with oracle tests
- [x] AIS-140 `$,NRM` sentence parser and formatter with tests
- [x] Corridor profile: Mumbai-Pune Expressway descent past the Adoshi tunnel (12.7 km, 494 m drop; `tools/build-corridor.js`)
- [x] Truck simulator v1 and Kafka producer (`MODE=sim`): three demo trucks from `config/demo.json`, an ignition-off event packet, GPS loss in the tunnel
- [x] Parser stage: raw sentences to typed events keyed by IMEI, bad rows to the dead-letter topic (`MODE=parser`)
- [ ] Condense apps: sim, parser, zone, twin, rules, out (one image, `MODE` switch): 3 applications, 7 deployments, step by step in [`deploy/condense.md`](deploy/condense.md); not deployed yet
- [x] Zone stage (`MODE=zone`: chainage and zone on the corridor) and brake twin (`MODE=twin`: four temperature tracks per truck, projection to the bottom, fade point, advisory speed; rebuilt by replay on restart)
- [x] Rules stage (`MODE=rules`: ENGINE_OFF, FADE_RISK, OVERSPEED from `config/rules.json`, overridable per deployment with `RULES_JSON`; deterministic episode IDs)
- [x] Output stage (`MODE=out`: topics to the backend) and backend (`MODE=web`: `/ingest` behind a bearer token, live `/stream` over Server-Sent Events, a pipe-check page)
- [x] Fleet desk screen (`/`): side view of the descent with each truck, its heat band and the selected truck's fade line; trucks ranked by risk; RED, engine-off and overspeed cards with call scripts; brake band now and at the bottom; advisory speed. Pipe check at `/pipe.html`
- [x] Police route: the rules stage sends HOT_TRUCK_INBOUND (a truck still RED, or with its engine off, about 10 minutes from the bottom) to its own topic, `alerts.police.v1`; a second output deployment (`OUT_TOPICS=policeAlerts`) feeds the traffic-post view at `/police.html` (live ETA to the bottom, what to do). Fleet cards show when the traffic post has been alerted
- [x] Kill test: the twin and rules stages rebuild by replaying their input topic on restart; states carry `twin_run`, and the fleet desk shows "Brake twin restarted … heat carried over" with each truck's temperature before and after. `KILL_TWIN_AT_S` rehearses it without Kafka
- [x] Recorded run: `tools/record-run.js` saves what `/stream` sent during a pipeline run to `public/recorded/run.json`; the screen plays it back at `/?replay`, labelled with where the data came from (no recording committed yet)

## Run the tests

Needs Node.js 20 or newer.

```bash
npm install
npm test
```

## Run on Condense

See [`deploy/condense.md`](deploy/condense.md): which applications to create, their ENVs, the 7 deployments in order, and what to check.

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

## Kill test

The twin and rules stages keep their state in memory and rebuild it on every start by replaying their input topic from the earliest retained record. Episode IDs are deterministic and the backend drops records it has already seen, so a restart neither forgets a truck's brake heat nor repeats a card.

1. Play the demo through the pipeline and open the fleet desk.
2. Mid-descent, stop the twin app, wait about 30 seconds, start it again.
3. Expect: brake states pause while packets keep arriving (`/pipe.html`); the missed fixes then arrive in a burst (the latency figure briefly shows how long the twin was down); the desk shows "Brake twin restarted … heat carried over, not from cold" with each truck's temperature before and after; no card appears twice; `duplicates` in `/health` grows by the replayed records.
4. Restart the rules app the same way: no card repeats.

Rehearse it without Kafka (in-process, not the pipeline):

```bash
KILL_TWIN_AT_S=400 KILL_DOWN_S=60 SPEEDUP=20 INGEST_URL=http://127.0.0.1:8787 node tools/push-sim.js
```

Limit: the sandbox keeps topics for 30 minutes by default (`TOPIC_RETENTION_MS` asks for more when creating them). A truck whose descent began before the oldest retained record restarts as BACKFILLED (assumed to have come down from the top at no less than the posted speed, which errs hot) under a new descent ID, so its open cards would be raised again.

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
| `KAFKA_BROKERS`, `KAFKA_USERNAME`, `KAFKA_PASSWORD`, `KAFKA_SASL_MECHANISM`, `KAFKA_SSL` | sim, parser, zone, twin, rules, out | the shared Kafka |
| `TOPIC_PREFIX` | sim, parser, zone, twin, rules, out | team prefix for every topic, consumer group and client ID |
| `MODE` | all | `sim`, `parser`, `zone`, `twin`, `rules`, `out` or `web` |
| `INGEST_URL`, `INGEST_TOKEN` | out, web | backend URL and the shared bearer token (32+ characters) |
| `RULES_JSON` | rules | the whole rules object, replacing `config/rules.json` without a rebuild |
| `OUT_TOPICS`, `OUT_GROUP` | out | which topics to forward (default all four) and the consumer group suffix; the police route runs as a second deployment with `OUT_TOPICS=policeAlerts` and `OUT_GROUP=police-out-cg` |
| `SIM_PLAN_JSON`, `SIM_LOOP`, `SPEEDUP` | sim | the run (replaces `config/demo.json`), repeat it (otherwise the process idles after one run), play faster |
| `PORT` | web | set by Cloud Run |

## Licences and credits

The code is MIT (see `LICENSE`). Third-party parts keep their own licences:

| What | Where | Licence |
|---|---|---|
| Road geometry © OpenStreetMap contributors, via the OSRM demo server | `data/raw/osrm-route.json` and the derived `data/corridor.json` | [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/): these two files are under the ODbL, not MIT; the screens credit OpenStreetMap |
| Elevations: SRTM 30 m (NASA / USGS), via OpenTopoData | `data/raw/`, `data/corridor.json` | public domain |
| IBM Plex Sans and Mono | `public/fonts/` | SIL Open Font License 1.1 (`public/fonts/OFL-LICENSE.txt`) |
| kafkajs | npm dependency | MIT |
| Brake model equations | `src/physics/gsrs.js` | from FHWA-RD-79-116 (1980, US government work) and MPC-23-496 (2023), cited in Physics |

All trucks, IMEIs, registrations and positions are simulated; no real vehicle or person's data is used.
