import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { BranchInfo, Failure, Lesson, TestProposal, Verdict } from "./types.ts";
import { forSave, resolveSavedTarget, savedTarget } from "./paths.ts";

export interface AgentRecord {
  ok: boolean;
  reason: string;
  steps: number;
}

export interface ReproduceProposal extends TestProposal {
  kind: "reproduce";
  changedFiles: string[];
}

export interface FixProposal {
  kind: "fix";
  patch: string;
  changedFiles: string[];
  summary: string;
}

export type Proposal = ReproduceProposal | FixProposal;

export interface AttemptRecord {
  n: number;
  startedAt: string;
  ms?: number;
  agent?: AgentRecord;
  proposal?: Proposal;
  verdict?: Verdict;
}

export interface Tokens {
  prompt: number;
  completion: number;
  total: number;
}

export interface Result {
  id: string;
  targetFile: string;
  commit: string | null;
  outcome: "refused" | "needs_human" | "fixed";
  reason: string;
  model: string;
  attempts: { reproduce: AttemptRecord[]; fix: AttemptRecord[] };
  test?: { path: string; content: string; sha256: string };
  failure?: Failure;
  patch?: string;
  patchSha256?: string;
  changedFiles: string[];
  flags: string[];
  costUsd: number;
  tokens: Tokens;
  startedAt: string;
  finishedAt: string;
  resumed: number;
  approval?: "pending" | "approved" | "rejected";
  merged: false;
  approvalReason?: string;
  approvalAt?: string;
  branch?: BranchInfo;
  lessons?: Lesson[];
}

export interface RunState {
  version: 1;
  id: string;
  targetFile: string;
  targetHash: string;
  startedAt: string;
  updatedAt: string;
  resumed: number;
  prepared?: true;
  triage?: AgentRecord & { done?: Record<string, unknown> };
  reproduce: AttemptRecord[];
  fix: AttemptRecord[];
  acceptedTest?: { content: string; sha256: string };
  failure?: Failure;
  flags: string[];
  patch?: string;
  changedFiles: string[];
  branch?: BranchInfo;
  lessons?: Lesson[];
  result?: Result;
}

export function runDir(runsDir: string, id: string): string {
  return path.join(runsDir, id);
}

/** Writes a temp file in the same folder, fsyncs it and renames it over the target. */
export function writeAtomic(file: string, text: string): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  try {
    const dfd = openSync(dir, "r");
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {
    // not every platform lets a folder be fsynced
  }
}

/** The state is kept as it is in memory; only the published copy loses paths. */
export function saveState(dir: string, state: RunState): void {
  state.updatedAt = new Date().toISOString();
  const saved = forSave({ ...state, targetFile: savedTarget(state.targetFile) });
  writeAtomic(path.join(dir, "state.json"), JSON.stringify(saved, null, 2));
}

/** Half-written temp files are ignored: only state.json is read. */
export function loadState(dir: string): RunState | undefined {
  try {
    const state = JSON.parse(readFileSync(path.join(dir, "state.json"), "utf8")) as RunState;
    if (state.version !== 1) return undefined;
    return { ...state, targetFile: resolveSavedTarget(state.targetFile) };
  } catch {
    return undefined;
  }
}

export function readResult(dir: string): Result | undefined {
  try {
    const result = JSON.parse(readFileSync(path.join(dir, "result.json"), "utf8")) as Result;
    return { ...result, targetFile: resolveSavedTarget(result.targetFile) };
  } catch {
    return undefined;
  }
}

export function saveResult(dir: string, result: Result): void {
  const saved = forSave({ ...result, targetFile: savedTarget(result.targetFile) });
  writeAtomic(path.join(dir, "result.json"), JSON.stringify(saved, null, 2));
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** True when a live process holds the run's lock. */
export function lockedByLive(dir: string): number | undefined {
  let holder = 0;
  try {
    holder = Number(readFileSync(path.join(dir, "lock"), "utf8"));
  } catch {
    return undefined;
  }
  return alive(holder) ? holder : undefined;
}

/**
 * `--fresh` renames the old run folder to `<id>.<n>`; it is never deleted.
 * A folder a live process holds, or one with no state.json (an empty folder a
 * tracer made), stays where it is.
 */
export function makeRoom(dir: string): void {
  if (!existsSync(dir) || !existsSync(path.join(dir, "state.json"))) return;
  const holder = lockedByLive(dir);
  if (holder !== undefined) {
    throw new Error(`Run ${dir} is locked by process ${holder}, which is still running; stop it before using --fresh.`);
  }
  for (let n = 1; ; n++) {
    const candidate = `${dir}.${n}`;
    if (!existsSync(candidate)) {
      renameSync(dir, candidate);
      return;
    }
  }
}

/** One process per run; a lock left by a dead process is taken over. */
export function acquireLock(dir: string): () => void {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSyncExclusive(file, String(process.pid));
      let released = false;
      return () => {
        if (released) return;
        released = true;
        rmSync(file, { force: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const held = lockedByLive(dir);
      if (held !== undefined) {
        throw new Error(`Run ${dir} is locked by process ${held}, which is still running.`);
      }
      rmSync(file, { force: true });
    }
  }
  throw new Error(`Could not lock the run folder ${dir}.`);
}

function writeFileSyncExclusive(file: string, text: string): void {
  const fd = openSync(file, "wx");
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Hash of the target file and its report, so a changed plan cannot be resumed. */
export function targetHash(targetFile: string, reportFile: string): string {
  const hash = createHash("sha256");
  hash.update(readFileSync(targetFile));
  hash.update("\0");
  hash.update(readFileSync(reportFile));
  return hash.digest("hex");
}

export function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
