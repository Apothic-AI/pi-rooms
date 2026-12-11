/**
 * Waking a hibernated lane.
 *
 * A pi-rooms message is a file. Nothing in pi-rooms is running inside a
 * hibernated lane, so the file alone cannot be read: something outside the lane
 * has to make it run again. The fixture here is that lane — a process that is
 * not started until a wake is requested, and that reads its inbox only after it
 * has been started. If the send path does not ask for a wake, the fixture is
 * never started and the message is never read; that is the failing state this
 * file exists to catch.
 *
 * Nothing here touches the machine's fleet: `rez` is a script in a temp
 * directory, every lane record is a JSON literal in that directory, and the
 * fixture lane reads a temp inbox. The real rez contract being mirrored is
 * `rez status <lane> --json` (exit 3 for an unknown lane) and
 * `rez wake <lane> --json` (writes a wake request, restores a dead keeper).
 *
 * The fake's `status` reply is pretty-printed (indented, multi-line) exactly
 * as the real binary emits it. A compact fake is what let swarm-ji5y through:
 * the parser read only the last line of stdout, which is the whole document
 * when it is compact and just `}` when it is pretty. The end-to-end arm
 * against the real binary lives in test/verify-rooms-wake.py.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import init from "../index.ts";
import { readReceipts, resolvePaths } from "../src/store.ts";

interface Harness {
  tools: Map<string, any>;
  handlers: Map<string, Function>;
}

function loadExtension(): Harness {
  for (const key of ["HERDR_PANE_ID", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID", "PI_SESSION_ID", "PI_AGENT_NAME"]) {
    delete process.env[key];
  }
  const recorded: Harness = { tools: new Map(), handlers: new Map() };
  const pi = {
    registerTool: (def: any) => recorded.tools.set(def.name, def),
    registerCommand: () => {},
    registerMessageRenderer: () => {},
    on: (event: string, handler: Function) => {
      recorded.handlers.set(event, handler);
      return () => {};
    },
    sendMessage: () => {},
    appendEntry: () => {},
  };
  init(pi as any);
  return recorded;
}

function ctx(cwd: string) {
  return { cwd, hasUI: false, ui: { setStatus: () => {}, notify: () => {} } } as any;
}

/** Poll for a condition; never a fixed sleep. Returns false on the deadline. */
async function until(predicate: () => boolean, deadlineMs = 4000): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

const FAKE_REZ = `#!/usr/bin/env node
// A stand-in for rez that speaks only the two calls pi-rooms makes.
// Control lives in $FAKE_REZ_CTL so the test can change a lane's state
// between sends without editing this file.
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const control = JSON.parse(fs.readFileSync(process.env.FAKE_REZ_CTL, "utf8"));
const argv = process.argv.slice(2);
const verb = argv[0];
const lane = argv[1];
fs.appendFileSync(control.calls, JSON.stringify(argv) + "\\n");
const record = control.states[lane];
if (verb === "status") {
  if (!record) {
    process.stdout.write(JSON.stringify({ error: "no such lane: " + lane, exit_code: 3 }) + "\\n");
    process.exit(3);
  }
  process.stdout.write(JSON.stringify({ lane, ...record }, null, 2) + "\\n");
  process.exit(0);
}
if (verb === "wake") {
  if (control.wake === "hang") {
    setInterval(() => {}, 1000);
  } else if (control.wake === "fail") {
    process.stdout.write(JSON.stringify({ error: control.wakeError || "keeper could not be restarted", exit_code: 5 }) + "\\n");
    process.exit(5);
  } else {
    // The keeper this wake restored is what starts the lane again. The wake
    // request carries no --message: pi-rooms' inbox file is the only copy.
    const child = spawn(process.execPath, [control.laneScript, control.dir], { detached: true, stdio: "ignore" });
    child.unref();
    process.stdout.write(JSON.stringify({ lane, state: "sleeping", woke: true, keeper_pid: child.pid, keeper_restored: true }) + "\\n");
    process.exit(0);
  }
} else {
process.stdout.write(JSON.stringify({ error: "unknown verb " + verb, exit_code: 2 }) + "\\n");
process.exit(2);
}
`;

