#!/usr/bin/env node
/**
 * Deliverability counter for pi-rooms.
 *
 * pi-rooms has two delivery states, not one: a message is *queued* when it is
 * written into a recipient's inbox, and *delivered* when that recipient's
 * session records a `deliveredAt`. There is no acknowledgement, and receipts
 * are per recipient under `<base>/receipts/<id>/<recipient>.json`. So "the
 * sender's tool call succeeded" says nothing about the recipient, and
 * "deliveredAt is set" says nothing about what the model ever saw.
 *
 * This tool states all three facts separately, for one message id or for the
 * whole store:
 *
 *   1. queuedAt      — when the file was written into the recipient's inbox;
 *   2. deliveredAt   — when that recipient's session was handed the message,
 *                      plus injectedAt, the flush that did the handoff;
 *   3. sessionSeen   — whether a session transcript actually contains the
 *                      message (`type: "custom_message"`, `customType:
 *                      "pi_rooms_message"`, `details.id` equal to the id), and
 *                      whether the persisted body matches the queued body.
 *
 * Only (3) is evidence that a message reached a session's model context. A
 * receipt is evidence that the extension handed it over. Neither is an ack,
 * and this tool never reports one as the other.
 *
 * Usage:
 *   node tools/deliverability.mjs                 # aggregate over the store
 *   node tools/deliverability.mjs <id> [...]      # per-recipient detail
 *   node tools/deliverability.mjs --all --json    # machine-readable aggregate
 *
 * Options:
 *   --base DIR        store root (default: $PI_ROOMS_DIR or ~/.pi/agent/rooms)
 *   --sessions DIR    transcript root, repeatable (default: the pi agent and
 *                     per-instance session directories that exist)
 *   --days N          only index transcripts modified in the last N days
 *                     (default 30; 0 means no limit)
 *   --since ISO       only report messages queued at or after ISO
 *   --json            emit JSON instead of a human summary
 *   --index FILE      reuse a transcript index built by an earlier run, or
 *                     write one after building it (makes repeated runs fast)
 *   --verbose         per-recipient rows in aggregate mode
 *
 * Exit status is 0 whenever a report was produced. This is an instrument, not
 * a gate: an undelivered message is a fact to report, not a command to fail.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ROOMS_CUSTOM_TYPE = "pi_rooms_message";
/**
 * Longest transcript line this scanner will hold in memory.
 *
 * A session file can contain a single enormous line — the largest transcript on
 * this machine is 192 MB — and a line-oriented reader that buffers it costs that
 * much RSS per file. A persisted rooms message is a few KB, so a line past this
 * cap cannot be one, and it is skipped rather than buffered.
 */
const MAX_LINE_BYTES = 4 * 1024 * 1024;

/** Where the store lives, honouring the same override the extension uses. */
export function resolveBase(env = process.env) {
  const explicit = (env.PI_ROOMS_DIR ?? "").trim();
  return explicit.length > 0 ? explicit : path.join(os.homedir(), ".pi", "agent", "rooms");
}

