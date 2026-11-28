// MODE=rules: brake state in; fleet alerts (ENGINE_OFF, FADE_RISK, OVERSPEED)
// out to alerts.fleet, and HOT_TRUCK_INBOUND to alerts.police for the traffic
// post at the bottom. Thresholds come from config/rules.json, or from the
// RULES_JSON environment variable on the deployment. Replays on start, like the twin.
import { readFileSync } from 'node:fs';
import { TOPICS } from '../kafka.js';
import { loadRules, createRules } from '../pipeline/rules.js';
import { runTransform } from './transform.js';

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const rules = createRules(loadRules(read('../../config/rules.json')), { corridorLengthM: read('../../data/corridor.json').length_m });

export function run() {
  return runTransform({
    name: 'rules',
    from: TOPICS.state,
    to: TOPICS.fleetAlerts,
    replay: true,
    map: (s) => rules.apply(s).map((a) => ({ key: a.device_id, value: a, topic: a.audience === 'police' ? TOPICS.policeAlerts : TOPICS.fleetAlerts })),
  });
}
