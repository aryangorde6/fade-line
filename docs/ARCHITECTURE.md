# Fade Line: architecture

The diagram is in the [README](../README.md#architecture); the Condense deployment is in [`deploy/condense.md`](../deploy/condense.md).

## Topics

Every topic starts with the team prefix (`aryan-gorde_`), has 2 partitions and is keyed by the truck's IMEI, so each truck's records stay in order.

| Topic | Written by | Read by | Value (JSON) |
|---|---|---|---|
| `ais140.raw.v1` | simulator | parser | `{body, sent_ts}`: one raw AIS-140 `$,NRM` sentence (51 fields and an XOR checksum) and when it was sent |
| `events.v1` | parser | zone, fleet desk output | the typed packet: `device_id`, `frame_no`, `packet_type`, `alert_id`, `live`, `event_ts`, `gps_fix`, `lat`, `lon`, `speed_kmh`, `heading_deg`, `ignition`, `main_input_v`, `odometer_m`, plus `recv_ts`, `sent_ts` |
| `dlq.v1` | parser | (inspected in the Kafka UI) | `stage`, `reason`, `source_topic`, `source_partition`, `source_offset`, `raw`; keyed `topic:partition:offset` |
| `zoned.v1` | zone | brake twin | the event plus `corridor_id`, `on_corridor`, `chainage_m`, `offset_m`, `zone_id`, `zone_kind` (descent, bottom) or `off_reason` |
| `brake.state.v1` | brake twin | rules, fleet desk output | flat record per fix: `descent_id`, `twin_run`, `model_status`, `t_now_lo_f`/`hi_f`, `peak_lo_f`/`hi_f`, `t_bottom_lo_f`/`hi_f`, `fade_at_lo_m`/`hi_m`, `coast_peak_hi_f`, `coast_fade_at_hi_m`, `safe_kmh`, `safe_upd_kmh`, `eta_bottom_s`, `eta_fade_s`, `late` |
| `alerts.fleet.v1` | rules | fleet desk output | `episode_id`, `rule` (FADE_RISK, ENGINE_OFF, OVERSPEED), `state` (FIRING, CLEARED), `audience: fleet`, `severity`, the truck's numbers at that moment, `message`, `rules_ver` |
| `alerts.police.v1` | rules | traffic post output | the same shape with `rule: HOT_TRUCK_INBOUND`, `audience: police`, `reasons` |

`lo` is the optimistic calibration (MPC-23-496), `hi` the conservative one (FHWA 1980).

## Design choices

- **Physics in code, policy in configuration.** The twin emits numbers only, never GREEN/AMBER/RED. The rules stage makes every decision from `config/rules.json`, which a deployment replaces whole with `RULES_JSON`, so a threshold changes without a rebuild.
- **Event time per truck.** The twin folds each truck's fixes in event-time order. The heat between two fixes depends only on their endpoints, so a late history packet (after a GPS gap) fills in the trail without changing the heat; it is flagged `late`. Duplicates (same device, frame number and packet type) are dropped.
- **Restart by replay.** The twin and rules stages keep state in memory. On every start they rewind their input topic to the earliest retained record and rebuild. Episode IDs are `descent_id:RULE:n`, so a replayed alert has the same ID and the backend drops it. States carry `twin_run` (the process start time), and the fleet desk shows a restart when it changes.
- **At least once, end to end.** Every stage commits its offsets only after its output is sent; the outputs commit only after the backend accepts the batch. The backend dedupes events by frame, states by fix and alerts by episode ID, and never moves a truck backwards.
- **Two routes, two outputs.** The rules stage writes fleet and police alerts to their own topics; each has its own output deployment and consumer group, so the traffic post's feed is separate from the fleet desk's.
- **The backend is thin.** It holds the latest record per truck and the recent alerts, and streams them to browsers over Server-Sent Events. It makes no decisions.

## How the plan changed for Condense 3.0

The plan was written for native Condense blocks (HTTP input and output, Geofence, Alerts, Merge, ksqlDB). The hackathon workspace runs Condense 3.0, whose Library offers only the Data Simulator, and custom applications for everything else. So:

- the HTTP input became our own **simulator as an Input connector app**;
- Geofence became the **zone transform**;
- the Alerts blocks became the **rules transform**, with every threshold kept in configuration (`RULES_JSON`);
- the Merge/ksqlDB "hot truck inbound" join became a rule on the truck's own ETA to the bottom (HOT_TRUCK_INBOUND), on its own topic;
- the HTTP output became our own **Output connector app** posting to the backend.
