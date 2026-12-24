import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fix, reproduce, triage } from "./agents.ts";
import type { AgentResult, Rejection } from "./agents.ts";
import { checkFix, checkReproduction } from "./checks.ts";
import { ModelUnavailable, type Model } from "./model.ts";
import { configurePaths } from "./paths.ts";
import { reportTitle } from "./report.ts";
import {
  acquireLock,
  loadState,
  makeRoom,
  readResult,
  runDir,
  saveResult,
  saveState,
  targetHash,
  type AttemptRecord,
  type FixProposal,
  type ReproduceProposal,
  type Result,
  type RunState,
} from "./store.ts";
import { loadTarget } from "./target.ts";
import { totalCost, totalTokens, type Tracer } from "./trace.ts";
import type { Base, Failure, Lesson, Target } from "./types.ts";
import { changedFiles, freshWorkspace, makePatch, prepareBase, sha256 } from "./workspace.ts";

export const MAX_ATTEMPTS = 3;

export interface RunOptions {
  targetFile: string;
  runsDir: string;
  workDir: string;
  fresh?: boolean;
  model: Model;
  tracer: Tracer;
  traceFile: string;
  modelName: string;
  log?: (line: string) => void;
  now?: () => Date;
  /** A branch runs in its own folder; the default stays the target's id. */
  runId?: string;
  /** A branch state written before this call is not a resume. */
  seeded?: boolean;
  /** Lessons from earlier runs of the same library; the engine never talks to a database itself. */
  lookUpLessons?: (query: string, library: string, targetId: string) => Promise<Lesson[]>;
}

export interface RunOutcome {
  code: 0 | 10 | 11;
  result: Result;
}

const CODE: Record<Result["outcome"], 0 | 10 | 11> = { fixed: 0, refused: 10, needs_human: 11 };

/** A branch redoes work after the first result was known; it is not a second, independent success. */
export function branchFlag(parent: string): string {
  return `This run is a branch of ${parent}. Its note or model was chosen after the first result was known, so it does not count as an independent success.`;
}

function newState(id: string, targetFile: string, hash: string, now: Date): RunState {
  const stamp = now.toISOString();
  return {
    version: 1,
    id,
    targetFile,
    targetHash: hash,
    startedAt: stamp,
    updatedAt: stamp,
    resumed: 0,
    reproduce: [],
    fix: [],
    flags: [],
    changedFiles: [],
  };
}

/** The rejected work goes into every later attempt, so the agent does not repeat it. */
function rejectionsFor(attempts: AttemptRecord[]): Rejection[] {
  const list: Rejection[] = [];
  for (const attempt of attempts) {
    const verdict = attempt.verdict;
    if (verdict === undefined || verdict.ok) continue;
    const proposal = attempt.proposal;
    const text =
      proposal === undefined ? undefined : proposal.kind === "reproduce" ? proposal.content : proposal.patch;
    list.push({ reason: verdict.reason, attempt: text });
  }
  return list;
}

function byNumber(attempts: AttemptRecord[], n: number): AttemptRecord | undefined {
  return attempts.find((attempt) => attempt.n === n);
}

