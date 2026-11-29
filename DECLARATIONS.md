# Declarations

Team Aryan Gorde (solo), Team ID CFG-T8UB.

## Code

| What | Source | Licence | Where used |
|---|---|---|---|
| kafkajs | https://github.com/tulios/kafkajs (npm) | MIT | The Kafka client in every Condense application |

Everything else in this repository was written during the build window. No backend, pipeline, generator or frontend code was written before it opened (Sat 28 Nov 2026, 12:00 AM IST); the first commit is from 1:47 AM that night. No starter template and no other team's code was used. The commit history is real and unedited.

## Data

| What | Source | Licence | Use |
|---|---|---|---|
| Road geometry | © OpenStreetMap contributors, via the OSRM demo server | ODbL 1.0 | `data/raw/osrm-route.json` and the derived `data/corridor.json` (these two files are under the ODbL, not MIT) |
| Elevation | SRTM 30 m (NASA / USGS), via OpenTopoData | Public domain | The road profile in `data/corridor.json` |
| Brake-model equations and constants | FHWA-RD-79-116 (1980); MPC-23-496 (2023) | Published research, cited in the README | `src/physics/gsrs.js` |
| Accident facts | News reports, linked in the README | Facts, quoted with links | README, write-up and video |

All trucks, loads, drivers, IMEIs, registrations and tracker packets are **synthetic**, made by our own simulator. No real vehicle's or person's data is used.

## Fonts and media

| Asset | How it was made | Licence or terms |
|---|---|---|
| Overpass (Red Hat), in the screens | Font files in `public/fonts/` | SIL Open Font License 1.1 |
| IBM Plex Sans and Mono, on the video's title cards | Installed font | SIL Open Font License 1.1 |
| 6 illustrations in the video (ghat road, ghat from above, fleet desk, cab, roadside sign, wheel) | Generated before the build window with Google Gemini 3 Pro Image (Vertex AI) from our prompts; labelled on screen as AI-generated illustrations | Google's generative AI terms; not photos of real places or events |
| Narration | ElevenLabs text-to-speech, library voice "Ruhaan – Clear, Loud and Cheerful" (`eleven_multilingual_v2`), from our script; the parts that don't depend on the build were rendered before the window | ElevenLabs Starter plan (commercial use) |
| Video title cards | Rendered by our own script before the window (the tracker-sentence card during it) | Ours |
| Screen recordings | Recorded during the build on 29 Nov 2026: the three screens with Playwright, the Condense console with GNOME's screen recorder (cropped so no browser or account details show) | Ours |
| Music | None: the video has narration only | |

The organisers confirmed on 25 Nov 2026 that video assets made before the window are allowed if declared; the ones above are.

## AI tools

| Tool | What it produced | How it was checked |
|---|---|---|
| Claude Code (Anthropic), including a design-review skill | The code and tests, to my direction; first drafts of the README, the architecture notes, this write-up and the Condense deploy sheet; research and planning notes before the event (no code before the window); at my direction, it also clicked through the Condense console to deploy and restart the stages and recorded the demo footage (I typed every login myself) | 65 automated tests, including the brake model against hand-computed values from the FHWA paper and the whole demo story end to end; the full chain run end to end; the screens checked in a browser at 1280×720 and 1920×1080; my walkthrough of the core files |
| Google Gemini 3 Pro Image | The 6 illustrations | Each checked at full size for unreadable text, number plates and logos, and labelled as AI-generated |
| ElevenLabs (text-to-speech) | The narration audio | Listened to in full; place names respelled where the voice got them wrong (Navale, Katraj, Adoshi) |
| Google Cloud Text-to-Speech | Voice and pronunciation tests before the event | Not in the final video |
| Google Gemini 3.5 Flash | Transcriptions of test narration, to check how place names were pronounced | A hint only; the final check was by ear |

I have used Claude Code, Google Gemini, ElevenLabs and Google Cloud Text-to-Speech, as listed above. Every decision is mine: Claude Code helped with the coding and the video and wrote the first drafts listed above, Gemini made the illustrations, and ElevenLabs voiced the narration. I can explain everything.

**My decisions:** the problem and the user (Fade Line, chosen from the shortlist), keeping it at kickoff and continuing past the Saturday checkpoint, the architecture and the brake model with its two calibrations (proposed with Claude Code and approved by me), the alert policy, the look of the screens (I directed each pass and chose the final one), the narration voice and spellings, and what the project claims and labels as simulated.

## Outside help

None. The organisers answered platform questions on Discord (the Condense version, how connectors are counted, when the generator may be written, judge access).
