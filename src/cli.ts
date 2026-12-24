import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { branchState, findUnfinishedBranch, nextBranchName, type BranchSpec } from "./branch.ts";
import { runBug } from "./engine.ts";
import { DEFAULT_MODEL, ModelUnavailable, createModel, envValue } from "./model.ts";
import { configurePaths } from "./paths.ts";
import { checkBench, scoreRun, type Score, type ScoreOptions } from "./score.ts";
import { loadState, readResult, runDir, saveResult, saveState, sha256File, type Result } from "./store.ts";
import { loadTarget } from "./target.ts";
import { createTracer } from "./trace.ts";
import { createLessonLookup, createTrajectDb, diffTrajectories, loadRunRecord, recordRun, traceIdOf } from "./trajectdb.ts";
import type { BranchFrom } from "./types.ts";

const PROJECT = path.resolve(import.meta.dirname, "..");

export interface CliOptions {
  runsDir: string;
  workDir: string;
  fresh: boolean;
  reason?: string;
  from?: string;
  model?: string;
  note?: string;
  noLessons: boolean;
  positionals: string[];
}

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { runsDir: path.join(PROJECT, "runs"), workDir: path.join(PROJECT, "work"), fresh: false, noLessons: false, positionals: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--fresh") options.fresh = true;
    else if (arg === "--no-lessons") options.noLessons = true;
    else if (arg === "--runs-dir") options.runsDir = path.resolve(argv[++i] ?? "");
    else if (arg === "--work-dir") options.workDir = path.resolve(argv[++i] ?? "");
    else if (arg === "--reason") options.reason = argv[++i] ?? "";
    else if (arg === "--from") options.from = argv[++i] ?? "";
    else if (arg === "--model") options.model = argv[++i] ?? "";
    else if (arg === "--note") options.note = argv[++i] ?? "";
    else if (arg.startsWith("--")) throw new Error(`Unknown option ${arg}`);
    else options.positionals.push(arg);
  }
  return options;
}

function loadEnv(): void {
  const file = path.join(PROJECT, ".env");
  // process.loadEnvFile keeps variables that are already set.
  if (existsSync(file)) process.loadEnvFile(file);
}

function print(text: string): void {
  process.stdout.write(`${text}\n`);
}

