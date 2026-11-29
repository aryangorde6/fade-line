# Fade Line: write-up

**Team:** Aryan Gorde (solo), Team ID CFG-T8UB. **Target user:** the fleet desk of a trucking company whose trucks run Maharashtra's ghats; second, the traffic post at the foot of a descent (a proposed pilot).

## Problem

Heavy trucks crash on mountain descents in two ways: the brakes overheat and fade, or the driver switches the engine off to coast and loses engine braking. On the 6.9 km descent into Pune from the Katraj tunnel to Navale bridge, 115 people died in five years; in November 2022 a truck coasting there with its engine off hit 48 vehicles. In July 2025 a trailer with failed brakes hit 20–25 vehicles near the Adoshi tunnel on the Mumbai–Pune Expressway, a descent every goods vehicle must still take. The fixes so far are static: speed limits, rumble strips, signs. A static limit treats a 30 t truck and a 49 t truck the same, but their brakes don't. The danger builds over minutes, so it can be caught in time, but only by watching each truck live.

## Solution

Fade Line keeps a live brake-heat budget for every heavy truck on the descent, from the AIS-140 GPS tracker packets it already sends. Every fix updates the truck's brake temperature with the US FHWA Grade Severity Rating System under two published calibrations (1980, conservative; 2023, optimistic) and projects it to the bottom of the hill. The fleet desk shows each truck as GREEN, AMBER or RED with its own advisory speed, and draws the point on the road where its brakes would pass the fade limit at the current speed. When a truck turns RED or its engine goes off while rolling, the desk gets a card with the call to make ("Speed 15 pe lao, gear neeche karo." / "Engine chalu karo, gear mein daalo."). A truck still hot about ten minutes from the bottom is sent on a second route to the traffic post, with its live ETA, and to a roadside sign it could drive.

At the posted 40 km/h, the demo's 30 t truck stays GREEN while a legally loaded 49 t five-axle tractor-semi-trailer turns RED under both calibrations, with fade from km 6.3 and an advisory of 15 km/h. No speed sign can tell them apart.

## How Condense is used

Condense runs the whole pipeline as 7 deployments of 3 applications published from this repository (`fadelinesim` as an input connector, `fadelinetransform` as a transform, `fadelineout` as an output connector), on the shared Kafka with every topic, consumer group and client ID under the team prefix. The deployments are AIS-140 truck simulator, Parser, Zone, Brake twin, Rules, Fleet desk output and Traffic post output:

- **Ingestion:** an input connector app (the AIS-140 truck simulator) produces raw `$,NRM` sentences keyed by IMEI, so each truck stays in order across the two partitions.
- **Processing:** the parser transform checks each checksum and types every packet; unparseable rows, packets without a GPS fix and bad timestamps go to a dead-letter topic with a reason.
- **Transformation:** the zone transform snaps each fix to the corridor; the brake twin, a stateful transform, folds each truck's packets in event time into four temperature tracks, the fade point, the advisory speed and ETAs.
- **Routing:** the rules transform makes every decision and splits alerts onto two topics; two output connector apps deliver them to two audiences (fleet desk, traffic post).

7 of the 10 connector slots; no Library connectors (none of the 3.0 Library's connectors, such as the Data Simulator or the Scania, NATS and MongoDB bridges, speaks AIS-140). The design rule is **physics in code, policy in configuration**: the twin emits numbers only, and every threshold lives in `RULES_JSON` on the Rules deployment, so a new policy goes in through the Condense deployment form without rebuilding the application. The Kafka login and the backend token are Password-type variables with no default, typed into each deployment and never stored in the repository.

**Measured on Condense (29 Nov 2026).** One demo run: 346 raw packets → 340 typed events + 6 to the dead-letter topic (the tunnel) → 340 zoned → 340 brake states → 5 fleet alerts and 4 traffic-post alerts; the backend accepted all 689 records and rejected none. From the simulator sending a packet to the brake twin's decision took a median of 7 ms (95% within 11 ms) across three Kafka hops; alerts took 8–13 ms. **Kill test:** about 40 s into a run, with trucks mid-descent, the Brake twin deployment was replaced (Edit → Save swaps the pod; its Observability tab shows the old and the new pod). The new pod started with empty memory, replayed its input topic and carried each truck's heat over; the backend dropped the 97 replayed states as duplicates and accepted 689 records, the same as an uninterrupted run, and no card was raised twice. The video shows both runs.

## Stack

JavaScript on Node 22 with one dependency (kafkajs) for every Condense application and the backend · Condense 3.0 on its managed Kafka · Google Cloud Run for the backend (HTTPS ingest with a bearer token, Server-Sent Events out) · plain HTML, CSS, SVG and canvas for the three screens, no framework or build step · OpenStreetMap geometry via OSRM and SRTM 30 m elevation via OpenTopoData for the road profile · `node --test`, 65 tests.

## Challenges

- **GPS loss in the tunnel.** Packets without a fix go to the dead-letter topic; the twin bridges the 300 m gap and lands within 3 °F of a run without the tunnel.
- **Late and same-second packets.** The ignition-off event packet arrives in the same second as a timer packet, and history packets can arrive late after a gap. The twin works in event time: late packets are flagged and never change the heat, and ENGINE_OFF still fires with the true event time.
- **At-least-once delivery with restarts.** Offsets are committed only after results are sent, duplicates are dropped by frame and by episode ID, and episode IDs are deterministic. A test checks that a restarted twin matches an uninterrupted one from the restart on.
- **Two calibrations that disagree.** A card goes out only when both agree (FADE_RISK when both pass 500 °F; OVERSPEED against the optimistic safe speed). AMBER trucks are shown but not called, so the desk isn't asked to phone drivers on a guess.
- **Sped-up demo runs.** Packets in a sped-up run are dated back, or the parser would reject them as stamped in the future.
- **Platform limits.** An application's publish type is fixed when it is created, so 7 stages are 3 applications deployed 7 times with different settings. Topics have exactly 2 partitions and keep records for 30 minutes, which bounds how far a restart can replay.
- **Found while deploying.** The team's Kafka login can read and write topics but not create them, so the 7 topics were created in the Kafka dashboard. A simulator that exits after its run would be restarted by Condense in a loop, so it idles after one run and a new run is a redeploy. The deployment view has no stop button, so the kill test replaces the pod, which is a harder test than a pause: the new process starts cold. Draft applications idle for 3 hours are deleted, so each was published as soon as its build passed.

## Limitations

Not field-validated: GSRS was calibrated on US trucks, so two calibrations are shown as a band and the advice comes from the conservative one. GPS can't see the gear; the twin assumes engine braking while the ignition is on and shows the coasting case separately. Mass is declared, standing in for the trip manifest. One corridor is built. The traffic post is a proposal: no data channel from private telematics to traffic police exists today. The trucks, loads, drivers and trackers are simulated.

## Next steps

1. Field calibration: infrared brake-drum readings at a lay-by below a known descent, over 10–20 loaded descents, fitted to the model.
2. A CAN-bus tier (gear, engine brake, axle load) for fleets that have it.
3. More ghats, one corridor file each: Kasara, Katraj–Navale, Khambatki.
4. A pilot with a fleet operator and, under a data agreement, the traffic police.
