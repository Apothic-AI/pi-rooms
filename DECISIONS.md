# Decisions — pi-rooms

Why each change to this component was made. Read this before changing the component;
append an entry after landing a change. A few lines per entry, not an essay.

## Template

- **Date:** YYYY-MM-DD
- **Problem:** what was wrong or what was needed
- **Change:** what was done
- **Why this approach:** why this way, and what was rejected
- **Tested:** what it was tested against, and what happened
- **If reverted:** what breaks

## Entries

(none yet — entries are appended going forward, not backfilled)

### 2026-12-04 — a message to a hibernated lane wakes it

- **Date:** 2026-12-04
- **Problem:** swarm-z8ce. A pi-rooms message to a hibernated lane queued and was never
  read. Verified first, because the bead's premise was half wrong: rez's keeper has
  polled `~/.pi/agent/rooms/inbox/<lane>/*.json` since 9bbdc7b57 (2026-11-30) and
  demonstrably resumes on it — keeper log `wake signal: rooms inbox` →
  `exec resume` → `replay: complete` for subtoken-leader at 2026-12-04T00:41:23Z, and a
  temp-state fixture keeper resumes a fixture lane the same way. So "nothing watches
  the rooms inbox" was false. What was true: the keeper is the *only* watcher, so a
  parked lane whose keeper is dead (SIGHUP, dead pid, daemon down, keeper-restore
  backoff) has nobody to notice, and the sender was told only "No live holder
  observed" — which reads the same whether a keeper will pick it up or nothing ever
  will. Live evidence of the second class: 7 messages queued to `unblock`, a name that
  is not a lane, the newest 2.8 h old at measurement.
- **Change:** the send path probes for absent recipients. `src/wake.ts` runs
  `status <lane> --json`; if the record is `sleeping` and the recorded keeper pid is
  gone it runs `wake <lane> --json`, which writes the wake request and restores the
  keeper. If the keeper is alive, nothing is written — the keeper already watches the
  inbox. Every outcome (woken / watched / not a lane / helper missing / failed /
  timed out / disabled) becomes one line in the sender's tool result. Config:
  `wakeOnAbsent` (true), `wakeCommand` ("rez"), `wakeTimeoutMs` (8000).
- **Why this approach:** sender-side, because the sender is the only party that can
  report the outcome where the sender reads it, and because it works with the daemon
  down. Rejected: a periodic rez sweep (second owner of "wake this lane", and a message
  could still arrive between sweeps); calling `rez wake` unconditionally (it writes a
  request even when a live keeper holds the pane, and a request the keeper does not
  consume wakes the lane again after it next sleeps — the duplicate-wake mode the bead
  names); a wake request carrying the message body (that is a second copy, and rez
  deliberately does not replay rooms-source messages).
- **Tested:** `test/wake.test.ts`, six hermetic tests over a fake `rez` and a fixture
  lane that is not running until a wake starts it. Pre-change run: 0 pass / 6 fail,
  first failure `the sleeping fixture lane received nothing before the deadline`.
  Post-change: 6 pass / 0 fail. Full package suite: 194 pass / 0 fail. `tsc -p .`
  exit 0. Also measured on the live machine: keeper log shows a rooms-inbox wake
  resuming a real lane; 71 of 72 parked lanes currently have a live keeper, and the
  one that does not (`sibyl-archive-ui`, `keeper_pid: null`, "keeper stopped by
  SIGHUP") is the case this covers.
- **If reverted:** sends to a parked lane with no live keeper go back to being a file
  nothing can read, reported only as "no live holder", and `unblock`-style sends to a
  name that is not a lane stop saying so.