function idsIn(runsDir: string): string[] {
  try {
    return readdirSync(runsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(path.join(runsDir, entry.name, "state.json")))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** Every run folder, so `sync` can say which ones are not finished yet. */
function foldersIn(runsDir: string): string[] {
  try {
    return readdirSync(runsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

async function run(options: CliOptions): Promise<number> {
  const targetFile = options.positionals[0];
  if (targetFile === undefined) throw new Error("Usage: repro-crew run <target.json> [--fresh] [--no-lessons]");
  const modelName = envValue(process.env, "REPRO_MODEL") ?? DEFAULT_MODEL;
  const { target } = loadTarget(targetFile);
  const dir = runDir(options.runsDir, target.id);
  const traceFile = path.join(dir, "events.jsonl");
  const tracer = createTracer(traceFile);
  const model = createModel(process.env, tracer);
  const outcome = await runBug({
    targetFile,
    runsDir: options.runsDir,
    workDir: options.workDir,
    fresh: options.fresh,
    model,
    tracer,
    traceFile,
    modelName,
    log: print,
    lookUpLessons: options.noLessons ? undefined : createLessonLookup(process.env),
  });
  // The result is the source of truth; the database copy is sent after it is saved.
  await recordRun(process.env, dir, print);
  return outcome.code;
}

function branchFrom(raw: string | undefined): BranchFrom {
  if (raw === undefined || raw === "") throw new Error("A branch needs --from reproduce or --from fix.");
  if (raw !== "reproduce" && raw !== "fix") throw new Error(`Unknown --from ${raw}; use reproduce or fix.`);
  return raw;
}

function parentOf(options: CliOptions, id: string, from: BranchFrom): { dir: string; result: Result } {
  const dir = runDir(options.runsDir, id);
  const result = readResult(dir);
  if (result === undefined) throw new Error(`Run ${id} has no result.json, so there is nothing to branch from.`);
  if (result.branch !== undefined) {
    throw new Error(`Run ${id} is itself a branch of ${result.branch.parent}, so it cannot be branched again; branch the original run.`);
  }
  if (loadState(dir)?.triage?.done?.isBug === false) {
    throw new Error(`Run ${id} was refused because the triage says it is not a bug, so it cannot be branched.`);
  }
  if (from === "fix" && result.test === undefined && loadState(dir)?.acceptedTest === undefined) {
    throw new Error(`Run ${id} has no accepted test, so it cannot be branched from fix.`);
  }
  return { dir, result };
}

async function branch(options: CliOptions): Promise<number> {
  const id = options.positionals[0];
  if (id === undefined) throw new Error('Usage: repro-crew branch <id> --from reproduce|fix [--model <name>] [--note "<text>"]');
  const from = branchFrom(options.from);
  const model = options.model === "" ? undefined : options.model;
  const note = options.note?.trim() === "" ? undefined : options.note;
  if (model === undefined && note === undefined) throw new Error("A branch needs --model or --note.");
  const parent = parentOf(options, id, from);
  const spec: BranchSpec = { parent: id, from };
  if (model !== undefined) spec.model = model;
  if (note !== undefined) spec.note = note;

  // A killed or paused branch is continued, not repeated.
  const existing = findUnfinishedBranch(options.runsDir, spec);
  const runId = existing ?? nextBranchName(options.runsDir, id);
  const dir = runDir(options.runsDir, runId);
  const seeded = existing === undefined;
  if (seeded) {
    const parentState = loadState(parent.dir);
    if (parentState === undefined) throw new Error(`Run ${id} has no state.json, so its triage and prepared point are gone.`);
    const state = branchState(runId, spec, parent.result.targetFile, parentState, parent.result, new Date());
    saveState(dir, state);
    print(`branch ${runId}: from ${from} of ${id}`);
  } else {
    print(`branch ${runId}: resuming`);
  }

  const traceFile = path.join(dir, "events.jsonl");
  const tracer = createTracer(traceFile);
  // Without --model the branch keeps the parent's, so the comparison stays fair.
  const parentModel = parent.result.model === "" ? undefined : parent.result.model;
  const modelName = model ?? parentModel ?? envValue(process.env, "REPRO_MODEL") ?? DEFAULT_MODEL;
  const env = { ...process.env, REPRO_MODEL: modelName };
  const modelClient = createModel(env, tracer);
  const outcome = await runBug({
    targetFile: parent.result.targetFile,
    runsDir: options.runsDir,
    workDir: options.workDir,
    model: modelClient,
    tracer,
    traceFile,
    modelName,
    log: print,
    runId,
    seeded,
  });
  await recordRun(process.env, dir, print);
  return outcome.code;
}

function hiddenTests(dir: string): string {
  try {
    const score = JSON.parse(readFileSync(path.join(dir, "score.json"), "utf8")) as Score;
    return score.maintainersTestsPass ? "pass" : "fail";
  } catch {
    return "not scored";
  }
}

/** A small table, then the database's own diff of the two traces when it is configured. */
async function compare(options: CliOptions): Promise<number> {
  const [a, b] = options.positionals;
  if (a === undefined || b === undefined) throw new Error("Usage: repro-crew compare <a> <b>");
  const dirA = runDir(options.runsDir, a);
  const dirB = runDir(options.runsDir, b);
  const resultA = finalOrThrow(dirA, a);
  const resultB = finalOrThrow(dirB, b);
  const rows: string[][] = [
    ["", a, b],
    ["outcome", resultA.outcome, resultB.outcome],
    ["hidden tests", hiddenTests(dirA), hiddenTests(dirB)],
    ["model", resultA.model, resultB.model],
    ["cost", `$${resultA.costUsd.toFixed(4)}`, `$${resultB.costUsd.toFixed(4)}`],
    ["fix attempts", String(resultA.attempts.fix.length), String(resultB.attempts.fix.length)],
    ["changed files", resultA.changedFiles.join(", ") || "-", resultB.changedFiles.join(", ") || "-"],
  ];
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((row) => (row[i] ?? "").length))) ?? [];
  for (const row of rows) print(row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0))).join("  "));

  const db = createTrajectDb(process.env);
  if (db === undefined) {
    print("The trajectory diff needs TRAJECTDB_URL; set it to compare the two traces step by step.");
    return 0;
  }
  await recordRun(process.env, dirA, print);
  await recordRun(process.env, dirB, print);
  const diffs = await diffTrajectories(db, traceIdOf(resultA), traceIdOf(resultB));
  const counts: Record<string, number> = {};
  for (const row of diffs) counts[row.op] = (counts[row.op] ?? 0) + 1;
  print(`trajectory diff: ${Object.entries(counts).map(([op, n]) => `${op} ${n}`).join(", ") || "no rows"}`);
  const first = diffs.find((row) => row.op !== "SAME");
  if (first === undefined) {
    print("the two trajectories are the same");
  } else {
    print(`first difference (${first.op}): ${first.step_a}: ${first.label_a} (${first.detail}) | ${first.step_b}: ${first.label_b}`);
  }
  return 0;
}

