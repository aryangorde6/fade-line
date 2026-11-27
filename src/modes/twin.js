// MODE=twin: zoned events in, brake state out, per truck in event-time order.
// State lives in memory and is rebuilt on every start by replaying the zoned
// topic from its earliest retained record (30 min covers a whole descent);
// the backend and the rules stage drop the repeated records.
import { readFileSync } from 'node:fs';
import { TOPICS } from '../kafka.js';
import { loadCorridor } from '../corridor/corridor.js';
import { createTwin, loadFleet } from '../pipeline/twin.js';
import { runTransform } from './transform.js';

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const twin = createTwin({ corridor: loadCorridor(read('../../data/corridor.json')), fleet: loadFleet(read('../../data/fleet.json')) });

export function run() {
  return runTransform({
    name: 'twin',
    from: TOPICS.zoned,
    to: TOPICS.state,
    replay: true,
    map: (ev) => {
      const s = twin.apply(ev);
      return s ? [{ key: s.device_id, value: s }] : [];
    },
  });
}
