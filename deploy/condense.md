# Running Fade Line on Condense 3.0

The pipeline runs as **3 applications** built from this repository and **7 deployments** of them in one Condense workspace. Every block is the same image (the repo's `Dockerfile`); the `MODE` variable picks what a deployment does. No Library connectors are needed, so the workspace uses 7 of its 10 connector slots.

```
sim ─► ais140.raw.v1 ─► parser ─► events.v1 ─► zone ─► zoned.v1 ─► twin ─► brake.state.v1 ─► rules ─┬─► alerts.fleet.v1
                          └─► dlq.v1                                                               └─► alerts.police.v1
events.v1 + brake.state.v1 + alerts.fleet.v1 ─► fleet output ─► backend /ingest ─► fleet desk  (/)
alerts.police.v1                             ─► police output ─► backend /ingest ─► traffic post (/police.html)
```

All topics carry the team prefix (`aryan-gorde_` here, set with `TOPIC_PREFIX`), and so do the consumer groups (`<prefix>parser-cg`, `<prefix>zone-cg`, `<prefix>twin-cg`, `<prefix>rules-cg`, `<prefix>out-cg`, `<prefix>police-out-cg`) and Kafka client IDs.

## Before you start

- **Role:** creating and building an application needs the Developer role in the workspace; **publishing it needs Maintainer or Admin** (Condense docs, Applications → Roles and Permissions).
- **Topics:** create the 7 topics with exactly 2 partitions and replication factor 1 in the Kafka sandbox UI (Topics → Bulk create). The hackathon's Kafka login can read and write the team's topics but is not allowed to create them, so `node tools/create-topics.js` only works on a cluster where it is. (Done 29 Nov: the 7 topics exist.)
- **Backend:** the backend (`MODE=web`) runs on Cloud Run (`deploy/cloudrun.sh`); its URL and token go into the two output deployments.
- **Drafts:** at most 5 drafts at a time, and a draft idle for 3 hours is deleted. Keep the code in this repo, build, publish, then delete the draft.

## 1. Applications (Applications → Create Application)

Connect GitHub, pick this repository and branch `main`. Application names may contain only lowercase letters.

| Application name | Publish as | Docker image name : tag | ENVs to declare in the IDE |
|---|---|---|---|
| `fadelinesim` | Input Connector | `fadeline-sim` : `v1.0.0` | Kafka set + `MODE`, `SPEEDUP`, `SIM_LOOP`, `SIM_PLAN_JSON` |
| `fadelinetransform` | Transform | `fadeline-transform` : `v1.0.0` | Kafka set + `MODE`, `RULES_JSON` |
| `fadelineout` | Output Connector | `fadeline-out` : `v1.0.0` | Kafka set + `MODE`, `INGEST_URL`, `INGEST_TOKEN`, `OUT_TOPICS`, `OUT_GROUP` |

**Kafka set** (every application):

| ENV | Mandatory | Default | Notes |
|---|---|---|---|
| `KAFKA_BROKERS` | yes | | bootstrap URL from the Kafka sandbox's monitoring page |
| `KAFKA_USERNAME` | yes | | **secret** (masked) |
| `KAFKA_PASSWORD` | yes | | **secret** (masked) |
| `KAFKA_SASL_MECHANISM` | yes | | as shown on the monitoring page, e.g. `SCRAM-SHA-512` or `PLAIN` (either case works) |
| `KAFKA_SSL` | yes | `true` | `true` when the security protocol is `SASL_SSL`, otherwise `false` |
| `TOPIC_PREFIX` | yes | `aryan-gorde_` | the team prefix |
| `MODE` | yes | | set per deployment, below |

Build (image name and tag as above, watch the build logs), publish, then delete the draft.

## 2. Deployments

Deploy in this order, so every consumer is running before the simulator plays. The title is what the pipeline canvas shows.

| Title on the canvas | Where | Application | Values (besides the Kafka set) | Reads → writes |
|---|---|---|---|---|
| Parser | Pipeline → Add Transform → Custom | `fadelinetransform` | `MODE=parser` | `ais140.raw.v1` → `events.v1`, bad rows → `dlq.v1` |
| Zone | Pipeline → Add Transform → Custom | `fadelinetransform` | `MODE=zone` | `events.v1` → `zoned.v1` |
| Brake twin | Pipeline → Add Transform → Custom | `fadelinetransform` | `MODE=twin` | `zoned.v1` → `brake.state.v1` |
| Rules | Pipeline → Add Transform → Custom | `fadelinetransform` | `MODE=rules` (optional `RULES_JSON`: the whole rules object, see `config/rules.json`) | `brake.state.v1` → `alerts.fleet.v1`, `alerts.police.v1` |
| Fleet desk output | Connectors → Custom → Output | `fadelineout` | `MODE=out`, `INGEST_URL=<backend URL>`, `INGEST_TOKEN` (**secret**), `OUT_TOPICS=events,state,fleetAlerts`, `OUT_GROUP=out-cg` | the three topics → backend |
| Traffic post output | Connectors → Custom → Output | `fadelineout` | `MODE=out`, `INGEST_URL=<backend URL>`, `INGEST_TOKEN` (**secret**), `OUT_TOPICS=policeAlerts`, `OUT_GROUP=police-out-cg` | `alerts.police.v1` → backend |
| AIS-140 truck simulator | Connectors → Custom → Input | `fadelinesim` | `MODE=sim`, `SPEEDUP=1` (or `10` for a quick run), `SIM_LOOP=true` to keep the demo playing | → `ais140.raw.v1` |

Then draw the arrows on the canvas (Custom layout → Edit) as in the diagram above, labelled with the topic names, and save.

## 3. Check it

- **Logs** of the simulator print `run: … packets from 3 trucks` and one line per packet; without `SIM_LOOP` it ends with `run finished; idle until stopped`.
- The Kafka sandbox's **Messages** view shows records arriving in each topic; `dlq.v1` gets the 6–12 tunnel packets (no GPS fix).
- The backend's `/pipe.html` shows the record counts rising, and `/` shows the three trucks: A stays GREEN, B goes RED with a fade line and an overspeed card, C raises ENGINE OFF at km 1. `/police.html` shows B and C as HOT TRUCK INBOUND about 10 minutes from the bottom.
- `/health` on the backend counts records received, accepted and dropped as duplicates.

The kill test (stop the Brake twin deployment mid-descent, start it again) is in the README.

## Never in a screenshot or the video

The Kafka sandbox's monitoring page, the masked ENV values, `INGEST_TOKEN`, and the environment's member list.
