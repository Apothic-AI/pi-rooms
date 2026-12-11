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

### 2026-12-04 — delivery is paced by the recipient's own run, and counted before it is believed

- **Date:** 2026-12-04
- **Problem:** swarm-c0l.9.5 (FT-26). Three operator observations of a message that
  queued and never arrived, then arrived as a flood mid-turn that derailed a lane
  until ESC. Frequency was unmeasured, so nothing could be shown to be repaired.
  The store has two states and no ack — `queued` when written, `delivered` when the
  recipient's session records `deliveredAt` — and the two claims that were being
  conflated are about different files.
- **Change:** two things. (1) `tools/deliverability.mjs`, a read-only counter that
  states the three facts separately per (message, recipient): `queuedAt`, the
  receipt's `deliveredAt` (plus the archive's, when it disagrees), and whether a
  session transcript actually contains the message — joined on the persisted
  `custom_message` / `pi_rooms_message` / `details.id`, with a body comparison.
  A transcript sighting is attributed to a recipient only when the message has
  exactly one recipient; a room fan-out's record names the recipient list, not
  which copy the session was handed, so it stays message-level. (2) `index.ts`
  hands over at most one bounded batch per agent run: while this session's run is
  active, the remainder stays queued (still honestly `queued` in its receipt) and
  is released on `agent_settled`, or after the new `settleHoldMs` (60 s) so a run
  that never settles cannot wedge the queue.
- **Why this approach:** measured first. Live store, 5,225 messages / 6,932
  recipient rows: handoff p50 57 ms (DM) and 76 ms (room), but the model saw the
  message at p50 3.1 s / p90 41.6 s / p99 203 s for a DM and p50 2130 s / p90
  5585 s / max 6943 s for a room. So the extension was handing the whole backlog
  over inside a second or two and calling it delivered while pi held it; bounding
  the flush alone (`maxDeliverPerFlush: 5` with a 250 ms continuation) only shapes
  the batch, not what lands at the recipient's next boundary. Pacing on
  `agent_settled` uses the one signal this process actually has about its own run,
  and `settleHoldMs` keeps the hold from becoming a new stuck queue. Rejected: a
  digest (cannot be lossless — a DM body has no read tool, so summarising would
  archive a body nothing can fetch back); switching `roomDelivery` to `steer`
  (changes interrupt semantics the operator chose); a global rate limit (does not
  distinguish "mid-run" from "idle", which is the actual condition); changing
  `deliveredAt` to mean "the model read it" (the extension cannot observe that).
- **Tested:** four new tests in `test/delivery.test.ts` pin the pacing — one batch
  per run for room and for DM, the held remainder staying unstamped and in the
  inbox, and the hold expiring so a never-settling run still drains. Pre-change:
  0 of 80 assertions-across-runs passed (N=20 repetitions, every run failing all
  four). Post-change: 80 of 80. Full package suite 210 pass / 0 fail; `tsc -p .`
  exit 0. The counter's own verdicts are covered by
  `test/deliverability.test.ts` (12 tests, hermetic store and transcripts),
  including that a stamped message with no transcript record is *not* reported as
  delivered-and-seen, that a fan-out sighting is never attributed to one
  recipient, and that a handoff newer than the index snapshot is reported
  unverifiable rather than undelivered. Live measurement recorded in
  `/home/bitnom/.local/state/ft26-deliverability/`: DM/room lag, verdict counts,
  burst sizes, and the 548 rows still queued (535 room) whose bodies exist only in
  another recipient's session.
- **If reverted:** a lane that comes back from a long run is handed the whole
  backlog within about a second, and the model receives it at a single boundary —
  the flood the operator reported returns, with receipts that call it delivered.
  The counter is independent of the pacing change and can stay on its own.

### 2026-12-09 — a CLI for non-pi consumers (swarm-len0.1)

- **Date:** 2026-12-09
- **Problem:** Muse for Linux (Go core) needs to read and send on the rooms store
  without reimplementing it. The operator constraint is additive: pi lanes keep the
  extension, there is no migration, and the store is never rewritten, compacted or
  re-sequenced.
- **Change:** `cli.ts` (entry) plus `src/cli.ts` (logic), importing `store.ts`,
  `pins.ts` and `config.ts` rather than restating the layout. Verbs: `whoami`,
  `register`, `dm`, `post`, `read <room>|inbox`, `list`, `watch`. Every
  non-watch verb prints one compact JSON object on stdout; `watch` prints one JSON
  object per line and nothing else. Exit codes: 0 data, 1 refused, 2 usage, 3 NO NEW
  MESSAGES, 4 STORE UNAVAILABLE. Two additive changes in `store.ts`: `archive()`
  now returns whether THIS call performed the rename (the rename is the claim; the
  extension ignores the value), and `drain()` takes `{repair:false}` so a read-only
  listing does not delete files it cannot parse.
