/**
 * pi-rooms CLI — the store's second entry point, for NON-PI consumers.
 *
 * The extension owns this format; this file owns nothing. Every read and write here
 * goes through `src/store.ts` (posts, inbox, presence, receipts), `src/pins.ts`
 * (identity) and `src/config.ts`, so a consumer that execs this CLI and a pi lane
 * that loads the extension are talking to one store with one implementation. A
 * second copy of the layout in another language is the defect this exists to
 * prevent.
 *
 * What is deliberately NOT here:
 *
 * - No sequence number for an inbox. `read inbox --since` is REFUSED (exit 2)
 *   rather than accepted and ignored: the inbox has no seq space, and inventing
 *   one would be the migration the operator ruled out. Delivery is the move from
 *   `inbox/<name>/` to `inbox/<name>/read/`, and `--claim` is that move.
 * - No wake, no keeper, no session. A DM to a hibernated lane stays queued; the
 *   CLI is not a session and must not spawn infrastructure on the operator's
 *   behalf.
 * - No pin claiming on read paths. A one-shot process that stamped a pin would
 *   leave a dead proc identity in `names.json`, which is exactly what makes the
 *   extension refuse the pin for the lane that owns it. `whoami` resolves,
 *   read-only; `register --claim-pin` is the one explicit opt-in.
 *
 * Output: every verb except `watch` prints exactly ONE compact JSON object on
 * stdout (success or failure), so a consumer parses stdout or reads the exit code.
 * `watch` prints one JSON object per line and nothing else on stdout; its errors go
 * to stderr with the exit code carrying the class.
 *
 * Exit codes (distinct on purpose — do not collapse them):
 *   0  data returned / messages present
 *   1  refused: a well-formed request the store or identity policy declined
 *      (name held by a live process, not a room member)
 *   2  usage error (bad flags, missing arguments, unknown room, invalid name,
 *      `read inbox --since`)
 *   3  NO NEW MESSAGES — the store is healthy and empty since the cursor
 *   4  STORE UNAVAILABLE — base missing, unreadable, or a write that cannot run
 */

import * as fs from "node:fs";
import { randomUUID } from "node:crypto";

import {
  JOIN_EVENT_TEXT,
  LEAVE_EVENT_TEXT,
  appendPost,
  archive,
  bootId,
  defaultName,
  deliver,
  drain,
  isAlive,
  isRegistrationLive,
  isValidName,
  isValidRoom,
  listRooms,
  procIdentity,
  readPosts,
  readReceipts,
  readRegistration,
  readRoster,
  readRoom,
  register,
  resolveBase,
  resolvePaths,
  roomSeq,
  sanitize,
  slugify,
  uniqueMembers,
  type Delivery,
  type NumberedPost,
  type Paths,
  type Registration,
} from "./store.ts";
import { claimPin, resolvePin } from "./pins.ts";
import { loadConfig } from "./config.ts";

export const EXIT = {
  OK: 0,
  REFUSED: 1,
  USAGE: 2,
  NO_NEW: 3,
  STORE_UNAVAILABLE: 4,
} as const;

export interface CliIO {
  out: (line: string) => void;
  err: (line: string) => void;
  cwd: string;
  env: NodeJS.ProcessEnv;
  readStdin: () => string;
  now: () => Date;
}

function defaultIO(): CliIO {
  return {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    cwd: process.cwd(),
    env: process.env,
    readStdin: () => fs.readFileSync(0, "utf8"),
    now: () => new Date(),
  };
}