const FIXTURE_LANE = `// A hibernated lane: not running until a wake starts it.
const fs = require("node:fs");
const path = require("node:path");
const [dir] = process.argv.slice(2);
const control = JSON.parse(fs.readFileSync(path.join(dir, "control.json"), "utf8"));
const inbox = path.join(control.rooms, "inbox", control.lane);
const read = path.join(inbox, "read");
fs.mkdirSync(read, { recursive: true });
const seen = [];
const started = Date.now();
(function poll() {
  let files = [];
  try {
    files = fs.readdirSync(inbox).filter((name) => name.endsWith(".json"));
  } catch {
    files = [];
  }
  for (const file of files) {
    const message = JSON.parse(fs.readFileSync(path.join(inbox, file), "utf8"));
    seen.push({ id: message.id, text: message.text });
    fs.renameSync(path.join(inbox, file), path.join(read, file));
  }
  if (seen.length > 0) {
    fs.writeFileSync(path.join(dir, "received.json"), JSON.stringify(seen));
    return;
  }
  if (Date.now() - started > 5000) {
    fs.writeFileSync(path.join(dir, "never-woke.json"), JSON.stringify({ reason: "nothing started me" }));
    return;
  }
  setTimeout(poll, 25);
})();
`;

interface Fixture {
  dir: string;
  bin: string;
  rooms: string;
  calls: () => string[][];
  received: () => { id: string; text: string }[] | null;
  setControl: (patch: Record<string, unknown>) => void;
  cleanup: () => void;
}

function fixture(t: any, lane = "fixture-lane"): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rooms-wake-"));
  const bin = path.join(dir, "bin");
  const rooms = path.join(dir, "rooms");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(dir, "work"), { recursive: true });
  const laneScript = path.join(dir, "lane.cjs");
  fs.writeFileSync(laneScript, FIXTURE_LANE);
  fs.writeFileSync(path.join(bin, "rez"), FAKE_REZ, { mode: 0o755 });
  const controlPath = path.join(dir, "control.json");
  const write = (control: Record<string, unknown>) => {
    fs.writeFileSync(
      controlPath,
      JSON.stringify({ dir, lane, laneScript, rooms, calls: path.join(dir, "calls.log"), ...control }),
    );
  };
  write({ states: { [lane]: { state: "sleeping", keeper_pid: null } }, wake: "start" });

  const savedPath = process.env.PATH;
  const savedRooms = process.env.PI_ROOMS_DIR;
  const savedCtl = process.env.FAKE_REZ_CTL;
  process.env.PATH = `${bin}:${savedPath ?? ""}`;
  process.env.PI_ROOMS_DIR = rooms;
  process.env.FAKE_REZ_CTL = controlPath;
  t.after(() => {
    process.env.PATH = savedPath;
    if (savedRooms == null) delete process.env.PI_ROOMS_DIR;
    else process.env.PI_ROOMS_DIR = savedRooms;
    if (savedCtl == null) delete process.env.FAKE_REZ_CTL;
    else process.env.FAKE_REZ_CTL = savedCtl;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return {
    dir,
    bin,
    rooms,
    calls: () => {
      try {
        return fs
          .readFileSync(path.join(dir, "calls.log"), "utf8")
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as string[]);
      } catch {
        return [];
      }
    },
    received: () => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, "received.json"), "utf8"));
      } catch {
        return null;
      }
    },
    setControl: (patch) => {
      const current = JSON.parse(fs.readFileSync(controlPath, "utf8"));
      write({ ...current, ...patch });
    },
    cleanup: () => {},
  };
}

async function openSender(fix: Fixture, name = "sender"): Promise<Harness> {
  process.env.PI_ROOMS_NAME = name;
  const ext = loadExtension();
  const cwd = path.join(fix.dir, "work");
  await ext.handlers.get("session_start")!({ reason: "startup" }, ctx(cwd));
  return ext;
}

async function send(ext: Harness, to: string, message: string, cwd: string) {
  const tool = ext.tools.get("rooms_dm");
  assert.ok(tool != null, "rooms_dm should be registered");
  return tool.execute("call-1", { to, message }, undefined, undefined, ctx(cwd));
}

function resultText(result: any): string {
  const content = result?.content ?? [];
  return content.map((part: any) => (typeof part === "string" ? part : part?.text ?? "")).join("\n");
}