function status(options: CliOptions): number {
  const ids = idsIn(options.runsDir);
  if (ids.length === 0) {
    print("No runs yet.");
    return 0;
  }
  const rows: string[][] = [["id", "parent", "outcome", "approval", "resumes", "reason"]];
  for (const id of ids) {
    const dir = runDir(options.runsDir, id);
    const result = readResult(dir);
    const state = loadState(dir);
    const parent = result?.branch?.parent ?? state?.branch?.parent ?? "-";
    if (result !== undefined) {
      rows.push([id, parent, result.outcome, result.approval ?? "-", String(result.resumed), result.reason]);
    } else {
      rows.push([id, parent, "running", "-", String(state?.resumed ?? 0), "not finished"]);
    }
  }
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((row) => (row[i] ?? "").length))) ?? [];
  for (const row of rows) print(row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0))).join("  "));
  return 0;
}

function finalOrThrow(dir: string, id: string): Result {
  const result = readResult(dir);
  if (result === undefined) throw new Error(`Run ${id} has no result.json yet.`);
  return result;
}

function show(options: CliOptions): number {
  const id = options.positionals[0];
  if (id === undefined) throw new Error("Usage: repro-crew show <id>");
  const dir = runDir(options.runsDir, id);
  const result = finalOrThrow(dir, id);
  print(`id: ${result.id}`);
  if (result.branch !== undefined) print(`branch of: ${result.branch.parent} (from ${result.branch.from})`);
  print(`outcome: ${result.outcome}`);
  print(`reason: ${result.reason}`);
  print(`approval: ${result.approval ?? "-"}${result.approvalReason ? ` (${result.approvalReason})` : ""}`);
  print(`model: ${result.model}`);
  print(`cost: $${result.costUsd.toFixed(4)}, tokens: ${result.tokens.total}`);
  print(`resumes: ${result.resumed}`);
  if (result.flags.length > 0) print(`flags:\n  ${result.flags.join("\n  ")}`);
  if (result.lessons !== undefined && result.lessons.length > 0) {
    print(`lessons:\n${result.lessons.map((lesson) => `  [${lesson.bug}/${lesson.phase}] ${lesson.content}`).join("\n")}`);
  }
  print(`reproduce attempts: ${result.attempts.reproduce.length}, fix attempts: ${result.attempts.fix.length}`);
  for (const attempt of result.attempts.reproduce) {
    print(`  reproduce ${attempt.n}: ${attempt.verdict?.ok ? "accepted" : `rejected — ${attempt.verdict?.reason ?? "no verdict"}`}`);
  }
  for (const attempt of result.attempts.fix) {
    print(`  fix ${attempt.n}: ${attempt.verdict?.ok ? "accepted" : `rejected — ${attempt.verdict?.reason ?? "no verdict"}`}`);
  }
  const quote = result.attempts.reproduce.find((attempt) => attempt.verdict?.ok)?.proposal;
  if (quote?.kind === "reproduce") print(`quote: ${quote.quote}`);
  if (result.failure !== undefined) {
    print(`failure before the fix: ${result.failure.title}: actual ${result.failure.actual ?? "undefined"}, expected ${result.failure.expected ?? "undefined"}`);
  }
  if (result.test !== undefined) print(`accepted test (${result.test.path}, ${result.test.sha256}):\n${result.test.content.trim()}`);
  const scoreFile = path.join(dir, "score.json");
  if (existsSync(scoreFile)) print(`score.json:\n${readFileSync(scoreFile, "utf8").trim()}`);
  if (result.patch !== undefined) print(`patch (${result.patchSha256}):\n${result.patch.trim()}`);
  return 0;
}