const USAGE = `pi-rooms — a CLI over the existing pi-rooms store (non-pi consumers).

  whoami                       this process's name, how it resolved, whether it is registered
  register [--pid N]           claim/refresh registry/<name>.json; refuses a name a live process holds
  dm <to> <body>               direct message (comma-separate recipients; body "-" reads stdin)
  post <room> <body>           post into a room you are a member of
  read <room> [--since N]      room posts with seq > N (exclusive), oldest first
  read inbox [--claim]         undelivered messages; --claim moves them to read/ (the receipt)
  list                         live agents, stale registrations, and rooms with post counts
  watch [--room R [--since N]] line-delimited JSON, forever
  watch [--inbox NAME]         watch an inbox instead (--claim makes delivery durable)

Options: --name NAME  --cwd PATH  --json (accepted; output is always JSON)
         --limit N    --poll-ms MS  --once  --claim  --claim-pin  --pid N

Exit codes: 0 data, 1 refused, 2 usage, 3 NO NEW MESSAGES, 4 STORE UNAVAILABLE.
There is NO sequence number for an inbox: \`read inbox --since\` is refused, because
delivery is the move into read/ and inventing a cursor would migrate the store.
`;

class UsageError extends Error {}
class StoreUnavailable extends Error {}

const COMMON: Record<string, "value" | "bool"> = {
  "--json": "bool",
  "--name": "value",
  "--cwd": "value",
};

interface Parsed {
  positionals: string[];
  values: Record<string, string>;
  bools: Record<string, boolean>;
}

function parse(argv: string[], spec: Record<string, "value" | "bool">): Parsed {
  const allowed: Record<string, "value" | "bool"> = { ...COMMON, ...spec };
  const positionals: string[] = [];
  const values: Record<string, string> = {};
  const bools: Record<string, boolean> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      bools["--help"] = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const flag = eq === -1 ? arg : arg.slice(0, eq);
      const inline = eq === -1 ? null : arg.slice(eq + 1);
      const kind = allowed[flag];
      if (kind == null) throw new UsageError(`unknown flag ${flag}`);
      if (kind === "bool") {
        if (inline != null) throw new UsageError(`${flag} takes no value`);
        bools[flag] = true;
        continue;
      }
      const value = inline ?? (argv[++index] as string | undefined);
      if (value == null) throw new UsageError(`${flag} needs a value`);
      values[flag] = value;
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, values, bools };
}

function requireStore(base: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(base);
  } catch (error) {
    throw new StoreUnavailable(`${base}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
  }
  if (!stat.isDirectory()) throw new StoreUnavailable(`${base} is not a directory`);
  try {
    fs.readdirSync(base);
  } catch (error) {
    throw new StoreUnavailable(`${base}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
  }
}