- **Why this approach:** the store's own functions are the only way to keep one
  format. Rejected: a Go port or a second JSONL parser (the defect this exists to
  prevent); a seq/offset sidecar for the inbox (that IS the migration — the inbox
  has no seq, so `read inbox --since` is refused rather than accepted and ignored);
  claiming pins on read (a one-shot process would stamp a dead proc identity and lock
  the lane out of its own pin — mutation A7 proves it); calling the extension's wake
  path (a one-shot consumer must not spawn a keeper); enforcing
  `maxSendsPerSession` per invocation (it is a per-session budget; a stateless CLI
  would either no-op or refuse every send, so the gap is stated in the CLI's header
  instead of faked). `register` is an extra verb because the identity paragraph
  requires one; `--pid` lets a wrapper register a long-lived core and ask about it,
  instead of the short-lived CLI process.
- **Tested:** `test/verify-rooms-cli.py`, 61 checks, hermetic temp store, ~5 s, wired
  as a merge control (fixture + `test/run.sh` line + `test/sets.tsv` row). RED was
  measured twice: against a missing CLI, and against seven single-line/block
  mutations of the CLI, each reddening its named arm — A1 (env ignored), B1
  (`--since` inclusive), C5b (emit without winning the rename), D9b (frozen watch
  cursor), B3 (exit 3 collapsed to 0), A7 (whoami claims the pin), C6 (inbox
  `--since` accepted). The package suite is 210 pass / 0 fail with the symlinked dev
  dependencies, and `tsc -p .` exits 0. The read-only arm was also measured on a
  frozen copy of the live store (11,751 files, 51 MB): six read-only invocations,
  including `watch --room beads-integration-r2 --since 66 --once` (2 valid lines of
  a 68-post room), left the digest byte-identical at b34d784c7e2636…; the operator's
  11,717-file snapshot digest could not be re-asserted because the live store keeps
  growing, which is why the arm is the frozen copy plus the hermetic fixture.
- **If reverted:** Muse must implement the store a second time or cannot integrate;
  `archive` losing its boolean makes exactly-once claiming by a second consumer
  impossible, and `drain` without `{repair:false}` makes a read-only run delete
  unparseable queue entries.


### 2026-12-11 — parse the helper reply as a document, not its last line (swarm-ji5y)

- **Date:** 2026-12-11
- **Problem:** swarm-z8ce regressed in the field: a pi-rooms message to a hibernated lane queued and never woke it, and the sender was told the lane was "recorded unknown, not hibernated". Root cause measured end to end against the real rez binary: `rez status --json` is pretty-printed multi-line JSON (marshalIndented), but `jsonBody`/`reasonOf` in `src/wake.ts` parsed only the LAST line of stdout (`}`), so state never read `sleeping` and the wake branch never ran. The package unit test could not see it because its fake rez emitted compact single-line JSON — the one shape the old parser handled. Roster, probe exit codes, keeper poll, and binary skew were all ruled out with evidence (sender transcript, empty rez wake dir, both binaries carry marshalIndented since before the wake feature).
- **Change:** `src/wake.ts` now parses the helper reply as a whole JSON document (`jsonObjectFrom`: lone document first, then widest `{...}` span shrunk from the end so a stray line before/after cannot hide it); `test/wake.test.ts` fake now pretty-prints status like the real binary. New gate control `test/verify-rooms-wake.py` drives the real rez binary end to end (temp state, fake herdr/pil): sender told a wake was requested, body-less wake request written, keeper restored, lane resumed, record awake, message only in the inbox.
- **Why this approach:** parse the document the helper actually sends; the helper mixes pretty replies (status) with compact ones (errors, wake) and warnings on stderr, so line-based parsing is wrong by construction. Rejected: asking rez for compact JSON (a second contract for one consumer, and status is consumed elsewhere); reading only the first `{`..matching-brace span (the shrink-from-end search tolerates both leading and trailing non-JSON lines). The unit fake now mirrors the pretty shape, but the gate control against the real binary is the authority — a fake only mirrors the contract it remembers.
- **Tested:** fail-before (base parser, final harness): `python3 test/verify-rooms-wake.py` rc=1, 17 checks, 10 passed / 7 failed, sender saw "recorded unknown, not hibernated", no wake request, no keeper start. Pass-after: rc=0, 17/17. Package suite and typecheck green; installed git clone (efe5896, no wake.ts) measured separately and is not the code sender lanes load (all instance settings resolve the mirror path).
- **If reverted:** pretty status replies parse as `}` again, every absent sleeping recipient is reported "recorded unknown" and never woken, and the gate control fails on the sender-wording and wake-request arms.