function approve(options: CliOptions): number {
  const id = options.positionals[0];
  if (id === undefined) throw new Error("Usage: repro-crew approve <id>");
  const dir = runDir(options.runsDir, id);
  const result = finalOrThrow(dir, id);
  if (result.outcome !== "fixed") throw new Error(`Run ${id} is ${result.outcome}, so there is nothing to approve.`);
  if (result.approval !== "pending") throw new Error(`Run ${id} was already ${result.approval ?? "decided"}.`);
  if (result.patchSha256 === undefined || !existsSync(path.join(dir, "change.patch"))) {
    throw new Error(`Run ${id} has no change.patch to approve.`);
  }
  if (sha256File(path.join(dir, "change.patch")) !== result.patchSha256) {
    throw new Error(`The change.patch of run ${id} changed after the run; refusing to approve it.`);
  }
  if (result.test !== undefined) {
    const ext = path.extname(result.test.path) || ".txt";
    const testFile = path.join(dir, `test${ext}`);
    if (!existsSync(testFile) || sha256File(testFile) !== result.test.sha256) {
      throw new Error(`The test file of run ${id} changed after the run; refusing to approve it.`);
    }
  }
  const decided = { ...result, approval: "approved" as const, approvalAt: new Date().toISOString(), merged: false as const };
  // The flags are the record's own warnings; the person sees them before the approval line.
  if (result.flags.length > 0) print(`flags:\n  ${result.flags.join("\n  ")}`);
  saveResult(dir, decided);
  print(`Approved run ${id}. Nothing was merged or pushed; apply it yourself with:`);
  // An absolute path, because the person applies it from the library's own folder.
  print(`  git apply ${path.join(dir, "change.patch")}`);
  return 0;
}

function reject(options: CliOptions): number {
  const id = options.positionals[0];
  if (id === undefined) throw new Error("Usage: repro-crew reject <id> --reason \"...\"");
  const dir = runDir(options.runsDir, id);
  const result = finalOrThrow(dir, id);
  if (result.outcome !== "fixed") throw new Error(`Run ${id} is ${result.outcome}, so there is nothing to reject.`);
  if (result.approval !== "pending") throw new Error(`Run ${id} was already ${result.approval ?? "decided"}.`);
  if (options.reason === undefined || options.reason.trim() === "") throw new Error("A reason is required: --reason \"...\"");
  saveResult(dir, {
    ...result,
    approval: "rejected",
    approvalReason: options.reason,
    approvalAt: new Date().toISOString(),
    merged: false,
  });
  print(`Rejected run ${id}: ${options.reason}`);
  return 0;
}

async function score(options: CliOptions): Promise<number> {
  const id = options.positionals[0];
  if (id === undefined) throw new Error("Usage: repro-crew score <id>");
  const dir = runDir(options.runsDir, id);
  const result = finalOrThrow(dir, id);
  const truth: ScoreOptions = { workDir: options.workDir };
  // The truth belongs to the target; the folder to this run, which a branch may rename.
  const score = await scoreRun(options.runsDir, id, result.targetFile, truth);
  if (typeof score === "string") {
    print(score);
    return 0;
  }
  print(`maintainers' tests pass: ${score.maintainersTestsPass}`);
  print(`passes: ${score.passes}`);
  for (const title of score.failures) print(`failure: ${title}`);
  // score.json is saved now, so the record carries the hidden-test score too.
  await recordRun(process.env, dir, print);
  return 0;
}

async function sync(options: CliOptions): Promise<number> {
  const db = createTrajectDb(process.env);
  if (db === undefined) throw new Error("TRAJECTDB_URL is not set.");
  const id = options.positionals[0];
  const ids = id === undefined ? foldersIn(options.runsDir) : [id];
  for (const runId of ids) {
    const dir = runDir(options.runsDir, runId);
    if (readResult(dir) === undefined) {
      // An unfinished run is not an error; the next sync picks it up when it is done.
      print(`skipped ${runId}: not finished (no result.json)`);
      continue;
    }
    const record = loadRunRecord(dir);
    await db.sendRun(record);
    print(`synced ${runId}: ${record.spans.length} spans, ${record.scores.length} scores`);
  }
  return 0;
}