function intArg(value: string | undefined, flag: string, min: number): number | null {
  if (value == null) return null;
  if (!/^\d+$/.test(value.trim())) throw new UsageError(`${flag} must be an integer, got ${JSON.stringify(value)}`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min) throw new UsageError(`${flag} must be >= ${min}`);
  return parsed;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = (value ?? "").trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

interface Identity {
  name: string;
  source: "flag" | "env" | "pin-session" | "pin-pane" | "pin-cwd" | "derived";
  pinKey: string | null;
  rejected: { key: string; reason: string } | null;
  cwd: string;
}

/**
 * The extension's own resolution order, against the existing names.json.
 *
 * Read-only by construction: `resolvePin` never writes, and the result says what
 * would have applied. Claiming a pin is a separate, explicit act because this is a
 * one-shot process — see `register --claim-pin`.
 */
function resolveIdentity(
  paths: Paths,
  o: CliIO,
  requested: { name?: string; cwd?: string; pid?: number } = {},
): Identity {
  const cwd = requested.cwd ?? o.cwd;
  const explicit = nonEmpty(requested.name);
  if (explicit != null) {
    const slug = slugify(explicit);
    if (!isValidName(slug)) {
      throw new UsageError(`--name ${JSON.stringify(explicit)} is not a valid name (lowercase letters, digits, dash, underscore)`);
    }
    return { name: slug, source: "flag", pinKey: null, rejected: null, cwd };
  }
  for (const key of ["PI_ROOMS_NAME", "PI_AGENT_NAME"] as const) {
    const value = nonEmpty(o.env[key]);
    if (value == null) continue;
    const slug = slugify(value);
    if (isValidName(slug)) return { name: slug, source: "env", pinKey: null, rejected: null, cwd };
  }
  const resolved = resolvePin(paths, {
    sessionId: nonEmpty(o.env.PI_SESSION_ID),
    paneId: nonEmpty(o.env.HERDR_PANE_ID),
    cwd,
    pid: requested.pid ?? process.pid,
  });
  if (resolved != null && resolved.name.length > 0) {
    const prefix = resolved.key.split(":")[0];
    const source = prefix === "session" ? "pin-session" : prefix === "pane" ? "pin-pane" : "pin-cwd";
    return { name: resolved.name, source, pinKey: resolved.key, rejected: resolved.rejected ?? null, cwd };
  }
  return {
    name: defaultName(cwd, o.env),
    source: "derived",
    pinKey: null,
    rejected: resolved?.rejected ?? null,
    cwd,
  };
}

/** The live registration of `name` when it belongs to a DIFFERENT process. */
function foreignHolder(paths: Paths, name: string, pid: number): Registration | null {
  const registration = readRegistration(paths, name);
  if (registration == null) return null;
  if (!isRegistrationLive(registration)) return null;
  return registration.pid === pid ? null : registration;
}

function respond(o: CliIO, code: number, body: Record<string, unknown>): number {
  o.out(JSON.stringify(body));
  return code;
}

function refuse(o: CliIO, verb: string, code: number, kind: string, message: string): number {
  o.out(JSON.stringify({ ok: false, verb, error: { kind, message } }));
  o.err(`${verb}: ${message}`);
  return code;
}

function messageBody(o: CliIO, parts: string[]): string {
  if (parts.length === 0) throw new UsageError("a body is required (use - to read it from stdin)");
  if (parts.length === 1 && parts[0] === "-") {
    return o.readStdin().replace(/\r\n/g, "\n").replace(/\n+$/, "");
  }
  // An unquoted body is joined with single spaces; quote it (or use stdin) when
  // whitespace is significant.
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// Verbs
// ---------------------------------------------------------------------------

function whoami(o: CliIO, paths: Paths, base: string, argv: string[]): number {
  const parsed = parse(argv, { "--pid": "value" });
  const targetPid = targetPidArg(parsed.values["--pid"]);
  requireStore(base);
  const identity = resolveIdentity(paths, o, {
    name: parsed.values["--name"],
    cwd: parsed.values["--cwd"],
    pid: targetPid,
  });
  const registration = readRegistration(paths, identity.name);
  const live = registration != null && isRegistrationLive(registration);
  return respond(o, EXIT.OK, {
    ok: true,
    verb: "whoami",
    name: identity.name,
    source: identity.source,
    pin: identity.pinKey,
    rejected: identity.rejected,
    registered: live,
    self: live && registration.pid === targetPid,
    holderPid: live ? registration.pid : null,
    pid: targetPid,
    cwd: identity.cwd,
    base,
  });
}

function registerCmd(o: CliIO, paths: Paths, base: string, argv: string[]): number {
  const parsed = parse(argv, { "--pid": "value", "--claim-pin": "bool" });
  const targetPid = targetPidArg(parsed.values["--pid"]);
  requireStore(base);
  if (targetPid !== process.pid && !isAlive(targetPid)) {
    throw new UsageError(`--pid ${targetPid} is not a live process`);
  }
  const identity = resolveIdentity(paths, o, {
    name: parsed.values["--name"],
    cwd: parsed.values["--cwd"],
    pid: targetPid,
  });
  const holder = foreignHolder(paths, identity.name, targetPid);
  if (holder != null) {
    return refuse(
      o,
      "register",
      EXIT.REFUSED,
      "refused",
      `${identity.name} is held by live pid ${holder.pid}; refusing to register over it (let liveness prune a dead holder, or choose another name)`,
    );
  }
  const existing = readRegistration(paths, identity.name);
  const at = o.now().toISOString();
  const entry: Registration = {
    name: identity.name,
    pid: targetPid,
    cwd: identity.cwd,
    bootId: bootId() ?? undefined,
    procId: procIdentity(targetPid) ?? undefined,
    paneId: nonEmpty(o.env.HERDR_PANE_ID),
    tabId: nonEmpty(o.env.HERDR_TAB_ID),
    workspaceId: nonEmpty(o.env.HERDR_WORKSPACE_ID),
    sessionId: nonEmpty(o.env.PI_SESSION_ID),
    model: nonEmpty(o.env.PI_MODEL),
    startedAt: existing != null && existing.pid === targetPid ? existing.startedAt : at,
    updatedAt: at,
  };
  try {
    register(paths, entry);
  } catch (error) {
    throw new StoreUnavailable(String((error as Error).message ?? error));
  }
  let pinClaimed = false;
  if (parsed.bools["--claim-pin"]) {
    const claimed = claimPin(paths, {
      sessionId: nonEmpty(o.env.PI_SESSION_ID),
      paneId: nonEmpty(o.env.HERDR_PANE_ID),
      cwd: identity.cwd,
      pid: targetPid,
    });
    pinClaimed = claimed?.claimed === true;
  }
  return respond(o, EXIT.OK, {
    ok: true,
    verb: "register",
    name: identity.name,
    source: identity.source,
    pid: targetPid,
    registered: true,
    created: existing == null || existing.pid !== targetPid,
    pinClaimed,
  });
}

/** `--pid` is the new-registration target; it defaults to this process. */
function targetPidArg(raw: string | undefined): number {
  if (raw == null) return process.pid;
  if (!/^\d+$/.test(raw.trim())) throw new UsageError(`--pid must be an integer, got ${JSON.stringify(raw)}`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new UsageError("--pid must be a positive integer");
  return parsed;
}

function dmCmd(o: CliIO, paths: Paths, base: string, argv: string[]): number {
  const parsed = parse(argv, {});
  const [toRaw, ...bodyParts] = parsed.positionals;
  if (toRaw == null) throw new UsageError("dm needs <to> <body>");
  const bodyText = messageBody(o, bodyParts);
  requireStore(base);
  const identity = resolveIdentity(paths, o, { name: parsed.values["--name"], cwd: parsed.values["--cwd"] });
  const holder = foreignHolder(paths, identity.name, process.pid);
  if (holder != null) {
    return refuse(
      o,
      "dm",
      EXIT.REFUSED,
      "refused",
      `${identity.name} is held by live pid ${holder.pid}; refusing to send under a name this process does not hold`,
    );
  }
  const recipients = uniqueMembers(toRaw.split(",").map((part) => part.trim()));
  if (recipients.length === 0) throw new UsageError(`no valid recipient in ${JSON.stringify(toRaw)}`);
  const config = loadConfig(paths);
  const text = sanitize(bodyText, config.maxMessageChars);
  if (text.trim().length === 0) throw new UsageError("the message is empty after sanitising");
  const sentAt = o.now().toISOString();
  const message: Delivery = {
    id: randomUUID(),
    from: identity.name,
    to: recipients,
    text,
    sentAt,
  };
  let written: string[];
  try {
    written = deliver(paths, message);
  } catch (error) {
    throw new StoreUnavailable(String((error as Error).message ?? error));
  }
  if (written.length === 0) {
    return refuse(o, "dm", EXIT.USAGE, "usage", `nothing to deliver: every recipient was invalid or you (${identity.name})`);
  }
  const live = new Set(readRoster(paths).filter((entry) => entry.gone == null).map((entry) => entry.name));
  const absent = written.filter((name) => !live.has(name));
  const receipts: Record<string, { state: "queued" | "delivered"; at: string }> = {};
  const record = readReceipts(paths, message.id);
  for (const name of written) {
    const receipt = record?.receipts[name];
    receipts[name] = receipt?.deliveredAt != null
      ? { state: "delivered", at: receipt.deliveredAt }
      : { state: "queued", at: receipt?.queuedAt ?? sentAt };
  }
  return respond(o, EXIT.OK, {
    ok: true,
    verb: "dm",
    id: message.id,
    from: identity.name,
    to: recipients,
    written,
    absent,
    receipts,
  });
}

function postCmd(o: CliIO, paths: Paths, base: string, argv: string[]): number {
  const parsed = parse(argv, {});
  const [roomRaw, ...bodyParts] = parsed.positionals;
  if (roomRaw == null) throw new UsageError("post needs <room> <body>");
  const bodyText = messageBody(o, bodyParts);
  const name = slugify(roomRaw);
  if (!isValidRoom(name)) throw new UsageError(`room names are up to 32 lowercase letters, digits, dash or underscore (got ${JSON.stringify(roomRaw)})`);
  requireStore(base);
  const identity = resolveIdentity(paths, o, { name: parsed.values["--name"], cwd: parsed.values["--cwd"] });
  const holder = foreignHolder(paths, identity.name, process.pid);
  if (holder != null) {
    return refuse(
      o,
      "post",
      EXIT.REFUSED,
      "refused",
      `${identity.name} is held by live pid ${holder.pid}; refusing to post under a name this process does not hold`,
    );
  }
  const room = readRoom(paths, name);
  if (room == null) throw new UsageError(`room ${name} does not exist`);
  if (!room.members.includes(identity.name)) {
    return refuse(o, "post", EXIT.REFUSED, "refused", `${identity.name} is not a member of ${name}`);
  }
  const config = loadConfig(paths);
  const text = sanitize(bodyText, config.maxMessageChars);
  if (text.trim().length === 0) throw new UsageError("the message is empty after sanitising");
  const recipients = room.members.filter((member) => member !== identity.name);
  const at = o.now().toISOString();
  let seq: number;
  try {
    seq = appendPost(paths, name, { from: identity.name, text, sentAt: at, recipients });
  } catch (error) {
    throw new StoreUnavailable(String((error as Error).message ?? error));
  }
  const message: Delivery = {
    id: randomUUID(),
    from: identity.name,
    to: recipients,
    text,
    sentAt: at,
    room: name,
    roomSeq: seq,
  };
  let written: string[] = [];
  try {
    written = deliver(paths, message);
  } catch {
    // The post is in the room log already; a fan-out failure must not pretend the
    // post did not happen. Report the seq and name the delivery gap.
    written = [];
  }
  const live = new Set(readRoster(paths).filter((entry) => entry.gone == null).map((entry) => entry.name));
  return respond(o, EXIT.OK, {
    ok: true,
    verb: "post",
    room: name,
    seq,
    id: message.id,
    from: identity.name,
    recipients,
    written,
    absent: written.filter((recipient) => !live.has(recipient)),
  });
}

function readCmd(o: CliIO, paths: Paths, base: string, argv: string[]): number {
  const parsed = parse(argv, { "--since": "value", "--limit": "value", "--claim": "bool" });
  const target = parsed.positionals[0];
  if (target == null) throw new UsageError("read needs <room>, `inbox`, or `room <name>`");
  if (target === "inbox") return readInbox(o, paths, base, parsed);
  // Refused rather than ignored: a room post is not consumed, it is read by
  // cursor, and silently accepting this flag would tell a consumer it had
  // discharged a post it may read again.
  if (parsed.bools["--claim"]) {
    throw new UsageError("--claim applies only to `read inbox`: a room post is not consumed, it is read by cursor");
  }
  const roomArg = target === "room" ? parsed.positionals[1] : target;
  if (roomArg == null) throw new UsageError("read room needs a room name");
  return readRoomHistory(o, paths, base, parsed, roomArg);
}

function readRoomHistory(o: CliIO, paths: Paths, base: string, parsed: Parsed, roomRaw: string): number {
  const name = slugify(roomRaw);
  if (!isValidRoom(name)) throw new UsageError(`room names are up to 32 lowercase letters, digits, dash or underscore (got ${JSON.stringify(roomRaw)})`);
  const since = intArg(parsed.values["--since"], "--since", 0) ?? 0;
  const limit = intArg(parsed.values["--limit"], "--limit", 1) ?? Number.MAX_SAFE_INTEGER;
  requireStore(base);
  if (readRoom(paths, name) == null) throw new UsageError(`room ${name} does not exist`);
  const posts = readPosts(paths, name, since, limit).map((post) => ({
    room: name,
    seq: post.seq,
    id: post.id ?? null,
    from: post.from,
    kind: post.kind ?? "message",
    body: post.text,
    at: post.sentAt,
    recipients: post.recipients ?? [],
  }));
  return respond(o, posts.length > 0 ? EXIT.OK : EXIT.NO_NEW, {
    ok: true,
    verb: "read",
    room: name,
    since,
    total: roomSeq(paths, name),
    posts,
  });
}

function readInbox(o: CliIO, paths: Paths, base: string, parsed: Parsed): number {
  if (parsed.values["--since"] != null) {
    throw new UsageError(
      "read inbox takes no --since: an inbox has NO sequence number. Delivery is the move of a message file into inbox/<name>/read/, " +
        "so the undelivered files themselves are the queue — read them, then pass --claim to make the delivery durable.",
    );
  }
  requireStore(base);
  const identity = resolveIdentity(paths, o, { name: parsed.values["--name"], cwd: parsed.values["--cwd"] });
  const holder = foreignHolder(paths, identity.name, process.pid);
  if (holder != null) {
    return refuse(
      o,
      "read",
      EXIT.REFUSED,
      "refused",
      `inbox ${identity.name} is held by live pid ${holder.pid}; refusing to read or claim another process's mail`,
    );
  }
  const claim = parsed.bools["--claim"] === true;
  const pending = drain(paths, identity.name, { repair: false });
  const messages: Record<string, unknown>[] = [];
  for (const entry of pending) {
    if (claim) {
      let won = false;
      try {
        won = archive(paths, identity.name, entry.file, entry.message);
      } catch (error) {
        throw new StoreUnavailable(String((error as Error).message ?? error));
      }
      if (!won) continue; // another consumer moved it first
    }
    messages.push(inboxMessage(entry.message));
  }
  return respond(o, messages.length > 0 ? EXIT.OK : EXIT.NO_NEW, {
    ok: true,
    verb: "read",
    inbox: identity.name,
    claimed: claim,
    count: messages.length,
    messages,
  });
}

function inboxMessage(message: Delivery): Record<string, unknown> {
  return {
    id: message.id,
    kind: message.room != null ? "post" : "dm",
    room: message.room ?? null,
    seq: message.roomSeq ?? null,
    from: message.from,
    body: message.text,
    at: message.sentAt,
    queuedAt: message.queuedAt ?? null,
    replyTo: message.replyTo ?? null,
    recipients: message.to ?? [],
  };
}

function listCmd(o: CliIO, paths: Paths, base: string): number {
  requireStore(base);
  const roster = readRoster(paths);
  const agents = roster
    .filter((entry) => entry.gone == null)
    .map((entry) => ({
      name: entry.name,
      pid: entry.pid,
      cwd: entry.cwd,
      paneId: entry.paneId ?? null,
      sessionId: entry.sessionId ?? null,
      startedAt: entry.startedAt,
      updatedAt: entry.updatedAt,
    }));
  const stale = roster
    .filter((entry) => entry.gone != null)
    .map((entry) => ({ name: entry.name, pid: entry.pid, cwd: entry.cwd, gone: entry.gone }));
  const rooms = listRooms(paths).map((room) => ({
    name: room.name,
    members: room.members,
    createdBy: room.createdBy,
    createdAt: room.createdAt,
    posts: roomSeq(paths, room.name),
  }));
  return respond(o, EXIT.OK, { ok: true, verb: "list", base, agents, stale, rooms });
}

function roomEvent(room: string, post: NumberedPost): Record<string, unknown> {
  const kind =
    post.kind === "event"
      ? post.text === JOIN_EVENT_TEXT
        ? "join"
        : post.text === LEAVE_EVENT_TEXT
          ? "leave"
          : "post"
      : "post";
  return {
    kind,
    room,
    seq: post.seq,
    id: post.id ?? null,
    from: post.from,
    body: post.text,
    at: post.sentAt,
  };
}

function inboxEvent(message: Delivery): Record<string, unknown> {
  return {
    kind: message.room != null ? "post" : "dm",
    room: message.room ?? null,
    seq: message.roomSeq ?? null,
    id: message.id,
    from: message.from,
    body: message.text,
    at: message.sentAt,
  };
}

async function watchCmd(o: CliIO, paths: Paths, base: string, argv: string[]): Promise<number> {
  const parsed = parse(argv, {
    "--room": "value",
    "--inbox": "value",
    "--since": "value",
    "--claim": "bool",
    "--once": "bool",
    "--poll-ms": "value",
  });
  const roomRaw = parsed.values["--room"];
  const inboxRaw = parsed.values["--inbox"];
  const sinceRaw = parsed.values["--since"];
  if (roomRaw != null && inboxRaw != null) throw new UsageError("watch takes --room OR --inbox, not both");
  if (parsed.bools["--claim"] && roomRaw != null) throw new UsageError("--claim applies only to an inbox: a room post is not consumed, it is read by cursor");
  if (sinceRaw != null && inboxRaw != null) {
    throw new UsageError(
      "watch --inbox takes no --since: an inbox has NO sequence number. The undelivered files are the queue; --claim moves them into read/.",
    );
  }
  if (sinceRaw != null && roomRaw == null) throw new UsageError("--since applies only to --room (an inbox has no sequence number)");
  const since = intArg(sinceRaw, "--since", 0) ?? 0;
  requireStore(base);
  const once = parsed.bools["--once"] === true;
  const config = loadConfig(paths);
  const pollMs = Math.max(25, intArg(parsed.values["--poll-ms"], "--poll-ms", 1) ?? config.pollMs);

  if (roomRaw != null) {
    const name = slugify(roomRaw);
    if (!isValidRoom(name)) throw new UsageError(`room names are up to 32 lowercase letters, digits, dash or underscore (got ${JSON.stringify(roomRaw)})`);
    if (readRoom(paths, name) == null) throw new UsageError(`room ${name} does not exist`);
    let cursor = since;
    const scan = (): number => {
      requireStore(base);
      const posts = readPosts(paths, name, cursor, Number.MAX_SAFE_INTEGER);
      for (const post of posts) {
        o.out(JSON.stringify(roomEvent(name, post)));
        cursor = post.seq;
      }
      return posts.length;
    };
    if (once) return scan() > 0 ? EXIT.OK : EXIT.NO_NEW;
    return forever(o, pollMs, scan);
  }

  const identity = resolveIdentity(paths, o, {
    name: parsed.values["--name"] ?? inboxRaw,
    cwd: parsed.values["--cwd"],
  });
  const holder = foreignHolder(paths, identity.name, process.pid);
  if (holder != null) {
    return refuse(
      o,
      "watch",
      EXIT.REFUSED,
      "refused",
      `inbox ${identity.name} is held by live pid ${holder.pid}; refusing to watch another process's mail`,
    );
  }
  const claim = parsed.bools["--claim"] === true;
  const seen = new Set<string>();
  const scan = (): number => {
    requireStore(base);
    const pending = drain(paths, identity.name, { repair: false });
    let emitted = 0;
    for (const entry of pending) {
      if (seen.has(entry.message.id)) continue;
      if (claim) {
        let won = false;
        try {
          won = archive(paths, identity.name, entry.file, entry.message);
        } catch (error) {
          throw new StoreUnavailable(String((error as Error).message ?? error));
        }
        if (!won) continue;
      }
      seen.add(entry.message.id);
      o.out(JSON.stringify(inboxEvent(entry.message)));
      emitted += 1;
    }
    return emitted;
  };
  if (once) return scan() > 0 ? EXIT.OK : EXIT.NO_NEW;
  return forever(o, pollMs, scan);
}

/**
 * Poll, emit, sleep — until SIGINT/SIGTERM, which is a clean exit (0).
 *
 * Polling rather than fs.watch on purpose: the config's `pollMs` exists for
 * filesystems where watch is unreliable, and a consumer that runs on one of those
 * should not need a second code path.
 */
async function forever(o: CliIO, pollMs: number, scan: () => number): Promise<number> {
  let stopped = false;
  let resolveStop: (() => void) | null = null;
  let wakeSleep: (() => void) | null = null;
  const stoppedPromise = new Promise<void>((resolve) => {
    resolveStop = resolve;
  });
  const stop = (): void => {
    stopped = true;
    resolveStop?.();
    wakeSleep?.();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    while (!stopped) {
      const emitted = scan();
      if (emitted > 0) {
        // Yield before draining again. A backlog is normally emptied by the next
        // scan, but a store that keeps producing (or a bug that keeps a cursor
        // still) must not starve the event loop: a signal handler that cannot run
        // turns a watcher into a process only SIGKILL can stop.
        await new Promise<void>((resolve) => setImmediate(resolve));
        continue;
      }
      await Promise.race([
        new Promise<void>((resolve) => {
          // The timer is cleared on a signal, so a stop does not wait out a poll
          // interval and does not keep the event loop alive after the loop exits.
          const timer = setTimeout(resolve, pollMs);
          wakeSleep = () => {
            clearTimeout(timer);
            resolve();
          };
        }),
        stoppedPromise,
      ]);
      wakeSleep = null;
    }
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
  return EXIT.OK;
}

// ---------------------------------------------------------------------------

export async function runCli(argv: string[], io: Partial<CliIO> = {}): Promise<number> {
  const o: CliIO = { ...defaultIO(), ...io };
  const [verb, ...rest] = argv;
  if (verb == null || verb === "-h" || verb === "--help" || verb === "help") {
    o.out(USAGE);
    return EXIT.OK;
  }
  if (rest.includes("-h") || rest.includes("--help")) {
    o.out(USAGE);
    return EXIT.OK;
  }
  const base = resolveBase(o.env);
  const paths = resolvePaths(base);
  try {
    switch (verb) {
      case "whoami":
        return whoami(o, paths, base, rest);
      case "register":
        return registerCmd(o, paths, base, rest);
      case "dm":
        return dmCmd(o, paths, base, rest);
      case "post":
        return postCmd(o, paths, base, rest);
      case "read":
        return readCmd(o, paths, base, rest);
      case "list":
        return listCmd(o, paths, base);
      case "watch":
        return await watchCmd(o, paths, base, rest);
      default:
        return refuse(o, verb, EXIT.USAGE, "usage", `unknown verb ${JSON.stringify(verb)}; try --help`);
    }
  } catch (error) {
    if (error instanceof UsageError) return refuse(o, verb, EXIT.USAGE, "usage", error.message);
    if (error instanceof StoreUnavailable) return refuse(o, verb, EXIT.STORE_UNAVAILABLE, "store-unavailable", error.message);
    return refuse(o, verb, EXIT.STORE_UNAVAILABLE, "internal", String((error as Error)?.stack ?? error));
  }
}
