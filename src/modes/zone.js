// MODE=zone: typed events in, the same events stamped with corridor chainage
// and zone out (or why the fix is off the corridor).
import { readFileSync } from 'node:fs';
import { TOPICS } from '../kafka.js';
import { loadCorridor } from '../corridor/corridor.js';
import { zoneEvent } from '../pipeline/zone.js';
import { runTransform } from './transform.js';

const corridor = loadCorridor(JSON.parse(readFileSync(new URL('../../data/corridor.json', import.meta.url))));

export function run() {
  return runTransform({
    name: 'zone',
    from: TOPICS.events,
    to: TOPICS.zoned,
    map: (ev) => [{ key: ev.device_id, value: zoneEvent(corridor, ev) }],
  });
}