const GAPS_QUERY = [
  "SELECT t.trace_id AS trace_id, t.attributes->'run' AS run, t.attributes->'bug' AS bug, t.cost_usd AS cost_usd",
  "FROM traces t",
  "INNER JOIN scores c ON t.trace_id = c.trace_id",
  "INNER JOIN scores h ON t.trace_id = h.trace_id",
  "WHERE t.TRAJECTORY 'TOOL(check_reproduce, OK) >> TOOL(check_fix, OK)'",
  "AND c.name = 'repro_checks' AND c.pass = true",
  "AND h.name = 'hidden_tests' AND h.pass = false",
].join(" ");

async function gaps(): Promise<number> {
  const db = createTrajectDb(process.env);
  if (db === undefined) throw new Error("TRAJECTDB_URL is not set.");
  print(GAPS_QUERY);
  const rows = await db.query(GAPS_QUERY);
  for (const row of rows) {
    const cost = Number(row.cost_usd);
    const run = row.run === undefined || row.run === null ? row.bug : row.run;
    print(`${String(run)}  ${String(row.bug)}  ${String(row.trace_id)}  $${(Number.isFinite(cost) ? cost : 0).toFixed(4)}`);
  }
  if (rows.length === 0) {
    print("No run passed our checks and failed the hidden tests.");
    return 0;
  }
  print(`${rows.length} ${rows.length === 1 ? "gap" : "gaps"}`);
  return 0;
}

async function checkBenchCommand(options: CliOptions): Promise<number> {
  const targetFile = options.positionals[0];
  if (targetFile === undefined) throw new Error("Usage: repro-crew check-bench <target.json>");
  const outcome = await checkBench(targetFile, { workDir: options.workDir, log: print });
  print(outcome.pass ? "check-bench: pass" : "check-bench: fail");
  return outcome.pass ? 0 : 1;
}

const USAGE = [
  "Usage: repro-crew <command> [options]",
  "  run <target.json> [--fresh] [--no-lessons]  start or resume a run",
  "  branch <id> --from reproduce|fix [--model <name>] [--note \"...\"]",
  "                                redo a finished run from a saved point",
  "  compare <a> <b>               two runs side by side, and their traces",
  "  status                        list all runs",
  "  show <id>                     show one finished run",
  "  approve <id>                  approve a checked fix",
  "  reject <id> --reason \"...\"    reject it",
  "  score <id>                    run the maintainers' tests on our patch",
  "  sync [id]                     send runs to TrajectDB (TRAJECTDB_URL)",
  "  gaps                          runs that passed our checks but failed the hidden tests",
  "  check-bench <target.json>     prove a bench target is usable",
  "  --runs-dir <dir> --work-dir <dir>",
].join("\n");

export async function main(argv: string[]): Promise<number> {
  loadEnv();
  const [command, ...rest] = argv;
  const options = parseArgs(rest);
  // Every command reads and writes under runs/, so paths are resolved and redacted the same way.
  configurePaths(options.workDir);
  switch (command) {
    case "run":
      return run(options);
    case "branch":
      return branch(options);
    case "compare":
      return compare(options);
    case "status":
      return status(options);
    case "show":
      return show(options);
    case "approve":
      return approve(options);
    case "reject":
      return reject(options);
    case "score":
      return score(options);
    case "sync":
      return sync(options);
    case "gaps":
      return gaps();
    case "check-bench":
      return checkBenchCommand(options);
    case undefined:
    case "-h":
    case "--help":
      print(USAGE);
      return 0;
    default:
      throw new Error(`Unknown command ${command}\n${USAGE}`);
  }
}

async function cli(): Promise<void> {
  try {
    const code = await main(process.argv.slice(2));
    process.exitCode = code;
  } catch (error) {
    print(error instanceof Error ? error.message : String(error));
    // A missing service or balance pauses the run; it stays resumable.
    process.exitCode = error instanceof ModelUnavailable ? 3 : 2;
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  await cli();
}