/** Default transcript roots: the agent directory plus every instance that has one. */
export function defaultSessionRoots(env = process.env) {
  const roots = [];
  const agentDir = (env.PI_CODING_AGENT_DIR ?? "").trim();
  if (agentDir.length > 0) roots.push(path.join(agentDir, "sessions"));
  roots.push(path.join(os.homedir(), ".pi", "agent", "sessions"));
  const instances = path.join(os.homedir(), ".pi-profile-switch", "instances");
  let names = [];
  try {
    names = fs.readdirSync(instances);
  } catch {
    names = [];
  }
  for (const name of names) roots.push(path.join(instances, name, "sessions"));
  const seen = new Set();
  return roots.filter((root) => {
    // Instance directories symlink `sessions` at the shared agent directory, so
    // identity has to be the real path: otherwise every instance re-indexes the
    // same transcripts and every hit is reported once per instance.
    let real;
    let isDir = false;
    try {
      real = fs.realpathSync(root);
      isDir = fs.statSync(real).isDirectory();
    } catch {
      return false;
    }
    if (!isDir || seen.has(real)) return false;
    seen.add(real);
    return true;
  });
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Every message id that has a receipt directory or a legacy single file. */
export function listReceiptIds(base) {
  const dir = path.join(base, "receipts");
  const ids = new Set();
  for (const entry of listDir(dir)) {
    const name = entry.name.endsWith(".json") ? entry.name.slice(0, -5) : entry.name;
    if (/^[0-9a-f-]{8,}$/i.test(name)) ids.add(name);
  }
  return [...ids].sort();
}

/**
 * One message's per-recipient receipts, merging the per-recipient layout with
 * the legacy single file exactly as `readReceipts()` does — recipient files win,
 * legacy fills the gaps.
 */
export function readMessageReceipts(base, id) {
  const receipts = {};
  const legacy = readJson(path.join(base, "receipts", `${id}.json`));
  if (legacy && typeof legacy.receipts === "object" && legacy.receipts !== null) {
    for (const [name, receipt] of Object.entries(legacy.receipts)) {
      if (receipt && typeof receipt === "object") receipts[name] = { legacy: true, ...receipt };
    }
  }
  for (const entry of listDir(path.join(base, "receipts", id))) {
    if (!entry.name.endsWith(".json")) continue;
    const name = entry.name.slice(0, -5);
    const per = readJson(path.join(base, "receipts", id, entry.name));
    if (per == null) continue;
    const prior = receipts[name];
    receipts[name] = {
      ...prior,
      queuedAt: per.queuedAt ?? prior?.queuedAt,
      deliveredAt: per.deliveredAt ?? prior?.deliveredAt,
      injectedAt: per.injectedAt ?? prior?.injectedAt,
    };
  }
  return { id, receipts };
}

/**
 * Every queued and archived copy on disk, keyed by message id.
 *
 * `inbox` means the file is still sitting there — nothing has drained it.
 * `read` means it was archived, which the extension only does after the
 * handoff. A message with a receipt but neither copy was drained by an older
 * build that deleted instead of archiving, so absence is not loss by itself.
 */
export function indexCopies(base) {
  const copies = new Map();
  const record = (id, row) => {
    if (!copies.has(id)) copies.set(id, []);
    copies.get(id).push(row);
  };
  const inboxRoot = path.join(base, "inbox");
  for (const recipient of listDir(inboxRoot)) {
    if (!recipient.isDirectory()) continue;
    const dir = path.join(inboxRoot, recipient.name);
    for (const file of listDir(dir)) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;
      const message = readJson(path.join(dir, file.name));
      if (message?.id == null) continue;
      record(String(message.id), {
        recipient: recipient.name,
        where: "inbox",
        file: path.join(dir, file.name),
        queuedAt: message.queuedAt ?? message.sentAt,
        deliveredAt: message.deliveredAt ?? null,
        text: typeof message.text === "string" ? message.text : undefined,
        mode: message.room != null ? "room" : "dm",
        room: message.room,
      });
    }
    for (const file of listDir(path.join(dir, "read"))) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;
      const message = readJson(path.join(dir, "read", file.name));
      if (message?.id == null) continue;
      record(String(message.id), {
        recipient: recipient.name,
        where: "read",
        file: path.join(dir, "read", file.name),
        queuedAt: message.queuedAt ?? message.sentAt,
        deliveredAt: message.deliveredAt ?? null,
        text: typeof message.text === "string" ? message.text : undefined,
        mode: message.room != null ? "room" : "dm",
        room: message.room,
      });
    }
  }
  return copies;
}

/**
 * Index session transcripts by the message id they persisted.
 *
 * The durable marker is a `custom_message` record with `customType:
 * "pi_rooms_message"`; its `details` is the whole Delivery, so the id is an
 * exact join and no body text is searched for. Files whose mtime is older than
 * `days` are skipped because a delivery that old is not a live question.
 */
