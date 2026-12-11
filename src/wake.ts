/**
 * pi-rooms — waking a hibernated recipient.
 *
 * A queued message is a file in a lane's inbox. Reading it needs a process in
 * that lane, and a hibernated lane has none: rez parks it, a keeper holds the
 * pane, and only the keeper can start the session again. So the send path asks
 * the hibernation helper about a recipient it cannot see, and asks for a wake
 * when nobody is watching the inbox.
 *
 * Two calls, deliberately:
 *
 * 1. `status <lane> --json` first, because a *live keeper already polls the
 *    pi-rooms inbox* and resumes the lane on its own. Writing a wake request
 *    behind that keeper's back leaves the request unconsumed when it resumes
 *    from the inbox instead, and the next keeper to run consumes it — waking a
 *    lane that no longer has mail. So a wake is requested only when the record
 *    says `sleeping` and the recorded keeper pid is gone.
 * 2. `wake <lane> --json` then, which writes the wake request *and* restores a
 *    missing keeper (rez does both, so one call is enough).
 *
 * The wake request is a start signal, never a second copy of the message: it
 * carries no `--message`, so the only copy stays in the pi-rooms inbox and the
 * lane reads it once on resume.
 *
 * Everything here is best-effort and observable. A missing helper, an unknown
 * lane, a helper that fails, and a helper that hangs all return a result the
 * sender can be told about; none of them throws, and none of them touches the
 * queued message or its receipt.
 */

import { spawn } from "node:child_process";

export interface WakeOptions {
  /** False disables the whole probe; the send still queues. */
  enabled: boolean;
  /** Executable to probe and wake with, e.g. `rez`. */
  command: string;
  /** Bound on the read-only `status` call. */
  timeoutMs: number;
  /** Bound on the `wake` call, which may start a process. */
  wakeTimeoutMs: number;
  env?: NodeJS.ProcessEnv;
  /** Liveness check for a recorded keeper pid; injectable for tests. */
  isAlive?: (pid: number) => boolean;
}

export type WakeOutcome =
  /** A wake was requested; the keeper it restored reads the inbox on resume. */
  | { kind: "woken"; keeperPid: number | null; restarted: boolean }
  /** The lane is parked with a live keeper, which polls the inbox itself. */
  | { kind: "watched"; keeperPid: number }
  /** The record says the lane is not parked, so no wake is needed. */
  | { kind: "awake"; state: string }
  /** The name is not a lane the helper knows: nothing can be started. */
  | { kind: "not-a-lane"; reason: string }
  /** No helper executable was found. */
  | { kind: "unavailable"; reason: string }
  /** The helper ran and refused or failed. */
  | { kind: "failed"; reason: string }
  /** The helper did not answer within the bound. */
  | { kind: "timed-out"; afterMs: number }
  /** Waking on send is switched off in config. */
  | { kind: "disabled" };

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError: string | null;
}

/** Run one helper call, bounded. A hung helper is killed, not awaited forever. */
function run(command: string, args: string[], timeoutMs: number, env: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: "", timedOut: false, spawnError: String(error) });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      finish({ code: null, stdout, stderr, timedOut: true, spawnError: null });
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish({
        code: null,
        stdout,
        stderr,
        timedOut: false,
        spawnError: error.code === "ENOENT" ? `no executable named ${command}` : String(error.message ?? error),
      });
    });
    child.on("close", (code) => {
      finish({ code, stdout, stderr, timedOut: false, spawnError: null });
    });
  });
}

/**
 * The helper's JSON reply, wherever it sits in stdout.
 *
 * The helper pretty-prints some replies and compacts others (`rez status
 * --json` is indented, multi-line; its errors and `wake --json` are one line),
 * and warnings go to stderr. Parse the whole document — never a single line:
 * when this read only the last line, a sleeping lane's pretty status parsed
 * as `}` and every absent recipient was reported "recorded unknown" instead
 * of being woken (swarm-ji5y). The widest span from the first `{` is tried
 * first, then shrunk from the end, so a warning line before the document or a
 * trailer line after it cannot hide the reply.
 */
function jsonObjectFrom(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    /* not a lone JSON document */
  }
  const start = trimmed.indexOf("{");
  if (start < 0) return null;
  for (let end = trimmed.length; end > start; end -= 1) {
    const slice = trimmed.slice(start, end).trim();
    if (!slice.endsWith("}")) continue;
    try {
      return JSON.parse(slice);
    } catch {
      /* keep shrinking: a trailer after the document is not part of it */
    }
  }
  return null;
}

/** The helper's own error text, from its JSON body or its stderr. */
function reasonOf(result: RunResult): string {
  const parsed = jsonObjectFrom(result.stdout);
  if (typeof parsed === "object" && parsed !== null) {
    const error = (parsed as { error?: unknown }).error;
    if (typeof error === "string" && error.length > 0) return error;
  }
  const stderr = result.stderr.trim();
  if (stderr.length > 0) return stderr.split("\n").filter(Boolean).pop()!;
  return `exited ${result.code ?? "without a status"}`;
}

function jsonBody(result: RunResult): Record<string, unknown> | null {
  const parsed = jsonObjectFrom(result.stdout);
  return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
}

function pidOf(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

export function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Ask the hibernation helper about `name`, and wake it when nothing is watching
 * its inbox. Never throws: every branch is a result the sender can read.
 */
export async function wakeHibernated(name: string, options: WakeOptions): Promise<WakeOutcome> {
  if (!options.enabled) return { kind: "disabled" };
  const env = options.env ?? process.env;
  const isAlive = options.isAlive ?? defaultIsAlive;
  const command = options.command;

  const status = await run(command, ["status", name, "--json"], options.timeoutMs, env);
  if (status.spawnError != null) return { kind: "unavailable", reason: status.spawnError };
  if (status.timedOut) return { kind: "timed-out", afterMs: options.timeoutMs };
  if (status.code === 3) return { kind: "not-a-lane", reason: reasonOf(status) };
  if (status.code !== 0) return { kind: "failed", reason: `status probe: ${reasonOf(status)}` };

  const record = jsonBody(status);
  const state = typeof record?.state === "string" ? record.state : "unknown";
  if (state !== "sleeping") return { kind: "awake", state };

  const keeperPid = pidOf(record?.keeper_pid);
  if (keeperPid > 0 && isAlive(keeperPid)) return { kind: "watched", keeperPid };

  const wake = await run(command, ["wake", name, "--json"], options.wakeTimeoutMs, env);
  if (wake.spawnError != null) return { kind: "unavailable", reason: wake.spawnError };
  if (wake.timedOut) return { kind: "timed-out", afterMs: options.wakeTimeoutMs };
  if (wake.code === 3) return { kind: "not-a-lane", reason: reasonOf(wake) };
  if (wake.code !== 0) return { kind: "failed", reason: reasonOf(wake) };

  const reply = jsonBody(wake);
  if (reply?.woke === false) {
    // The lane stopped being parked between the two calls: it is running, or
    // running already, so there is nothing to wake and nothing to report as a
    // failure.
    return { kind: "awake", state: typeof reply.state === "string" ? reply.state : "not sleeping" };
  }
  return {
    kind: "woken",
    keeperPid: pidOf(reply?.keeper_pid) || null,
    restarted: reply?.keeper_restored === true,
  };
}