function readIfAny(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function triageText(done: Record<string, unknown> | undefined): string {
  if (done === undefined) return "no result";
  if (done.isBug === false) return `not a testable bug: ${String(done.reason ?? "no reason given")}`;
  return `bug: ${String(done.input ?? "")} → expected ${String(done.expected ?? "")}, got ${String(done.actual ?? "")}`;
}

interface Evidence {
  failure?: Failure;
  testSha256?: string;
  flags?: string[];
}

function evidenceOf(verdict: { evidence?: unknown }): Evidence {
  const evidence = verdict.evidence;
  return typeof evidence === "object" && evidence !== null ? (evidence as Evidence) : {};
}

export async function runBug(options: RunOptions): Promise<RunOutcome> {
  const log = options.log ?? (() => {});
  const now = options.now ?? (() => new Date());
  configurePaths(options.workDir);
  const targetFile = path.resolve(options.targetFile);
  const { target, report } = loadTarget(targetFile);
  const reportFile = path.resolve(path.dirname(targetFile), target.report);
  const hash = targetHash(targetFile, reportFile);
  const runId = options.runId ?? target.id;
  const dir = runDir(options.runsDir, runId);
  if (options.fresh === true) makeRoom(dir);
  const release = acquireLock(dir);
  try {
    const existing = loadState(dir);
    const finished = readResult(dir);
    if (existing !== undefined && existing.targetHash !== hash) {
      throw new Error(
        `The target ${targetFile} or its report changed since the run started, so it cannot be resumed; run again with --fresh.`,
      );
    }
    if (finished !== undefined) {
      log(`outcome: ${finished.outcome} — ${finished.reason} (already done)`);
      return { code: CODE[finished.outcome], result: finished };
    }
    const state = existing ?? newState(runId, targetFile, hash, now());
    if (existing !== undefined && options.seeded !== true) state.resumed += 1;
    saveState(dir, state);

    const runWork = path.join(options.workDir, "run", runId);
    const checkWork = path.join(runWork, "checks");

    let base: Base;
    if (state.prepared === true) {
      base = await prepareBase(target, options.workDir);
      log("prepare: already done");
    } else {
      log("prepare: started");
      base = await prepareBase(target, options.workDir);
      state.prepared = true;
      saveState(dir, state);
      log(`prepare: done — the base suite passes (${base.suitePasses} tests)`);
    }

    if (state.triage === undefined) {
      log("triage: started");
      const ws = await freshWorkspace(base, path.join(runWork, "triage"));
      let result: AgentResult;
      try {
        result = await triage({ target, report, ws, model: options.model, tracer: options.tracer });
      } catch (error) {
        // A missing model pauses the run; any other failure only costs the hint.
        if (error instanceof ModelUnavailable) throw error;
        result = { ok: false, reason: (error as Error).message, steps: 0 };
      }
      if (result.ok) {
        state.triage = { ok: true, reason: result.reason, steps: result.steps, done: result.done };
        saveState(dir, state);
        log(`triage: done — ${triageText(result.done)}`);
      } else {
        // Triage is a hint, not a gate: without it the run still reproduces.
        state.triage = { ok: false, reason: result.reason, steps: result.steps };
        saveState(dir, state);
        log(`triage: failed — ${result.reason}; going on without a triage result`);
      }
    } else {
      log("triage: already done");
    }
    if (state.triage.done?.isBug === false) {
      return finishState("refused", `The triage says the report cannot be tested: ${String(state.triage.done.reason ?? "no reason given")}`);
    }

    if (state.lessons === undefined) {
      if (options.lookUpLessons === undefined) {
        state.lessons = [];
      } else {
        const query = `${target.library}: ${reportTitle(report)}`;
        try {
          state.lessons = await options.lookUpLessons(query, target.library, target.id);
        } catch (error) {
          log(`lessons: not looked up — ${error instanceof Error ? error.message : String(error)}`);
          state.lessons = [];
        }
      }
      // Saved before use, so a resumed run asks once and sees the same lessons.
      saveState(dir, state);
      if (state.lessons.length > 0) log(`lessons: ${state.lessons.length} from earlier bugs in ${target.library}`);
    } else {
      log("lessons: already looked up");
    }

    if (state.acceptedTest === undefined) {
      let accepted = false;
      for (let n = 1; n <= MAX_ATTEMPTS && !accepted; n++) {
        accepted = await reproduceAttempt(n);
      }
      if (!accepted) {
        return finishState("refused", "No reproduction test passed the check in 3 attempts.");
      }
    } else {
      log("reproduce: already done — the test was accepted");
    }

    if (state.patch === undefined) {
      let fixed = false;
      for (let n = 1; n <= MAX_ATTEMPTS && !fixed; n++) {
        fixed = await fixAttempt(n);
      }
      if (!fixed) return finishState("needs_human", "The bug was proven, but no fix passed the check in 3 attempts.");
    }

    return finishState("fixed", "Both checks passed; the fix waits for a person's approval.");

    async function reproduceAttempt(n: number): Promise<boolean> {
      const started = Date.now();
      const startedAt = now().toISOString();
      let record = byNumber(state.reproduce, n);
      if (record?.verdict !== undefined) {
        if (record.verdict.ok) {
          log(`reproduce attempt ${n}/${MAX_ATTEMPTS}: already done — accepted`);
          return true;
        }
        log(`reproduce attempt ${n}/${MAX_ATTEMPTS}: already done — rejected: ${record.verdict.reason}`);
        return false;
      }
      let proposal = record?.proposal as ReproduceProposal | undefined;
      if (record === undefined) log(`reproduce attempt ${n}/${MAX_ATTEMPTS}: started`);
      if (proposal === undefined) {
        const ws = await freshWorkspace(base, path.join(runWork, `reproduce-${n}`));
        const result = await reproduce({
          target,
          report,
          triage: state.triage?.done,
          ws,
          model: options.model,
          tracer: options.tracer,
          rejections: rejectionsFor(state.reproduce),
          note: state.branch?.note,
          lessons: state.lessons,
        });
        const agent = { ok: result.ok, reason: result.reason, steps: result.steps };
        if (!result.ok) {
          state.reproduce.push({ n, startedAt, ms: Date.now() - started, agent, verdict: { ok: false, reason: result.reason } });
          saveState(dir, state);
          log(`reproduce attempt ${n}/${MAX_ATTEMPTS}: rejected — ${result.reason}`);
          return false;
        }
        const done = result.done ?? {};
        const content = readIfAny(path.join(ws.dir, target.testFile));
        if (content === undefined) {
          const reason = `The agent finished without writing ${target.testFile}.`;
          state.reproduce.push({ n, startedAt, ms: Date.now() - started, agent, verdict: { ok: false, reason } });
          saveState(dir, state);
          log(`reproduce attempt ${n}/${MAX_ATTEMPTS}: rejected — ${reason}`);
          return false;
        }
        proposal = {
          kind: "reproduce",
          content,
          quote: String(done.quote ?? ""),
          wrongValue: String(done.wrongValue ?? ""),
          wrongKind: done.wrongKind === "throws" ? "throws" : "value",
          changedFiles: await changedFiles(ws),
        };
        record = { n, startedAt, ms: Date.now() - started, agent, proposal };
        state.reproduce.push(record);
        saveState(dir, state);
        log(`reproduce attempt ${n}/${MAX_ATTEMPTS}: proposal saved`);
      } else {
        log(`reproduce attempt ${n}/${MAX_ATTEMPTS}: proposal already saved — checking it again without the model`);
      }
      if (record === undefined) throw new Error("The reproduce attempt was not saved.");
      const verdict = await checkReproduction({
        target,
        report,
        base,
        proposal,
        changedFiles: proposal.changedFiles,
        workDir: checkWork,
      });
      record.verdict = verdict;
      record.ms = Date.now() - started;
      if (verdict.ok) {
        const evidence = evidenceOf(verdict);
        state.acceptedTest = { content: proposal.content, sha256: evidence.testSha256 ?? sha256(proposal.content) };
        state.failure = evidence.failure;
        state.flags = evidence.flags ?? [];
      }
      saveState(dir, state);
      log(`reproduce attempt ${n}/${MAX_ATTEMPTS}: ${verdict.ok ? "accepted" : `rejected — ${verdict.reason}`}`);
      return verdict.ok;
    }

    async function fixAttempt(n: number): Promise<boolean> {
      const started = Date.now();
      const startedAt = now().toISOString();
      let record = byNumber(state.fix, n);
      if (record?.verdict !== undefined) {
        if (record.verdict.ok) {
          log(`fix attempt ${n}/${MAX_ATTEMPTS}: already done — accepted`);
          return true;
        }
        log(`fix attempt ${n}/${MAX_ATTEMPTS}: already done — rejected: ${record.verdict.reason}`);
        return false;
      }
      let proposal = record?.proposal as FixProposal | undefined;
      if (record === undefined) log(`fix attempt ${n}/${MAX_ATTEMPTS}: started`);
      if (proposal === undefined) {
        // The fix workspace has the accepted test committed, so the patch holds only the fix.
        const ws = await freshWorkspace(base, path.join(runWork, `fix-${n}`));
        const acceptedTest = state.acceptedTest as { content: string; sha256: string };
        const failure = state.failure as Failure;
        const result = await fix({
          target,
          report,
          triage: state.triage?.done,
          ws,
          model: options.model,
          tracer: options.tracer,
          acceptedTest: acceptedTest.content,
          failure,
          rejections: rejectionsFor(state.fix),
          note: state.branch?.note,
          lessons: state.lessons,
        });
        const agent = { ok: result.ok, reason: result.reason, steps: result.steps };
        if (!result.ok) {
          state.fix.push({ n, startedAt, ms: Date.now() - started, agent, verdict: { ok: false, reason: result.reason } });
          saveState(dir, state);
          log(`fix attempt ${n}/${MAX_ATTEMPTS}: rejected — ${result.reason}`);
          return false;
        }
        proposal = {
          kind: "fix",
          patch: await makePatch(ws),
          changedFiles: await changedFiles(ws),
          summary: String(result.done?.summary ?? ""),
        };
        record = { n, startedAt, ms: Date.now() - started, agent, proposal };
        state.fix.push(record);
        saveState(dir, state);
        log(`fix attempt ${n}/${MAX_ATTEMPTS}: proposal saved`);
      } else {
        log(`fix attempt ${n}/${MAX_ATTEMPTS}: proposal already saved — checking it again without the model`);
      }
      const verdict = await checkFix({
        target,
        base,
        patch: proposal.patch,
        acceptedTest: state.acceptedTest as { content: string; sha256: string },
        changedFiles: proposal.changedFiles,
        workDir: checkWork,
      });
      if (record === undefined) throw new Error("The fix attempt was not saved.");
      record.verdict = verdict;
      record.ms = Date.now() - started;
      if (verdict.ok) {
        state.patch = proposal.patch;
        state.changedFiles = proposal.changedFiles;
      }
      saveState(dir, state);
      log(`fix attempt ${n}/${MAX_ATTEMPTS}: ${verdict.ok ? "accepted" : `rejected — ${verdict.reason}`}`);
      return verdict.ok;
    }

    function finishState(outcome: Result["outcome"], reason: string): RunOutcome {
      const stamp = now().toISOString();
      const flags = [...state.flags];
      if (state.branch !== undefined) flags.push(branchFlag(state.branch.parent));
      const result: Result = {
        id: runId,
        targetFile,
        commit: "repo" in target.source ? target.source.commit : null,
        outcome,
        reason,
        model: options.modelName,
        attempts: { reproduce: state.reproduce, fix: state.fix },
        changedFiles: state.changedFiles,
        flags,
        costUsd: totalCost(options.traceFile),
        tokens: totalTokens(options.traceFile),
        startedAt: state.startedAt,
        finishedAt: stamp,
        resumed: state.resumed,
        merged: false,
      };
      if (state.branch !== undefined) result.branch = state.branch;
      if (state.lessons !== undefined) result.lessons = state.lessons;
      if (state.acceptedTest !== undefined) {
        result.test = { path: target.testFile, content: state.acceptedTest.content, sha256: state.acceptedTest.sha256 };
        const ext = path.extname(target.testFile) || ".txt";
        writeFileSync(path.join(dir, `test${ext}`), state.acceptedTest.content);
      }
      if (state.failure !== undefined) result.failure = state.failure;
      if (state.patch !== undefined) {
        result.patch = state.patch;
        result.patchSha256 = sha256(state.patch);
        writeFileSync(path.join(dir, "change.patch"), state.patch);
      }
      if (outcome === "fixed") result.approval = "pending";
      saveResult(dir, result);
      log(`outcome: ${outcome} — ${reason}`);
      return { code: CODE[outcome], result };
    }
  } finally {
    release();
  }
}
