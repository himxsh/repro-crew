import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runTests, runPassed } from "./results.ts";
import { loadTarget } from "./target.ts";
import { cloneInto, commitAll, freshWorkspace, prepareBase, runSteps } from "./workspace.ts";
import { readResult, runDir, writeAtomic } from "./store.ts";
import type { Base, Target, TestRun, Workspace } from "./types.ts";

export interface Truth {
  fixCommit: string;
  fixMerged?: string;
  testPaths: string[];
  /** A local checkout of the maintainers' version, for tests; a repo is cloned at fixCommit. */
  sourcePath?: string;
}

export type Code = "frozen" | "truth";
export type Tests = "own" | "truth";

export interface BenchCase {
  name: string;
  code: Code;
  tests: Tests;
  /** The suite must fail (a bug) or pass (no bug). */
  expect: "pass" | "fail";
}

export interface BenchResult {
  name: string;
  pass: boolean;
  detail: string;
}

export const BENCH_CASES: BenchCase[] = [
  { name: "frozen code + maintainers' tests", code: "frozen", tests: "truth", expect: "fail" },
  { name: "maintainers' code + maintainers' tests", code: "truth", tests: "truth", expect: "pass" },
  { name: "frozen code + its own tests", code: "frozen", tests: "own", expect: "pass" },
  { name: "maintainers' code + the frozen code's own tests", code: "truth", tests: "own", expect: "pass" },
];

export interface ScoreOptions {
  workDir: string;
  /** The folder holding `<id>.json`; defaults to bench/truth in the project root. */
  truthDir?: string;
  log?: (line: string) => void;
}

export function truthOf(id: string, options: ScoreOptions): Truth {
  const dir = options.truthDir ?? path.resolve(import.meta.dirname, "..", "bench", "truth");
  const file = path.join(dir, `${id}.json`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read the truth for ${id} at ${file}: ${(error as Error).message}`);
  }
  const truth = raw as Partial<Truth>;
  if (typeof truth.fixCommit !== "string" || truth.fixCommit === "") throw new Error(`The truth for ${id} has no fixCommit.`);
  if (!Array.isArray(truth.testPaths) || truth.testPaths.length === 0) throw new Error(`The truth for ${id} has no testPaths.`);
  return truth as Truth;
}

/** Everything but node_modules, which comes from the base as a link. */
function copyCode(from: string, to: string): void {
  cpSync(from, to, { recursive: true, verbatimSymlinks: true, filter: (src) => !src.split(path.sep).includes("node_modules") });
}

/** The maintainers' source at fixCommit, downloaded once per work folder, with no git history. */
export async function downloadTruth(target: Target, truth: Truth, dir: string): Promise<string> {
  const stamp = path.join(dir, ".repro-crew-truth");
  if (existsSync(stamp) && readFileSync(stamp, "utf8") === truth.fixCommit) return dir;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if ("repo" in target.source) {
    await cloneInto(target.source.repo, truth.fixCommit, dir);
  } else {
    const from = truth.sourcePath ?? target.source.path;
    if (!existsSync(from)) throw new Error(`The maintainers' source does not exist: ${from}`);
    copyCode(from, dir);
  }
  writeFileSync(stamp, truth.fixCommit);
  return dir;
}

/** Everything but the git repo and the shared node_modules. */
function clearCode(dir: string): void {
  for (const entry of readdirSync(dir)) {
    if (entry === ".git" || entry === "node_modules") continue;
    rmSync(path.join(dir, entry), { recursive: true, force: true });
  }
}

/** Replaces `testPaths` in the workspace with the same paths from `from`. */
function replaceTests(ws: Workspace, from: string, testPaths: string[]): void {
  for (const p of testPaths) {
    rmSync(path.join(ws.dir, p), { recursive: true, force: true });
    copyCode(path.join(from, p), path.join(ws.dir, p));
  }
}

/**
 * One workspace holding the chosen code, the chosen tests and the base's node_modules.
 * A real repo matters: `git apply` would silently skip an untracked file.
 * The build output is not copied, so each case runs setup again.
 */
export async function buildCase(
  base: Base,
  dir: string,
  truthTree: string,
  testCase: BenchCase,
  truth: Truth,
): Promise<Workspace> {
  const ws = await freshWorkspace(base, dir);
  if (testCase.code === "truth") {
    clearCode(ws.dir);
    copyCode(truthTree, ws.dir);
  } else {
    await commitAll(ws);
  }
  replaceTests(ws, testCase.tests === "truth" ? truthTree : base.tree, truth.testPaths);
  await commitAll(ws);
  return ws;
}