test("a parked lane with no keeper is woken and reads the message", async (t) => {
  const fix = fixture(t);
  const ext = await openSender(fix);
  const cwd = path.join(fix.dir, "work");
  const result = await send(ext, "fixture-lane", "the build is red, please look", cwd);
  const body = resultText(result);

  // The fixture is only started by a wake: if nothing requested one it writes
  // never-woke.json and this fails on the message body, not on a timing quirk.
  const woke = await until(() => fix.received() != null || fs.existsSync(path.join(fix.dir, "never-woke.json")));
  const received = fix.received();
  assert.ok(
    received != null,
    `the sleeping fixture lane received nothing${fs.existsSync(path.join(fix.dir, "never-woke.json")) ? " (it was never started)" : " before the deadline"}. ` +
      `Sender saw: ${JSON.stringify(body)}`,
  );
  assert.equal(received!.length, 1, "exactly one copy of the message reached the lane");
  assert.equal(received![0].text, "the build is red, please look");

  // The wake is a start signal, not a second delivery: it must carry no
  // --message, or the lane would see the text twice (once from rez's prompt
  // queue, once from its pi-rooms inbox).
  const wake = fix.calls().find((argv) => argv[0] === "wake");
  assert.ok(wake != null, "a wake was requested");
  assert.ok(!wake!.includes("--message"), "the wake request carries no message body");

  // Receipt semantics are untouched: a wake is not an acknowledgement.
  const id = result.details?.id as string;
  const receipts = readReceipts(resolvePaths(process.env.PI_ROOMS_DIR!), id);
  assert.equal(receipts?.receipts["fixture-lane"]?.deliveredAt, undefined, "still queued, not delivered");
  assert.ok(receipts?.receipts["fixture-lane"]?.queuedAt, "queued timestamp recorded");
  assert.match(body, /fixture-lane/, "the sender is told what happened to the lane");
  assert.match(body, /not a delivery acknowledgement/i, "waking is not an ack");
  assert.ok(woke);
});

test("a parked lane whose keeper is alive gets no wake request", async (t) => {
  const fix = fixture(t);
  // Our own pid is alive, which is all pi-rooms checks for "the keeper is
  // polling this inbox". A keeper notices the file itself; a second request
  // written behind its back would wake the lane again after it sleeps.
  fix.setControl({ states: { "fixture-lane": { state: "sleeping", keeper_pid: process.pid } } });
  const ext = await openSender(fix);
  const cwd = path.join(fix.dir, "work");
  const body = resultText(await send(ext, "fixture-lane", "hello", cwd));
  const wakeCalls = fix.calls().filter((argv) => argv[0] === "wake");
  assert.deepEqual(wakeCalls, [], "no wake request is written while a keeper holds the pane");
  assert.match(body, /keeper/i, "the sender is told a keeper is watching the inbox");
  assert.match(body, /not a delivery acknowledgement/i);
});

test("a name that is not a lane is named in the sender's result", async (t) => {
  const fix = fixture(t);
  const ext = await openSender(fix);
  const cwd = path.join(fix.dir, "work");
  const body = resultText(await send(ext, "no-such-lane", "anyone there", cwd));
  assert.match(body, /no-such-lane/);
  assert.match(body, /not a hibernated lane/i);
  assert.match(body, /no such lane/, "rez's own reason is passed through");
  assert.deepEqual(
    fix.calls().map((argv) => argv[0]),
    ["status"],
    "an unknown name is never woken",
  );
});

test("a wake that fails is reported, and the message stays queued", async (t) => {
  const fix = fixture(t);
  fix.setControl({ wake: "fail", wakeError: "keeper could not be started in pane wX:p1" });
  const ext = await openSender(fix);
  const cwd = path.join(fix.dir, "work");
  const result = await send(ext, "fixture-lane", "hello", cwd);
  const body = resultText(result);
  assert.match(body, /wake failed/i);
  assert.match(body, /keeper could not be started in pane wX:p1/, "the reason is passed through");
  const receipts = readReceipts(resolvePaths(process.env.PI_ROOMS_DIR!), result.details?.id as string);
  assert.equal(receipts?.receipts["fixture-lane"]?.deliveredAt, undefined, "still queued");
});

test("a wake that hangs times out and says so", async (t) => {
  const fix = fixture(t);
  fix.setControl({ wake: "hang" });
  fs.mkdirSync(fix.rooms, { recursive: true });
  fs.writeFileSync(path.join(fix.rooms, "config.json"), JSON.stringify({ wakeTimeoutMs: 300 }));
  const ext = await openSender(fix);
  const cwd = path.join(fix.dir, "work");
  const started = Date.now();
  const body = resultText(await send(ext, "fixture-lane", "hello", cwd));
  const elapsed = Date.now() - started;
  assert.match(body, /timed out/i);
  assert.ok(elapsed < 4000, `the send returned after ${elapsed}ms; the timeout bounds the wait`);
});

test("no hibernation helper on PATH is reported, not thrown", async (t) => {
  const fix = fixture(t);
  const ext = await openSender(fix);
  const cwd = path.join(fix.dir, "work");
  // An empty PATH is the state of a machine without rez: the send must still
  // work and the sender must be told no wake path exists.
  const saved = process.env.PATH;
  process.env.PATH = "/nonexistent";
  let body: string;
  try {
    body = resultText(await send(ext, "fixture-lane", "hello", cwd));
  } finally {
    process.env.PATH = saved;
  }
  assert.match(body, /no hibernation helper/i);
  assert.ok(!fs.existsSync(path.join(fix.dir, "never-woke.json")), "nothing started the lane");
});
