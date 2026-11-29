# Fade Line

> **See where the brakes will fade, while there's still road to stop.**

Fade Line gives every heavy truck on a mountain descent (a *ghat*) a live brake-heat budget and its own safe speed, computed on [Condense](https://www.condense.io) from the AIS-140 GPS tracker the truck already carries. When a truck's brakes are heading for fade, or its driver switches the engine off to coast, the fleet desk gets a card with a call script while there is still road left to stop, and the traffic post at the bottom of the hill is told which hot trucks are coming.

**What is simulated:** the trucks, their loads, their drivers and their trackers (three demo trucks, fake IMEIs and registrations). **What is real:** the AIS-140 `$,NRM` packet format, the road (OpenStreetMap geometry and SRTM elevation of the Mumbai-bound Expressway descent past the Adoshi tunnel) and the physics (the US Federal Highway Administration's published brake-temperature model, under two calibrations).

Built for Configure 2026 by team CFG-T8UB. **Demo video (2:48): https://youtu.be/uGHf_-6FHTI**

## Status

- **Code:** the whole pipeline (simulator, parser, zone, brake twin, rules, two outputs), the backend and the three screens are written and tested (`npm test`: 65 tests).
- **Write-up and declarations:** [`docs/WRITEUP.md`](docs/WRITEUP.md), [`DECLARATIONS.md`](DECLARATIONS.md).
- **Backend and screens:** live at https://fade-line-641776536530.asia-south1.run.app (fleet desk at `/`, traffic post at `/police.html`, roadside sign at `/sign`, pipe check at `/pipe.html`).
- **On Condense:** running. 3 applications (`fadelinesim`, `fadelinetransform`, `fadelineout`) deployed 7 times in the team workspace: simulator, parser, zone, brake twin, rules, fleet desk output, traffic post output. First full run on 29 Nov 2026 at 1:15 PM IST: 346 packets in, 340 events, 6 to the dead-letter topic (the tunnel), 340 brake states, 5 fleet alerts and 4 traffic-post alerts, 689 records accepted by the backend with none rejected. Packet to brake-twin decision: median 7 ms, 95% within 11 ms. A second run passed the kill test (the brake twin's pod replaced mid-descent; 97 replayed states dropped, the same 689 accepted, no card raised twice). The first run is recorded in `public/recorded/run.json` and plays at `/?replay`. The deployment steps are in [`deploy/condense.md`](deploy/condense.md).

## The problem

- On the 6.9 km descent into Pune from the Katraj tunnel to Navale bridge, **115 people died in five years** (257 accidents, 95 of them fatal, to Nov 2025; Pune traffic police via [Punekar News](https://www.punekarnews.in/?p=222141)).
- In November 2022, police found that a truck driver there had **switched off his engine and was coasting downhill in neutral**. 48 vehicles were hit ([ThePrint](https://theprint.in/india/pune-bridge-pile-up-driver-arrested-probe-suggests-he-switched-off-engine-on-slope-leading-to-accident/1228817)).
- On 26 Jul 2025, a container trailer with **failed brakes** hit 20–25 vehicles near the Adoshi tunnel on the Mumbai–Pune Expressway ghat ([Free Press Journal](https://www.freepressjournal.in/mumbai/mumbai-pune-expressway-accident-one-woman-dead-over-18-injured-after-truck-with-failed-brakes-rams-25-vehicles)). Cars can now bypass that ghat on the new Missing Link, but **goods vehicles are still banned from it** ([Free Press Journal](https://www.freepressjournal.in/pune/mumbai-pune-expressway-missing-link-goods-vehicles-to-remain-banned-from-nov-1)), so every truck still takes the descent.
- The fixes so far are static: lower speed limits, rumble strips, signs. A static limit treats a 30 t truck and a 49 t truck the same, but their brakes don't.

## Who it's for

1. **The fleet desk operator.** They can phone a driver in the minutes before the danger point. Fade Line tells them which truck to call and what to say ("Speed 15 pe lao, gear neeche karo." / "Engine chalu karo, gear mein daalo.").
2. **The driver,** through that call.
3. **The traffic post at the foot of the descent** (a proposed pilot; it would need a data-sharing agreement with fleets): a "hot truck inbound" screen with each truck's live ETA and what to do.

## What it does

- **A brake budget per truck.** Every tracker fix updates the truck's brake temperature along the descent with the FHWA Grade Severity Rating System under **two published calibrations** (FHWA 1980, conservative; MPC-23-496 2023, optimistic) and projects it to the bottom. The screen shows a traffic light (● GREEN: both stay under 500 °F; ▲ AMBER: only the conservative one crosses; ■ RED: both cross) and an **advisory speed** for the rest of the hill, from the conservative calibration.
- **The fade line.** On the road's side view, a marker shows where this truck's brakes would pass 500 °F if it held its speed, and a dashed marker shows the same if it coasted with the engine off.
- **Engine-off detection** from the tracker's ignition-off event packet and from any packet with ignition off at 15 km/h or more on the descent, including late history packets after a GPS gap, with their true event time.
- **Two routes.** Fleet alerts (FADE_RISK, ENGINE_OFF, OVERSPEED) go to the fleet desk; a truck still RED or coasting about 10 minutes from the bottom raises HOT_TRUCK_INBOUND on its own topic and output, for the traffic post.
- **Policy is configuration.** The twin emits numbers only. Every threshold lives in `config/rules.json`, and a Condense deployment can replace it with the `RULES_JSON` variable without a rebuild.

**The moment to watch:** at the posted 40 km/h, the 30 t truck stays GREEN while a legally loaded 49 t five-axle tractor-semi-trailer turns RED under both calibrations. No speed sign can tell them apart.

### The demo run, in numbers

Three trucks start down the 12.7 km, 494 m descent 30 s apart, all at 40 km/h. Computed by the same code that runs on Condense (the end-to-end test in `test/scenario.test.js` checks the story):

| Truck | Mass | Projected peak, optimistic–conservative | Light | Advisory | What the pipeline raises |
|---|---|---|---|---|---|
| A | 30 t | 326–421 °F | GREEN | 40 km/h | nothing |
| B | 49 t | 525–743 °F, fade from km 6.3 (conservative) | RED | 15 km/h | FADE_RISK at its 2nd fix (km 0.1), OVERSPEED after 20 s, HOT_TRUCK_INBOUND at km 6.1 (~10 min out); all three clear as it reaches the end (km 12.6) |
| C | 40 t | 430–588 °F, then 484–673 °F after the engine goes off | AMBER | 20, then 10 km/h | ENGINE_OFF at km 1.0 (17 min from the bottom), HOT_TRUCK_INBOUND at km 6.1 |

In the Adoshi tunnel (km 5.8–6.1) the trackers lose GPS; those 6 packets go to the dead-letter topic and the twin bridges the gap. The twin takes about 0.2 ms per fix.

## Judge path

1. Open the live fleet desk: https://fade-line-641776536530.asia-south1.run.app. When the pipeline is idle and a recorded run is on the server, **Watch a recorded run** plays it, labelled with where and when it was recorded.
2. Open the traffic post: https://fade-line-641776536530.asia-south1.run.app/police.html, and the roadside sign it would drive: https://fade-line-641776536530.asia-south1.run.app/sign (proposed pilot).
3. The Condense pipeline: [`deploy/condense.md`](deploy/condense.md) lists every application and deployment with its settings.
4. Run the tests: `npm install && npm test`.
5. Reproduce the demo: [Reproduce it](#reproduce-it).

## Architecture

```mermaid
flowchart LR
  subgraph CONDENSE["Condense workspace · shared Kafka, every topic and group prefixed aryan-gorde_"]
    SIM["AIS-140 truck simulator<br/>Input connector app"]
    PARSER["Parser<br/>Transform app"]
    ZONE["Zone<br/>Transform app"]
    TWIN["Brake twin<br/>Transform app, stateful"]
    RULES["Rules<br/>Transform app, policy from RULES_JSON"]
    FOUT["Fleet desk output<br/>Output connector app"]
    POUT["Traffic post output<br/>Output connector app"]
    DLQ[("dlq.v1")]
  end
  BACK["Backend on Google Cloud Run<br/>POST /ingest with a bearer token<br/>GET /stream as Server-Sent Events"]
  DESK["Fleet desk"]
  TPOST["Traffic post"]
  SIM -->|ais140.raw.v1| PARSER
  PARSER -->|events.v1| ZONE
  PARSER -.->|bad rows| DLQ
  ZONE -->|zoned.v1| TWIN
  TWIN -->|brake.state.v1| RULES
  RULES -->|alerts.fleet.v1| FOUT
  RULES -->|alerts.police.v1| POUT
  PARSER -->|events.v1| FOUT
  TWIN -->|brake.state.v1| FOUT
  FOUT -->|HTTPS| BACK
  POUT -->|HTTPS| BACK
  BACK -->|SSE| DESK
  BACK -->|SSE| TPOST
```

One image, one `MODE` switch: the simulator, the four transforms and the two outputs are 7 deployments of 3 Condense applications built from this repository. Topics, record fields and design choices: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## How Condense does the work

| Deployment | Condense type | What it does |
|---|---|---|
| AIS-140 truck simulator | Input connector (custom app) | Plays the demo trucks and produces raw `$,NRM` sentences, keyed by IMEI |
| Parser | Transform (custom app) | Checks the checksum, types each packet; unparseable rows, bad checksums, packets without a GPS fix and timestamps in the future or over 24 h old go to the dead-letter topic |
| Zone | Transform (custom app) | Snaps each fix to the corridor: chainage, zone (descent, bottom) or why it is off the corridor |
| Brake twin | Transform (custom app, stateful) | The GSRS fold per truck in event-time order: four temperature tracks (two calibrations, engine braking and if-coasting), projection to the bottom, fade point, advisory speed, ETAs |
| Rules | Transform (custom app) | Every decision: FADE_RISK, ENGINE_OFF, OVERSPEED for the fleet (fire on the descent, may clear at the bottom); HOT_TRUCK_INBOUND for the traffic post; deterministic episode IDs |
| Fleet desk output | Output connector (custom app) | Events, brake states and fleet alerts to the backend |
| Traffic post output | Output connector (custom app) | Police alerts to the backend |

7 of the workspace's 10 connector slots; no Library connectors.

## Correctness and the kill test

Two partitions per topic (the sandbox's rule), every record keyed by IMEI, so each truck stays in order. Delivery is at least once: offsets are committed only after the results are sent, duplicates are dropped by frame (twin) and by episode ID (backend), and a late packet never moves a truck backwards or changes its heat.

The twin and rules stages keep their state in memory and rebuild it on every start by replaying their input topic from the earliest retained record. Episode IDs are deterministic and the backend drops records it has already seen, so a restart neither forgets a truck's brake heat nor repeats a card.

1. Play the demo through the pipeline and open the fleet desk.
2. Mid-descent, stop the Brake twin deployment, wait about 30 seconds, start it again.
3. Expect: brake states pause while packets keep arriving (`/pipe.html`); the missed fixes then arrive in a burst; the desk shows "Brake twin restarted … heat carried over, not from cold" with each truck's temperature before and after; no card appears twice; `duplicates` in `/health` grows by the replayed records.
4. Restart the Rules deployment the same way: no card repeats.

Rehearse it without Kafka (in-process, not the pipeline):

```bash
KILL_TWIN_AT_S=400 KILL_DOWN_S=60 SPEEDUP=20 INGEST_URL=http://127.0.0.1:8787 node tools/push-sim.js
```

## Reproduce it

**Dependencies:** Node.js 20 or newer (built on 22), one npm dependency (`kafkajs`); a Kafka cluster with SASL (the hackathon's shared Condense Kafka); a Condense workspace for the pipeline; a Google Cloud project for the backend (or run it locally with `MODE=web`).

```bash
git clone https://github.com/aryangorde6/fade-line.git
cd fade-line
npm install
npm test
cp .env.example .env   # then fill in the values (never commit .env)
```

**Configuration** (names only):

| Variable | Used by | What |
|---|---|---|
| `KAFKA_BROKERS`, `KAFKA_USERNAME`, `KAFKA_PASSWORD`, `KAFKA_SASL_MECHANISM`, `KAFKA_SSL` | sim, parser, zone, twin, rules, out | the shared Kafka |
| `TOPIC_PREFIX` | sim, parser, zone, twin, rules, out | team prefix for every topic, consumer group and client ID |
| `MODE` | all | `sim`, `parser`, `zone`, `twin`, `rules`, `out` or `web` |
| `INGEST_URL`, `INGEST_TOKEN` | out, web | backend URL and the shared bearer token (32+ characters) |
| `RULES_JSON` | rules | the whole rules object, replacing `config/rules.json` without a rebuild |
| `OUT_TOPICS`, `OUT_GROUP` | out | which topics to forward (default all four) and the consumer group suffix |
| `SIM_PLAN_JSON`, `SIM_LOOP`, `SPEEDUP` | sim | the run (replaces `config/demo.json`), repeat it (otherwise the process idles after one run), play faster |
| `PORT` | web | set by Cloud Run |

**The data generator.** `MODE=sim` plays the run in `config/demo.json` down the corridor in `data/corridor.json`: trucks A, B and C (`data/fleet.json`) 30 s apart at 40 km/h, one AIS-140 `$,NRM` sentence per truck every 10 s. Truck C's ignition goes off at km 1, with an ignition-off event packet at that moment and then packets with ignition 0. In the Adoshi tunnel the trackers send packets without a GPS fix. With `SPEEDUP` above 1 the run plays faster and is dated back, so no packet is stamped ahead of the clock.

**Run the pipeline on Condense:** follow [`deploy/condense.md`](deploy/condense.md).

**Run the same pipeline on your machine** against the Kafka in `.env`, one terminal each. On the hackathon sandbox the Kafka login can't create topics: create the 7 in the Kafka dashboard instead (Topics → Bulk create, 2 partitions, replication factor 1) and skip the first line.

```bash
node tools/create-topics.js                         # the 7 topics, 2 partitions each
MODE=parser node src/app.js
MODE=zone node src/app.js
MODE=twin node src/app.js
MODE=rules node src/app.js
MODE=out node src/app.js                            # needs INGEST_URL and INGEST_TOKEN
SPEEDUP=10 MODE=sim node src/app.js                 # the three demo trucks at 10x
```

**The backend** (Cloud Run): `openssl rand -hex 32` for `INGEST_TOKEN`, then `GCLOUD=gcloud deploy/cloudrun.sh` (prints the URL for `INGEST_URL`). The token is kept in Secret Manager; the service runs as its own service account with no project roles, on one instance (state is in memory). Locally: `MODE=web node src/app.js` on port 8787.

`node tools/push-sim.js` runs the same stages in-process and posts the results straight to a backend: a check of the backend and screens only, **not the pipeline**.

## Recorded run

While the pipeline plays the demo, record what the backend streams, so the screens can replay it when the pipeline is idle:

```bash
node tools/record-run.js --source "Condense pipeline"   # stops 60 s after the last record
```

It writes `public/recorded/run.json` (one record per line, with its arrival time); redeploy the backend to serve it. Both screens then offer "Watch a recorded run" (`/?replay`, `/police.html?replay`) and show the `--source` text and the capture time in the header.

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

V in mph. One emergency stop's heat, TE = 3.11e-7 W V², is added to every peak. The band is the gap between two calibrations, not a confidence interval.

## Data

`data/corridor.json` is built by `node tools/build-corridor.js` from the cached raw responses in `data/raw/` (`--fetch` downloads them again): road geometry © OpenStreetMap contributors (ODbL) via the OSRM demo server, elevations from SRTM 30 m via OpenTopoData. The profile is fitted downhill-only (which masks the Adoshi tunnel, where the terrain model shows the hill above the road) and smoothed over 500 m.

## Limitations

- **Not field-validated.** The GSRS model was calibrated on US trucks. We show two calibrations as a band and take the advisory speed from the conservative one. Next step: infrared drum readings at a lay-by below a known descent.
- **GPS can't see the gear.** The twin assumes engine braking while the ignition is on and shows the coasting case as a second marker.
- **Mass is declared** (`data/fleet.json`, standing in for the trip manifest). An undeclared overload makes the model under-predict.
- **One corridor.** Adding a ghat is one corridor file; only the Expressway descent past Adoshi is built.
- **The traffic post is a proposal.** No data channel from private telematics to traffic police exists today.
- **Retention.** The sandbox keeps topics for 30 minutes by default. A truck whose descent began before the oldest retained record restarts as BACKFILLED (assumed to have come down from the top at no less than the posted speed, which errs hot) under a new descent ID, so its open cards would be raised again.
- **The backend keeps state in memory** on one Cloud Run instance that scales to zero when idle, so the live screen is empty after a quiet spell until data flows again (the recorded run covers that).

## Licences and credits

The code is MIT (see `LICENSE`). Third-party parts keep their own licences:

| What | Where | Licence |
|---|---|---|
| Road geometry © OpenStreetMap contributors, via the OSRM demo server | `data/raw/osrm-route.json` and the derived `data/corridor.json` | [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/): these two files are under the ODbL, not MIT; the screens credit OpenStreetMap |
| Elevations: SRTM 30 m (NASA / USGS), via OpenTopoData | `data/raw/`, `data/corridor.json` | public domain |
| Overpass (Red Hat) | `public/fonts/` | SIL Open Font License 1.1 (`public/fonts/Overpass-OFL.txt`) |
| kafkajs | npm dependency | MIT |
| Brake model equations | `src/physics/gsrs.js` | from FHWA-RD-79-116 (1980, US government work) and MPC-23-496 (2023), cited in Physics |

All trucks, IMEIs, registrations and positions are simulated; no real vehicle or person's data is used.