export async function indexSessions(roots, options = {}) {
  const days = options.days ?? 30;
  const cutoff = days > 0 ? Date.now() - days * 86_400_000 : 0;
  const index = new Map();
  let scanned = 0;
  let skippedHugeLines = 0;
  const visited = new Set();
  for (const root of roots) {
    for (const file of walk(root)) {
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (cutoff > 0 && stat.mtimeMs < cutoff) continue;
      const identity = `${stat.dev}:${stat.ino}`;
      if (visited.has(identity)) continue;
      visited.add(identity);
      scanned += 1;
      for await (const line of lines(file)) {
        if (line == null) {
          skippedHugeLines += 1;
          continue;
        }
        if (!line.includes(ROOMS_CUSTOM_TYPE)) continue;
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        if (record?.type !== "custom_message" || record.customType !== ROOMS_CUSTOM_TYPE) continue;
        const id = record?.details?.id;
        if (typeof id !== "string") continue;
        const row = {
          file,
          at: record.timestamp,
          text: typeof record?.details?.text === "string" ? record.details.text : undefined,
          queuedAt: record?.details?.queuedAt,
          room: typeof record?.details?.room === "string" ? record.details.room : undefined,
          // The persisted record carries the message's recipient list, not which
          // copy this session was handed. A single-recipient message therefore
          // attributes exactly; a room fan-out does not, and must not be claimed
          // for one recipient.
          to: Array.isArray(record?.details?.to) ? record.details.to : [],
        };
        if (!index.has(id)) index.set(id, []);
        const rows = index.get(id);
        // A session can persist the same handoff more than once (branch replay);
        // one file+timestamp is one sighting, not several.
        if (!rows.some((existing) => existing.file === file && existing.at === row.at)) rows.push(row);
      }
    }
  }
  return { index, scanned, skippedHugeLines };
}

/**
 * Yield newline-delimited lines from a file without buffering a huge one.
 *
 * Yields `null` in place of a line longer than {@link MAX_LINE_BYTES}, so the
 * caller can count the skip instead of silently missing it. Chunks are joined as
 * Buffers and decoded once per line: a per-chunk string decode splits multi-byte
 * characters and corrupts JSON.
 */
async function* lines(file) {
  const stream = fs.createReadStream(file, { highWaterMark: 256 * 1024 });
  let parts = [];
  let held = 0;
  let overflow = false;
  const emit = function* () {
    if (overflow) {
      overflow = false;
      parts = [];
      held = 0;
      yield null;
      return;
    }
    const buffer = parts.length === 1 ? parts[0] : Buffer.concat(parts, held);
    parts = [];
    held = 0;
    yield buffer.toString("utf8");
  };
  for await (const chunk of stream) {
    let start = 0;
    let newline = chunk.indexOf(0x0a, start);
    while (newline !== -1) {
      const slice = chunk.subarray(start, newline);
      if (!overflow) {
        parts.push(slice);
        held += slice.length;
        if (held > MAX_LINE_BYTES) {
          overflow = true;
          parts = [];
          held = 0;
        }
      }
      yield* emit();
      start = newline + 1;
      newline = chunk.indexOf(0x0a, start);
    }
    if (start < chunk.length && !overflow) {
      const slice = chunk.subarray(start);
      parts.push(slice);
      held += slice.length;
      if (held > MAX_LINE_BYTES) {
        overflow = true;
        parts = [];
        held = 0;
      }
    }
  }
  if (overflow) yield null;
  else if (held > 0) yield Buffer.concat(parts, held).toString("utf8");
}

function* walk(dir) {
  for (const entry of listDir(dir)) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.name.endsWith(".jsonl")) yield full;
  }
}

function seconds(from, to) {
  const a = Date.parse(from ?? "");
  const b = Date.parse(to ?? "");
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, (b - a) / 1000);
}

/**
 * Classify one (message, recipient) pair from the three independent sources.
 *
 * `seen` holds only *attributed* sightings — transcripts that can provably be
 * this recipient's copy, which is a single-recipient message. `seenMessage`
 * holds every sighting of that message id anywhere, and proves the text exists
 * in some session without proving whose. Room fan-out records are message-level,
 * so a room row never claims a sighting it cannot attribute.
 *
 * - `delivered-and-seen`     — receipt stamped, attributed transcript record;
 * - `delivered-handoff-only` — receipt stamped, only message-level sightings:
 *                              the handoff happened, the identity cannot be
 *                              proven from the record;
 * - `delivered-not-seen`     — receipt stamped, no transcript record at all;
 * - `delivered-unverifiable` — the handoff predates the scanned window or
 *                              postdates the index snapshot, so silence is not
 *                              evidence either way;
 * - `receipt-lags-handoff`   — no receipt stamp, but the recipient's own
 *                              archive copy exists: the handoff happened and the
 *                              receipt lost it;
 * - `receipt-lags-delivery`  — no stamp, attributed transcript record;
 * - `queued-and-unseen`      — no stamp, no attribution, file still in the
 *                              inbox. `sightedElsewhere` says the text exists in
 *                              another recipient's session, which is not this
 *                              recipient's delivery;
 * - `vanished`               — no stamp, no archive, no file: drained by
 *                              something that recorded nothing.
 */
