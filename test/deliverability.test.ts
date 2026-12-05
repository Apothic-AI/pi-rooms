/**
 * The deliverability counter has to be right about *which* fact it observed,
 * or the instrument lies in the same way the receipts did.
 *
 * Each case below is one verdict, built from a store made of the same files the
 * extension writes, plus a transcript record with the join key the extension
 * persists (`custom_message` / `pi_rooms_message` / `details.id`).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";

import { aggregate, classify, run } from "../tools/deliverability.mjs";

function scratch(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "rooms-counter-"));
}

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function receipt(base: string, id: string, recipient: string, value: Record<string, string>) {
  writeJson(path.join(base, "receipts", id, `${recipient}.json`), value);
}

function queued(base: string, id: string, recipient: string, at: string, options: { room?: string; text?: string } = {}) {
  const file = path.join(base, "inbox", recipient, `${Date.parse(at)}-0-${id.slice(0, 8)}.json`);
  writeJson(file, {
    id,
    from: "peer",
    to: [recipient],
    text: options.text ?? `body ${id.slice(0, 8)}`,
    sentAt: at,
    queuedAt: at,
    ...(options.room ? { room: options.room } : {}),
  });
  return file;
}

function archived(base: string, id: string, recipient: string, at: string, deliveredAt: string, options: { room?: string; text?: string } = {}) {
  writeJson(path.join(base, "inbox", recipient, "read", `${id}.json`), {
    id,
    from: "peer",
    to: [recipient],
    text: options.text ?? `body ${id.slice(0, 8)}`,
    sentAt: at,
    queuedAt: at,
    deliveredAt,
    ...(options.room ? { room: options.room } : {}),
  });
}

function transcript(root: string, id: string, at: string, options: { text?: string; to?: string[] } = {}) {
  const dir = path.join(root, "--fixture-lane--");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "session.jsonl");
  const record = {
    type: "custom_message",
    customType: "pi_rooms_message",
    timestamp: at,
    content: "rendered",
    display: true,
    details: { id, from: "peer", to: options.to ?? ["lane"], text: options.text ?? `body ${id.slice(0, 8)}`, sentAt: at },
  };
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
}

const NOW = Date.now();
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

test("a delivered message the session holds is delivered-and-seen, and its body is compared", async () => {
  const base = scratch();
  const root = scratch();
  const id = randomUUID();
  const queuedAt = iso(-120_000);
  receipt(base, id, "lane", { queuedAt, deliveredAt: iso(-119_000), injectedAt: iso(-119_500) });
  archived(base, id, "lane", queuedAt, iso(-119_000));
  transcript(root, id, iso(-118_000));

  const report = await run({ base, sessions: [root], ids: [id], days: 30 });
  const row = report.rows[0];
  assert.equal(row.verdict, "delivered-and-seen");
  assert.equal(row.bodyMatch, "identical");
  assert.equal(row.where, "read", "the archived copy is on disk");
  assert.ok(row.deliveryLagSeconds != null && row.deliveryLagSeconds < 2);
});

test("a stamped message with no transcript record is not called delivered-and-seen", async () => {
  const base = scratch();
  const root = scratch();
  const id = randomUUID();
  const queuedAt = iso(-60_000);
  receipt(base, id, "lane", { queuedAt, deliveredAt: iso(-59_000) });
  archived(base, id, "lane", queuedAt, iso(-59_000));

  const report = await run({ base, sessions: [root], ids: [id], days: 30 });
  assert.equal(report.rows[0].verdict, "delivered-not-seen", "a receipt is not an acknowledgement");
});

test("a stamped message older than the transcript window is unverifiable, not a failure", async () => {
  const base = scratch();
  const root = scratch();
  const id = randomUUID();
  const queuedAt = iso(-90 * 86_400_000);
  receipt(base, id, "lane", { queuedAt, deliveredAt: queuedAt });
  archived(base, id, "lane", queuedAt, queuedAt);

  const report = await run({ base, sessions: [root], ids: [id], days: 30 });
  assert.equal(report.rows[0].verdict, "delivered-unverifiable");
  assert.equal(report.rows[0].beyondWindow, true);
});

test("a message still in the inbox is queued-and-unseen, with its age", async () => {
  const base = scratch();
  const root = scratch();
  const id = randomUUID();
  const queuedAt = iso(-3 * 3600_000);
  receipt(base, id, "lane", { queuedAt });
  queued(base, id, "lane", queuedAt);

  const report = await run({ base, sessions: [root], ids: [id], days: 30 });
  const row = report.rows[0];
  assert.equal(row.verdict, "queued-and-unseen");
  assert.ok(row.ageSeconds != null && row.ageSeconds > 10_000, "the age is reported, not hidden");
});

test("an archive with no receipt stamp is a receipt lag, not a stuck message", async () => {
  const base = scratch();
  const root = scratch();
  const id = randomUUID();
  const queuedAt = iso(-300_000);
  receipt(base, id, "lane", { queuedAt });
  archived(base, id, "lane", queuedAt, iso(-299_000));

  const report = await run({ base, sessions: [root], ids: [id], days: 30 });
  const row = report.rows[0];
  assert.equal(row.verdict, "receipt-lags-handoff");
  assert.equal(row.archiveDeliveredAt, iso(-299_000), "the archive keeps the timestamp the receipt lost");
  assert.equal(row.receiptDeliveredAt, null, "the receipt's own claim is reported unchanged");
});

test("a fan-out is never attributed to one recipient from a transcript", async () => {
  const base = scratch();
  const root = scratch();
  const id = randomUUID();
  const queuedAt = iso(-600_000);
  for (const name of ["one", "two"]) {
    receipt(base, id, name, { queuedAt, deliveredAt: iso(-599_000) });
    archived(base, id, name, queuedAt, iso(-599_000), { room: "ops" });
  }
  transcript(root, id, iso(-598_000), { to: ["one", "two"] });

  const report = await run({ base, sessions: [root], ids: [id], days: 30 });
  assert.equal(report.rows.length, 2);
  for (const row of report.rows) {
    assert.equal(row.verdict, "delivered-handoff-only", "the handoff is proven, the identity is not");
    assert.equal(row.seen.length, 0, "no per-recipient claim");
    assert.equal(row.seenMessage.length, 1, "the message-level evidence is still reported");
  }
});

test("a queued copy whose text exists in another recipient's session says so", async () => {
  const base = scratch();
  const root = scratch();
  const id = randomUUID();
  const queuedAt = iso(-200_000);
  for (const name of ["one", "two"]) {
    receipt(base, id, name, { queuedAt });
    queued(base, id, name, queuedAt, { room: "ops" });
  }
  transcript(root, id, iso(-190_000), { to: ["one", "two"] });

  const report = await run({ base, sessions: [root], ids: [id], days: 30 });
  for (const row of report.rows) {
    assert.equal(row.verdict, "queued-and-unseen", "this recipient's copy is still queued");
    assert.equal(row.sightedElsewhere, true, "and the counter says the text exists elsewhere");
    assert.equal(row.seenLagSeconds, null, "which is not the same as this recipient seeing it");
  }
});

test("a message with no stamp, no copy and no transcript is reported vanished", async () => {
  const base = scratch();
  const root = scratch();
  const id = randomUUID();
  receipt(base, id, "lane", { queuedAt: iso(-400_000) });

  const report = await run({ base, sessions: [root], ids: [id], days: 30 });
  assert.equal(report.rows[0].verdict, "vanished");
});

test("a persisted body that differs from the queued body is reported as differing", async () => {
  const base = scratch();
  const root = scratch();
  const id = randomUUID();
  const queuedAt = iso(-500_000);
  receipt(base, id, "lane", { queuedAt, deliveredAt: iso(-499_000) });
  archived(base, id, "lane", queuedAt, iso(-499_000), { text: "the body that was queued" });
  transcript(root, id, iso(-498_000), { text: "a different body" });

  const report = await run({ base, sessions: [root], ids: [id], days: 30 });
  assert.equal(report.rows[0].bodyMatch, "differs");
});

test("classify() never promotes a message-level sighting to a recipient claim", () => {
  const base = {
    receiptDeliveredAt: null,
    where: "inbox" as const,
    beyondWindow: false,
    seen: [] as any[],
    seenMessage: [{ file: "/x", at: iso(0) }],
  };
  assert.equal(classify(base), "queued-and-unseen");
  assert.equal(classify({ ...base, receiptDeliveredAt: iso(0) }), "delivered-handoff-only");
  assert.equal(
    classify({ ...base, receiptDeliveredAt: iso(0), seen: [{ file: "/x", at: iso(0) }] }),
    "delivered-and-seen",
  );
});

test("the aggregate reports paths separately and does not merge queued with delivered", () => {
  const rows = [
    { id: "a", recipient: "one", mode: "dm", verdict: "delivered-and-seen", receiptDeliveredAt: iso(0), deliveryLagSeconds: 1, seenLagSeconds: 2, seen: [], seenMessage: [], bodyMatch: "identical" },
    { id: "b", recipient: "two", mode: "room", verdict: "queued-and-unseen", receiptDeliveredAt: null, deliveryLagSeconds: null, seenLagSeconds: null, seen: [], seenMessage: [], bodyMatch: "unknown" },
  ];
  const summary = aggregate(rows as any);
  assert.equal(summary.byMode.dm.verdicts["delivered-and-seen"], 1);
  assert.equal(summary.byMode.room.verdicts["queued-and-unseen"], 1);
  assert.equal(summary.byMode.room.deliveryLagSeconds.samples, 0, "a missing stamp is not a zero lag");
  assert.equal(summary.verdicts["delivered-and-seen"], 1);
  assert.equal(summary.verdicts["queued-and-unseen"], 1);
});
test("a stale transcript index makes a handoff unverifiable, not undelivered", async () => {
  const base = scratch();
  const root = scratch();
  const indexFile = path.join(scratch(), "index.json");
  const old = randomUUID();
  // Build the index while the store holds one message.
  receipt(base, old, "lane", { queuedAt: iso(-600_000), deliveredAt: iso(-599_000) });
  archived(base, old, "lane", iso(-600_000), iso(-599_000));
  transcript(root, old, iso(-598_000));
  await run({ base, sessions: [root], ids: [old], days: 30, indexFile });

  // Age the snapshot, so a handoff that happened afterwards is provably outside it.
  const snapshot = JSON.parse(fs.readFileSync(indexFile, "utf8"));
  snapshot.builtAt = NOW - 60_000;
  fs.writeFileSync(indexFile, JSON.stringify(snapshot));

  const fresh = randomUUID();
  receipt(base, fresh, "lane", { queuedAt: iso(-1_000), deliveredAt: iso(-500) });
  archived(base, fresh, "lane", iso(-1_000), iso(-500));

  const report = await run({ base, sessions: [root], ids: [fresh], days: 30, indexFile });
  const row = report.rows[0];
  assert.equal(row.afterIndex, true);
  assert.equal(
    row.verdict,
    "delivered-unverifiable",
    "a stale instrument must not be read as evidence of non-delivery",
  );

  // Without the cache the same row is looked at fresh and the verdict is honest again.
  const freshReport = await run({ base, sessions: [root], ids: [fresh], days: 30 });
  assert.equal(freshReport.rows[0].verdict, "delivered-not-seen");
});