async function runSuiteIn(target: Target, ws: Workspace): Promise<TestRun> {
  const setup = await runSteps(ws, target.setup);
  if (setup) {
    return {
      exitCode: setup.exitCode,
      timedOut: setup.timedOut,
      passes: 0,
      pending: 0,
      failures: [],
      parseError: `setup failed with exit code ${setup.exitCode}: ${(setup.stderr || setup.stdout).slice(-1000)}`,
      output: setup.stderr || setup.stdout,
    };
  }
  return runTests(target, "suite", ws);
}

function describe(run: TestRun): string {
  const failure = run.failures[0];
  if (failure) return `failing test ${JSON.stringify(failure.title)}`;
  if (run.parseError) return `no usable report: ${run.parseError}`;
  if (run.timedOut) return "timed out";
  return `${run.passes} passes, exit code ${run.exitCode}`;
}

/** Proves a bug is usable: the four cases run at the same time, each in its own workspace. */
export async function checkBench(
  targetFile: string,
  options: ScoreOptions,
): Promise<{ pass: boolean; results: BenchResult[] }> {
  const log = options.log ?? (() => {});
  const { target } = loadTarget(targetFile);
  const truth = truthOf(target.id, options);
  log(`check-bench ${target.id}: preparing the base`);
  const base = await prepareBase(target, options.workDir);
  const truthTree = await downloadTruth(target, truth, path.join(options.workDir, "truth", target.id));
  const results: BenchResult[] = await Promise.all(
    BENCH_CASES.map(async (testCase): Promise<BenchResult> => {
      const dir = path.join(options.workDir, "bench", target.id, testCase.name.replace(/[^a-z0-9]+/gi, "-"));
      try {
        const ws = await buildCase(base, dir, truthTree, testCase, truth);
        const run = await runSuiteIn(target, ws);
        const pass = testCase.expect === "pass" ? runPassed(run) : !runPassed(run);
        return { name: testCase.name, pass, detail: describe(run) };
      } catch (error) {
        return { name: testCase.name, pass: false, detail: (error as Error).message };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }),
  );
  for (const result of results) log(`${result.pass ? "pass" : "FAIL"}  ${result.name} — ${result.detail}`);
  return { pass: results.every((result) => result.pass), results };
}

export interface Score {
  maintainersTestsPass: boolean;
  passes: number;
  failures: string[];
}

/** Frozen code + our patch (without our test) against the maintainers' tests. */
export async function scoreRun(
  runsDir: string,
  id: string,
  targetFile: string,
  options: ScoreOptions,
): Promise<Score | string> {
  const dir = runDir(runsDir, id);
  const result = readResult(dir);
  if (result === undefined) return `Run ${id} has no result.json, so there is nothing to score.`;
  if (result.outcome !== "fixed") return `The run ended as ${result.outcome}, so there is nothing to score.`;
  if (result.patch === undefined) return `Run ${id} has no patch, so there is nothing to score.`;
  const { target } = loadTarget(targetFile);
  const truth = truthOf(target.id, options);
  const base = await prepareBase(target, options.workDir);
  const truthTree = await downloadTruth(target, truth, path.join(options.workDir, "truth", target.id));
  const ws = await buildCase(
    base,
    path.join(options.workDir, "score", id),
    truthTree,
    { name: "score", code: "frozen", tests: "truth", expect: "pass" },
    truth,
  );
  try {
    // Our test is not applied: only the source patch meets the maintainers' tests.
    const patchFile = path.join(ws.dir, ".repro-crew-score.patch");
    writeFileSync(patchFile, result.patch);
    const applied = await runSteps(ws, [["git", "apply", "--whitespace=nowarn", patchFile]]);
    if (applied) throw new Error(`The recorded patch no longer applies: ${(applied.stderr || applied.stdout).slice(-1000)}`);
    const run = await runSuiteIn(target, ws);
    const score: Score = {
      maintainersTestsPass: runPassed(run),
      passes: run.passes,
      failures: run.failures.map((failure) => failure.title),
    };
    writeAtomic(path.join(dir, "score.json"), JSON.stringify(score, null, 2));
    return score;
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
}