export function classify(row) {
  const seen = row.seen ?? [];
  const seenMessage = row.seenMessage ?? seen;
  const stamped = row.receiptDeliveredAt != null;
  if (stamped) {
    if (seen.length > 0) return "delivered-and-seen";
    if (seenMessage.length > 0) return "delivered-handoff-only";
    if (row.afterIndex) return "delivered-unverifiable";
    return row.beyondWindow ? "delivered-unverifiable" : "delivered-not-seen";
  }
  if (row.where === "read") return "receipt-lags-handoff";
  if (seen.length > 0) return "receipt-lags-delivery";
  if (row.where === "inbox") return "queued-and-unseen";
  return row.beyondWindow ? "delivered-unverifiable" : "vanished";
}

/** Compare a persisted body with the queued body without printing either. */
export function bodyMatch(queuedText, seenText) {
  if (queuedText == null || seenText == null) return "unknown";
  return queuedText === seenText ? "identical" : "differs";
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const k = Math.min(sorted.length - 1, Math.max(0, Math.round(((p / 100) * (sorted.length - 1)))));
  return sorted[k];
}

/** Build per-recipient rows for one message id. */
export function rowsFor(base, copies, sessions, id, options = {}) {
  const cutoff = options.cutoff ?? 0;
  const { receipts } = readMessageReceipts(base, id);
  const copiesFor = (copies.get(id) ?? []).filter((copy) => copy.where === "inbox");
  const archivedFor = (copies.get(id) ?? []).filter((copy) => copy.where === "read");
  const names = new Set([...Object.keys(receipts), ...copiesFor.map((c) => c.recipient), ...archivedFor.map((c) => c.recipient)]);
  const indexBuiltAt = options.indexBuiltAt ?? 0;
  const seenMessage = sessions.get(id) ?? [];
  const rows = [];
  for (const recipient of [...names].sort()) {
    const receipt = receipts[recipient] ?? {};
    const queuedCopy = copiesFor.find((c) => c.recipient === recipient);
    const archived = archivedFor.find((c) => c.recipient === recipient);
    const copy = queuedCopy ?? archived;
    const queuedAt = receipt.queuedAt ?? copy?.queuedAt ?? seenMessage[0]?.queuedAt ?? null;
    // Attribution: a transcript record says which message a session was handed,
    // not which copy of a fan-out. So a sighting is attributed only when the
    // message has exactly one recipient (a DM, or a room of two); otherwise it is
    // message-level evidence and the row must not claim it. Older builds also
    // persisted `to` as a member index, so the recipient list is the reliable
    // count, not the record's own `to` array.
    const singleRecipient = names.size === 1;
    const seen = singleRecipient ? seenMessage : [];
    const row = {
      id,
      recipient,
      mode: copy?.mode ?? (seenMessage[0]?.room != null ? "room" : seenMessage.length > 0 ? "dm" : "unknown"),
      room: copy?.room ?? seenMessage[0]?.room,
      queuedAt,
      // The receipt's own claim is reported as its own field: the other two
      // sources are evidence *about* that claim, not a replacement for it.
      receiptDeliveredAt: receipt.deliveredAt ?? null,
      archiveDeliveredAt: archived?.deliveredAt ?? null,
      deliveredAt: receipt.deliveredAt ?? null,
      injectedAt: receipt.injectedAt ?? null,
      where: queuedCopy != null ? "inbox" : archived != null ? "read" : null,
      beyondWindow: cutoff > 0 && queuedAt != null && Date.parse(queuedAt) < cutoff,
      // A handoff that happened after the transcript index was built cannot be in
      // it. Reporting that row as "delivered but never seen" would turn a stale
      // instrument into evidence of non-delivery, which is the one thing this
      // tool must not do.
      afterIndex:
        indexBuiltAt > 0 &&
        receipt.deliveredAt != null &&
        Date.parse(receipt.deliveredAt) > indexBuiltAt,
      seen,
      seenMessage,
      sightedElsewhere: seen.length === 0 && seenMessage.length > 0,
    };
    row.verdict = classify(row);
    row.deliveryLagSeconds = seconds(row.queuedAt, row.receiptDeliveredAt);
    row.seenLagSeconds = seen.length > 0 ? seconds(row.queuedAt, seen[0].at) : null;
    row.bodyMatch = bodyMatch(copy?.text, (seen[0] ?? seenMessage[0])?.text);
    row.ageSeconds = row.receiptDeliveredAt == null && row.queuedAt != null ? seconds(row.queuedAt, new Date().toISOString()) : null;
    rows.push(row);
  }
  return rows;
}

