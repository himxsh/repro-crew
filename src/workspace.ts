import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { runTests, runPassed } from "./results.ts";
import { runCommand } from "./sandbox.ts";
import type { Base, Target, Workspace } from "./types.ts";

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function hashPlan(target: Target): string {
  const plan = { source: target.source, install: target.install, setup: target.setup, runSuite: target.runSuite };
  return sha256(JSON.stringify(plan));
}

const GIT_IDENT = [
  "-c",
  "user.name=Repro Crew",
  "-c",
  "user.email=repro@example.invalid",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.hooksPath=/dev/null",
];

// Repro Crew's own git commands must write .git, which the agent's commands may not.
async function git(ws: Workspace, args: string[], timeoutMs = 120000) {
  return runCommand(["git", ...GIT_IDENT, ...args], { cwd: ws.dir, readable: ws.readable, timeoutMs, allowGit: true });
}

async function gitOk(ws: Workspace, args: string[]): Promise<string> {
  const result = await git(ws, args);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

/** Downloads one commit into `tree` and drops the history. */
export async function cloneInto(repo: string, commit: string, tree: string): Promise<void> {
  mkdirSync(tree, { recursive: true });
  const init = await runCommand(["git", "init", "--quiet", tree], { cwd: path.dirname(tree), network: true });
  if (init.exitCode !== 0) throw new Error(`git init failed: ${init.stderr}`);
  const fetch = await runCommand(["git", ...GIT_IDENT, "fetch", "--depth", "1", repo, commit], {
    cwd: tree,
    network: true,
    timeoutMs: 600000,
  });
  if (fetch.exitCode !== 0) throw new Error(`git fetch failed: ${fetch.stderr || fetch.stdout}`);
  const checkout = await runCommand(["git", ...GIT_IDENT, "checkout", "--quiet", "FETCH_HEAD"], {
    cwd: tree,
    network: true,
  });
  if (checkout.exitCode !== 0) throw new Error(`git checkout failed: ${checkout.stderr || checkout.stdout}`);
  rmSync(path.join(tree, ".git"), { recursive: true, force: true });
}

export type StepResult = { exitCode: number; stdout: string; stderr: string; timedOut: boolean };

export async function runSteps(ws: Workspace, steps: string[][] | undefined): Promise<StepResult | undefined> {
  for (const step of steps ?? []) {
    const result = await runCommand(step, { cwd: ws.dir, readable: ws.readable, timeoutMs: 600000 });
    if (result.exitCode !== 0) return result;
  }
  return undefined;
}

function tail(result: StepResult): string {
  return (result.stderr || result.stdout).slice(-2000);
}

function checkDirOf(baseDir: string): string {
  return path.join(baseDir, "check");
}

/** Frozen source with dependencies installed, verified by one passing suite run. */
export async function prepareBase(target: Target, workDir: string): Promise<Base> {
  const baseDir = path.join(workDir, "base", target.id);
  const tree = path.join(baseDir, "tree");
  const metaFile = path.join(baseDir, "base.json");
  const key = hashPlan(target);

  if (existsSync(metaFile) && existsSync(tree)) {
    try {
      const meta = JSON.parse(readFileSync(metaFile, "utf8")) as Base;
      if (meta.key === key && typeof meta.suitePasses === "number") return { ...meta, tree };
    } catch {
      // half-written metadata: rebuild
    }
  }

  // A killed run may leave a half-made folder behind.
  rmSync(baseDir, { recursive: true, force: true });
  mkdirSync(baseDir, { recursive: true });

  if ("repo" in target.source) {
    await cloneInto(target.source.repo, target.source.commit, tree);
  } else {
    const from = target.source.path;
    if (!existsSync(from)) throw new Error(`source.path does not exist: ${from}`);
    cpSync(from, tree, {
      recursive: true,
      // Relative links must keep pointing at the same place, not back into the source.
      verbatimSymlinks: true,
      filter: (src) => !src.split(path.sep).includes(".git"),
    });
  }

  for (const step of target.install) {
    // Installing needs the network, so this is the one unsandboxed step.
    const result = await runCommand(step, { cwd: tree, readable: [tree], timeoutMs: 600000, network: true });
    if (result.exitCode !== 0) throw new Error(`install failed with exit code ${result.exitCode}: ${tail(result)}`);
  }

  const base: Base = { key, suitePasses: -1, tree };
  const ws = await freshWorkspace(base, checkDirOf(baseDir));
  try {
    const setup = await runSteps(ws, target.setup);
    if (setup) throw new Error(`setup failed with exit code ${setup.exitCode}: ${tail(setup)}`);
    const suite = await runTests(target, "suite", ws);
    if (!runPassed(suite)) {
      const failure = suite.failures[0];
      const detail = failure
        ? `failing test ${JSON.stringify(failure.title)}, actual ${JSON.stringify(failure.actual ?? "undefined")}, expected ${JSON.stringify(failure.expected ?? "undefined")}`
        : (suite.parseError ?? (suite.timedOut ? "the suite timed out" : `exit code ${suite.exitCode}`));
      throw new Error(`the base suite does not pass: ${detail}`.slice(0, 2000));
    }
    const saved = saveBase(base, suite.passes);
    rmSync(checkDirOf(baseDir), { recursive: true, force: true });
    return saved;
  } finally {
    rmSync(checkDirOf(baseDir), { recursive: true, force: true });
  }
}

export function saveBase(base: Base, suitePasses: number): Base {
  const saved: Base = { key: base.key, suitePasses, tree: base.tree };
  writeFileSync(path.join(path.dirname(base.tree), "base.json"), JSON.stringify(saved, null, 2));
  return saved;
}

/** A throwaway copy of the base tree with a fresh one-commit git repo. */
export async function freshWorkspace(base: Base, dir: string): Promise<Workspace> {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const skip = path.join(base.tree, "node_modules");
  cpSync(base.tree, dir, { recursive: true, verbatimSymlinks: true, filter: (src) => src !== skip });

  const readable: string[] = [];
  const nodeModules = path.join(base.tree, "node_modules");
  if (existsSync(nodeModules)) {
    // The real path, because the sandbox only matches real paths.
    const real = realpathSync(nodeModules);
    symlinkSync(real, path.join(dir, "node_modules"), "dir");
    readable.push(real);
  }

  const ws: Workspace = { dir, readable };
  await gitOk(ws, ["init", "--quiet"]);
  const exclude = path.join(dir, ".git", "info", "exclude");
  writeFileSync(exclude, "/node_modules\n");
  await commitAll(ws);
  return ws;
}

export async function commitAll(ws: Workspace): Promise<string> {
  await gitOk(ws, ["add", "-A"]);
  await gitOk(ws, ["commit", "--quiet", "--allow-empty", "-m", "repro"]);
  return (await gitOk(ws, ["rev-parse", "HEAD"])).trim();
}

export async function changedFiles(ws: Workspace): Promise<string[]> {
  // Ignored files are allowed to differ, and git does not list them without --ignored.
  const out = await gitOk(ws, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const entries = out.split("\0");
  const files = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const status = entry.slice(0, 2);
    const file = entry.slice(3);
    if (status === "!!") continue; // ignored files are allowed to differ
    if (file) files.add(file);
    if (status.includes("R") || status.includes("C")) {
      // -z puts the source path in the next entry.
      const from = entries[i + 1];
      if (from) files.add(from);
      i++;
    }
  }
  return [...files].sort();
}

export async function makePatch(ws: Workspace, against = "HEAD"): Promise<string> {
  const untracked = (await gitOk(ws, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean);
  let staged = false;
  if (untracked.length > 0) {
    await gitOk(ws, ["add", "--intent-to-add", "--", ...untracked]);
    staged = true;
  }
  try {
    return await gitOk(ws, ["diff", "--binary", "--no-color", "--no-ext-diff", against, "--"]);
  } finally {
    if (staged) await git(ws, ["reset", "--quiet", "--", ...untracked]);
  }
}

export async function applyPatch(ws: Workspace, patch: string): Promise<void> {
  const file = path.join(ws.dir, ".repro-crew.patch");
  writeFileSync(file, patch);
  try {
    const result = await git(ws, ["apply", "--whitespace=nowarn", file]);
    if (result.exitCode !== 0) throw new Error(`git apply failed: ${result.stderr || result.stdout}`);
  } finally {
    rmSync(file, { force: true });
  }
}

/**
 * Files a patch touches, asked of git itself so quoted and non-ASCII names work.
 * `--numstat` names the destination only; reversing the patch also names a rename's source.
 */
export async function patchFiles(ws: Workspace, patch: string): Promise<string[]> {
  const file = path.join(ws.dir, ".repro-crew.patch");
  writeFileSync(file, patch);
  const files = new Set<string>();
  try {
    // --allow-empty so prose that is not a patch yields no names instead of an error.
    const forward = await git(ws, ["apply", "--numstat", "-z", "--allow-empty", file]);
    if (forward.exitCode !== 0) throw new Error(`git apply failed: ${forward.stderr || forward.stdout}`);
    const reverse = await git(ws, ["apply", "--numstat", "-z", "--allow-empty", "--reverse", file]);
    for (const out of [forward.stdout, reverse.stdout]) {
      for (const entry of out.split("\0")) {
        // Each entry is "<added>\t<deleted>\t<path>".
        const name = entry.split("\t")[2];
        if (name) files.add(name);
      }
    }
  } finally {
    rmSync(file, { force: true });
  }
  return [...files].sort();
}

