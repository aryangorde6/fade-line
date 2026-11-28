// Shared by the fleet desk and the traffic post: the recorded run of the
// pipeline (public/recorded/run.json, made by tools/record-run.js), played
// back at ?replay with its own timing. The header says it is a replay and
// where the data came from.
const FadeReplay = (() => {
  const FILE = '/recorded/run.json';
  const MAX_GAP_MS = 5000; // longer silences in a recording are shortened
  const on = new URLSearchParams(location.search).has('replay');
  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const show = (id, text) => { const el = $(id); if (el) { if (text != null) el.textContent = text; el.hidden = false; } };

  // Live page: offer the recording if this server has one.
  async function offer() {
    const res = await fetch(FILE, { method: 'HEAD' }).catch(() => null);
    if (res?.ok) for (const id of ['replay-link', 'empty-replay']) show(id);
  }

  // Replay page: load the recording and feed its records in, looping.
  async function start({ onReset, onRecord, idleText }) {
    const link = $('replay-link');
    link.textContent = 'Back to live';
    link.href = location.pathname;
    link.hidden = false;
    $('live-pill').classList.add('replay');
    $('live-text').textContent = 'REPLAY';
    show('empty-text', 'Loading the recorded run…');
    const res = await fetch(FILE).catch(() => null);
    if (!res?.ok) {
      $('pipe').className = 'pipe down';
      $('pipe-text').textContent = 'no recorded run on this server';
      show('empty-text', 'No recorded run yet.');
      return;
    }
    const run = await res.json();
    const when = new Date(run.captured_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    $('pipe').className = 'pipe ok';
    $('pipe-text').textContent = `recorded ${when} from ${run.source}`;
    show('empty-text', 'Recorded run starting…');
    let due = 0;
    let prev = 0;
    const plan = run.records.map((r) => {
      due += Math.min(Math.max(0, r.t - prev), MAX_GAP_MS);
      prev = r.t;
      return [due, r];
    });
    for (;;) {
      onReset();
      const t0 = performance.now();
      let first = true;
      for (const [at, r] of plan) {
        const wait = at - (performance.now() - t0);
        if (wait > 0) await sleep(wait);
        onRecord(r);
        if (first) show('empty-text', idleText);
        first = false;
      }
      await sleep(10_000); // hold the last frame, then play it again
    }
  }

  return { on, offer, start };
})();