/** Aggregate every message in the store, split by delivery path. */
export function aggregate(rows) {
  const verdicts = {};
  const modeCounts = {};
  const byMode = { dm: {}, room: {} };
  const lag = [];
  const seenLag = [];
  const modeLag = { dm: [], room: [] };
  const modeSeenLag = { dm: [], room: [] };
  const burstByRecipientSecond = new Map();
  const seenBurst = new Map();
  const fanoutBurst = new Map();
  let mismatchedBodies = 0;
  let unknownBodies = 0;
  let multiRecipient = 0;
  const perMessage = new Map();
  for (const row of rows) {
    verdicts[row.verdict] = (verdicts[row.verdict] ?? 0) + 1;
    const mode = row.mode === "room" ? "room" : "dm";
    modeCounts[mode] = (modeCounts[mode] ?? 0) + 1;
    byMode[mode][row.verdict] = (byMode[mode][row.verdict] ?? 0) + 1;
    if (row.deliveryLagSeconds != null) {
      lag.push(row.deliveryLagSeconds);
      modeLag[mode].push(row.deliveryLagSeconds);
    }
    if (row.seenLagSeconds != null) {
      seenLag.push(row.seenLagSeconds);
      modeSeenLag[mode].push(row.seenLagSeconds);
    }
    if (row.bodyMatch === "differs") mismatchedBodies += 1;
    if (row.bodyMatch === "unknown") unknownBodies += 1;
    if (row.receiptDeliveredAt != null) {
      const second = row.receiptDeliveredAt.slice(0, 19);
      const key = `${row.recipient}\u0000${second}`;
      burstByRecipientSecond.set(key, (burstByRecipientSecond.get(key) ?? 0) + 1);
    }
    // The flood the operator described is not visible in deliveredAt alone: the
    // extension hands over a batch and the model is handed all of it at one
    // boundary. Grouping the *sightings* by recipient and second measures that.
    for (const sighting of row.seen) {
      const key = `${row.recipient}\u0000${String(sighting.at).slice(0, 19)}`;
      if (!seenBurst.has(key)) seenBurst.set(key, new Set());
      seenBurst.get(key).add(row.id);
    }
    // Room fan-out has no per-recipient attribution, but its shape is still
    // measurable: how many members' sessions recorded one message in one second.
    const fanoutKey = `${row.id}\u0000${String(row.seenMessage?.[0]?.at ?? "").slice(0, 19)}`;
    if (!fanoutBurst.has(fanoutKey)) fanoutBurst.set(fanoutKey, new Set());
    for (const sighting of row.seenMessage ?? []) fanoutBurst.get(fanoutKey).add(sighting.file);
    if (!perMessage.has(row.id)) perMessage.set(row.id, new Set());
    perMessage.get(row.id).add(row.recipient);
  }
  for (const recipients of perMessage.values()) if (recipients.size > 1) multiRecipient += 1;
  const bursts = [...burstByRecipientSecond.values()].filter((n) => n > 1).sort((a, b) => a - b);
  const seenBursts = [...seenBurst.values()].map((ids) => ids.size).filter((n) => n > 1).sort((a, b) => a - b);
  const fanouts = [...fanoutBurst.values()].map((files) => files.size).filter((n) => n > 1).sort((a, b) => a - b);
  const stats = (values) => ({
    samples: values.length,
    p50: percentile(values, 50),
    p90: percentile(values, 90),
    p99: percentile(values, 99),
    max: values.length > 0 ? Math.max(...values) : null,
  });
  return {
    messages: perMessage.size,
    recipientRows: rows.length,
    multiRecipientMessages: multiRecipient,
    verdicts,
    modeCounts,
    byMode: {
      dm: { verdicts: byMode.dm, deliveryLagSeconds: stats(modeLag.dm), seenLagSeconds: stats(modeSeenLag.dm) },
      room: { verdicts: byMode.room, deliveryLagSeconds: stats(modeLag.room), seenLagSeconds: stats(modeSeenLag.room) },
    },
    deliveryLagSeconds: stats(lag),
    seenLagSeconds: stats(seenLag),
    flood: {
      receiptBursts: bursts.length,
      largestReceiptBurst: bursts.length > 0 ? bursts[bursts.length - 1] : 0,
      seenBursts: seenBursts.length,
      largestSeenBurst: seenBursts.length > 0 ? seenBursts[seenBursts.length - 1] : 0,
      p50SeenBurst: percentile(seenBursts, 50),
      p99SeenBurst: percentile(seenBursts, 99),
      fanoutSightings: fanouts.length,
      largestFanout: fanouts.length > 0 ? fanouts[fanouts.length - 1] : 0,
    },
    bodyMatch: { mismatched: mismatchedBodies, unknown: unknownBodies },
  };
}

export async function run(options = {}) {
  const base = options.base ?? resolveBase();
  const roots = options.sessions ?? defaultSessionRoots();
  const ids = options.ids ?? [];
  let scanned = 0;
  let skippedHugeLines = 0;
  let sessions;
  let indexBuiltAt = 0;
  const cacheFile = options.indexFile;
  const cached = cacheFile ? readJson(cacheFile) : null;
  if (cached?.index != null) {
    sessions = new Map(cached.index);
    scanned = cached.scanned ?? 0;
    skippedHugeLines = cached.skippedHugeLines ?? 0;
    indexBuiltAt = typeof cached.builtAt === "number" ? cached.builtAt : 0;
  } else {
    ({ index: sessions, scanned, skippedHugeLines } = await indexSessions(roots, { days: options.days }));
    indexBuiltAt = Date.now();
    if (cacheFile) {
      try {
        fs.writeFileSync(cacheFile, JSON.stringify({ builtAt: indexBuiltAt, scanned, skippedHugeLines, index: [...sessions] }));
      } catch {
        /* a cache that cannot be written is not a failed report */
      }
    }
  }
  const copies = indexCopies(base);
  const since = options.since ? Date.parse(options.since) : null;
  let wanted = ids.length > 0 ? ids : listReceiptIds(base);
  if (ids.length > 0) {
    wanted = wanted.map((prefix) => {
      const hit = [...new Set([...listReceiptIds(base), ...copies.keys()])].filter((id) => id.startsWith(prefix));
      return hit.length > 0 ? hit[0] : prefix;
    });
  }
  const rows = [];
  const cutoff = options.days > 0 ? Date.now() - options.days * 86_400_000 : 0;
  for (const id of wanted) {
    const messageRows = rowsFor(base, copies, sessions, id, { cutoff, indexBuiltAt });
    for (const row of messageRows) {
      if (since != null && row.queuedAt != null && Date.parse(row.queuedAt) < since) continue;
      rows.push(row);
    }
  }
  return {
    base,
    sessionRoots: roots,
    transcriptsScanned: scanned,
    indexBuiltAt,
    skippedHugeLines,
    rows,
    summary: aggregate(rows),
  };
}

function printHuman(report, options) {
  const { rows, summary } = report;
  if (rows.length === 0) {
    console.log("no messages matched");
    return;
  }
  if (options.ids?.length > 0) {
    for (const row of rows) {
      console.log(`${row.id} → ${row.recipient}`);
      console.log(`  mode          ${row.mode}${row.room ? ` (room ${row.room})` : ""}`);
      console.log(`  queuedAt      ${row.queuedAt ?? "?"}`);
      console.log(
        `  receipt       ${row.receiptDeliveredAt ?? "no deliveredAt"}${row.injectedAt ? ` (injected ${row.injectedAt})` : ""}`,
      );
      if (row.archiveDeliveredAt && row.archiveDeliveredAt !== row.receiptDeliveredAt) {
        console.log(`  archive       ${row.archiveDeliveredAt}`);
      }
      console.log(`  copy on disk  ${row.where ?? "none"}`);
      console.log(
        `  session seen  ${row.seen.length === 0 ? "no" : `${row.seen.length} sighting(s), first ${row.seen[0].at} in ${path.basename(path.dirname(row.seen[0].file))}`}`,
      );
      console.log(`  body          ${row.bodyMatch}`);
      console.log(
        `  lag           ${row.deliveryLagSeconds == null ? "—" : `${row.deliveryLagSeconds.toFixed(3)} s`}${row.seenLagSeconds == null ? "" : ` (seen ${row.seenLagSeconds.toFixed(3)} s)`}`,
      );
      console.log(
        `  verdict       ${row.verdict}${row.ageSeconds != null ? ` · ${(row.ageSeconds / 3600).toFixed(1)} h old` : ""}${row.beyondWindow ? " · beyond transcript window" : ""}${row.afterIndex ? " · after the index snapshot" : ""}`,
      );
    }
    return;
  }
  console.log(`store            ${report.base}`);
  console.log(
    `transcripts      ${report.transcriptsScanned} file(s) under ${report.sessionRoots.length} root(s)` +
      (report.skippedHugeLines > 0 ? `, ${report.skippedHugeLines} over-long line(s) skipped` : ""),
  );
  console.log(`messages         ${summary.messages} (${summary.recipientRows} recipient rows, ${summary.multiRecipientMessages} multi-recipient)`);
  console.log("");
  for (const [verdict, count] of Object.entries(summary.verdicts).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${verdict.padEnd(22)} ${count}`);
  }
  console.log("");
  for (const mode of ["dm", "room"]) {
    const part = summary.byMode[mode];
    const verdicts = Object.entries(part.verdicts)
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => `${name}=${count}`)
      .join(" ");
    const d = part.deliveryLagSeconds;
    const s = part.seenLagSeconds;
    console.log(`  ${mode.padEnd(5)} delivered→ ${verdicts || "none"}`);
    console.log(`        handoff n=${d.samples} p50=${fmt(d.p50)} p90=${fmt(d.p90)} p99=${fmt(d.p99)} max=${fmt(d.max)}`);
    console.log(`        in-sess n=${s.samples} p50=${fmt(s.p50)} p90=${fmt(s.p90)} p99=${fmt(s.p99)} max=${fmt(s.max)}`);
  }
  console.log("");
  const lag = summary.deliveryLagSeconds;
  console.log(`queued→delivered  n=${lag.samples} p50=${fmt(lag.p50)} p90=${fmt(lag.p90)} p99=${fmt(lag.p99)} max=${fmt(lag.max)}`);
  const seen = summary.seenLagSeconds;
  console.log(`queued→in session n=${seen.samples} p50=${fmt(seen.p50)} p90=${fmt(seen.p90)} p99=${fmt(seen.p99)} max=${fmt(seen.max)}`);
  console.log(
    `flood             receipts: ${summary.flood.receiptBursts} burst(s), largest ${summary.flood.largestReceiptBurst}; ` +
      `attributed session sightings: ${summary.flood.seenBursts} burst(s), largest ${summary.flood.largestSeenBurst}, ` +
      `p50 ${summary.flood.p50SeenBurst ?? 0}, p99 ${summary.flood.p99SeenBurst ?? 0}; ` +
      `fan-out bunches: ${summary.flood.fanoutSightings}, largest ${summary.flood.largestFanout}`,
  );
  console.log(`body              mismatched ${summary.bodyMatch.mismatched}, unverifiable ${summary.bodyMatch.unknown}`);
  if (options.verbose) {
    for (const row of rows) {
      console.log(`  ${row.id} ${row.recipient} ${row.mode} ${row.verdict} queued=${row.queuedAt} delivered=${row.deliveredAt ?? "—"}`);
    }
  }
}

function fmt(value) {
  return value == null ? "—" : `${value.toFixed(3)}s`;
}

function parseArgs(argv) {
  const options = { ids: [], sessions: [], days: 30, json: false, verbose: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => argv[++i];
    if (arg === "--base") options.base = value();
    else if (arg === "--sessions") options.sessions.push(value());
    else if (arg === "--days") options.days = Number(value());
    else if (arg === "--since") options.since = value();
    else if (arg === "--json") options.json = true;
    else if (arg === "--index") options.indexFile = value();
    else if (arg === "--verbose") options.verbose = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg.startsWith("-")) throw new Error(`unknown option ${arg}`);
    else options.ids.push(arg);
  }
  if (options.sessions.length === 0) delete options.sessions;
  return options;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(String(error.message ?? error));
    process.exit(2);
  }
  if (options.help) {
    console.log(fs.readFileSync(new URL(import.meta.url), "utf8").split("*/")[0]);
    return;
  }
  for (const id of options.ids) {
    if (!/^[0-9a-f-]{8,}$/i.test(id)) {
      console.error(`not a message id: ${id}`);
      process.exit(2);
    }
  }
  const report = await run(options);
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else printHuman(report, options);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error?.stack ?? String(error));
    process.exit(2);
  });
}
