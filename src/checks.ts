import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runTests, runPassed } from "./results.ts";
import { applyPatch, changedFiles, commitAll, freshWorkspace, patchFiles, runSteps, sha256 } from "./workspace.ts";
import type { Base, Failure, Target, TestProposal, TestRun, Verdict, Workspace } from "./types.ts";

export type Token = { kind: "word" | "punct"; text: string; quoted?: boolean };

const PUNCT = new Set(["{", "}", "[", "]", "(", ")", ":", "="]);
const QUOTES = new Set(['"', "'", "`"]);

/** True when `quote` at `start` is closed again on the same line. */
function closesOnSameLine(text: string, start: number, quote: string): boolean {
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") return false;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === quote) return true;
  }
  return false;
}

/** Tokens ignore whitespace, commas and quote style, but never merge neighbours. */
export function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let word = "";
  const flush = () => {
    // Sentence punctuation ends a value: "false." is false and "4." is 4, but "4.5" stays whole.
    const value = word.replace(/[.;!?]+$/, "");
    if (value !== "") tokens.push({ kind: "word", text: value });
    word = "";
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (QUOTES.has(ch)) {
      const before = text[i - 1] ?? "";
      // A quote inside a word (shouldn't) or one that never closes (```) is a plain separator.
      if (/[A-Za-z0-9]/.test(before) || !closesOnSameLine(text, i, ch)) {
        i++;
        continue;
      }
      let inner = "";
      i++;
      while (i < text.length && text[i] !== ch) {
        if (text[i] === "\\" && i + 1 < text.length) {
          inner += text[i + 1];
          i += 2;
          continue;
        }
        inner += text[i];
        i++;
      }
      i++;
      flush();
      tokens.push({ kind: "word", text: inner.replace(/\s+/g, " ").trim(), quoted: true });
      continue;
    }
    if (/\s/.test(ch) || ch === ",") {
      flush();
      i++;
      continue;
    }
    if (PUNCT.has(ch)) {
      flush();
      tokens.push({ kind: "punct", text: ch });
      i++;
      continue;
    }
    word += ch;
    i++;
  }
  flush();
  return tokens;
}

function sameTokens(a: Token[], b: Token[]): boolean {
  return a.length === b.length && a.every((token, i) => token.kind === b[i]?.kind && token.text === b[i]?.text);
}

/** One pair of outer quotes removed, whitespace collapsed; never splits the text. */
function unquote(text: string): string {
  const first = text[0];
  if (text.length >= 2 && first !== undefined && QUOTES.has(first) && text[text.length - 1] === first) {
    return collapse(text.slice(1, -1));
  }
  return collapse(text);
}

/** Compares two values ignoring separators and quote style. */
export function sameValue(a: string, b: string): boolean {
  return sameTokens(tokenize(a), tokenize(b)) || unquote(a) === unquote(b);
}

/** True when a runner's actual value stands for the report's wrong value. */
export function wrongValueMatches(runner: string, actual: string, wrongValue: string): boolean {
  if (sameValue(actual, wrongValue)) return true;
  // tap prints undefined as null.
  return runner === "tap" && actual === "null" && wrongValue.trim() === "undefined";
}

function appearsIn(hay: Token[], needle: Token[], value: string): boolean {
  if (needle.length === 0) return false;
  for (let start = 0; start + needle.length <= hay.length; start++) {
    if (sameTokens(hay.slice(start, start + needle.length), needle)) return true;
  }
  const bare = unquote(value);
  for (const token of hay) {
    if (token.quoted !== true) continue;
    if (token.text === bare) return true;
    // A quoted value may hold the value inside it, but never mix its words with outside ones.
    if (appearsIn(tokenize(token.text), needle, value)) return true;
  }
  return false;
}

/** Finds `value` in `text` as a contiguous run of whole tokens, quoted or not. */
export function valueAppearsIn(text: string, value: string): boolean {
  return appearsIn(tokenize(text), tokenize(value), value);
}

export function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

const ABS_PATH = /(?:file:\/\/)?(?:\/[\w.@+-]+)+/g;
const HEX = /\b0x[0-9a-fA-F]+\b/g;
const DURATION = /\b\d+(?:\.\d+)?(?:ms|s)\b/g;

export function normalizeMessage(message: string): string {
  return message.replace(ABS_PATH, "<path>").replace(HEX, "<hex>").replace(DURATION, "<time>");
}

export function signature(failure: Failure): string {
  const parts = [failure.title, failure.errorName, failure.actual ?? "<none>", failure.expected ?? "<none>"];
  return [...parts, normalizeMessage(failure.message)].join(" | ");
}

export function isAssertionError(failure: Failure): boolean {
  return /AssertionError$/.test(failure.errorName);
}

function short(value: string | undefined): string {
  return value === undefined ? "undefined" : JSON.stringify(value);
}

function stackFrames(stack: string): string[] {
  const frames: string[] = [];
  for (const line of stack.split("\n")) {
    const loc = /\(?((?:file:\/\/)?[^\s()]+):\d+:\d+\)?\s*$/.exec(line.trim());
    if (loc?.[1]) frames.push(loc[1].replace(/^file:\/\//, ""));
  }
  return frames;
}

const STACK_NOISE = /^(?:node:|internal\/|.*node_modules\/)/;

function inSourcePaths(target: Target, file: string): boolean {
  return target.sourcePaths.some((p) => (p.endsWith("/") ? file.startsWith(p) : file === p));
}

function writeNewFile(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** A stack frame's path relative to the workspace, or undefined when it is outside it. */
export function toRelative(file: string, dir: string): string | undefined {
  // Frames are written by the runner: a relative one is relative to the process's
  // current folder, so resolve it against the workspace's real path. Absolute frames
  // are compared against the real path too, since /tmp may be /private/tmp.
  const root = realOrSelf(dir);
  const full = path.isAbsolute(file) ? realOrSelf(file) : path.resolve(root, file);
  const rel = path.relative(root, full);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  return rel.split(path.sep).join("/");
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function changeReason(expected: string, actual: string[]): string {
  return `The changed files must be exactly ${JSON.stringify(expected)}, but they are ${JSON.stringify(actual)}.`;
}

/** The library's package name from its own package.json, if the base tree has one. */
function packageName(tree: string): string | undefined {
  let pkg: { name?: unknown };
  try {
    pkg = JSON.parse(readFileSync(path.join(tree, "package.json"), "utf8")) as { name?: unknown };
  } catch {
    return undefined; // no package.json, or not readable
  }
  // Without a name only the node_modules rule applies.
  return typeof pkg.name === "string" && pkg.name.trim() !== "" ? pkg.name.trim() : undefined;
}

/**
 * A quoted string that reaches an installed copy of the library: its own name as a
 * module ('semver', "semver/ranges/subset", in require, import, import(), require.resolve
 * or createRequire) or any path through node_modules. Relative imports such as
 * '../semver' stay allowed, and so does ordinary text such as 'not a semver version'.
 * A bare `const x = 'semver'` outside an import is refused as well: it can be passed
 * to require at run time.
 */
function installedCopyRef(text: string, name: string | undefined): string | undefined {
  // Matched anywhere, even in comments: a scanner that tracks strings can be thrown off by a stray quote.
  if (text.includes("node_modules")) return "node_modules";
  if (name === undefined) return undefined;
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return new RegExp(`(["'\`])(${escaped}(?:/[^"'\`\\n]*)?)\\1`).exec(text)?.[2];
}

/** The lines a patch adds; diff headers are not code. */
function addedLines(patch: string): string {
  return patch
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++ "))
    .join("\n");
}

function installedCopyReason(ref: string, name: string | undefined, what: string): string {
  const copy =
    name !== undefined && (ref === name || ref.startsWith(`${name}/`))
      ? `the installed copy of ${name}`
      : "a path inside node_modules";
  return `${what} refers to ${JSON.stringify(ref)}, which is ${copy}. Import the library's own source by relative path instead.`;
}

export interface ReproArgs {
  target: Target;
  report: string;
  base: Base;
  proposal: TestProposal;
  changedFiles: string[];
  workDir: string;
}

export interface ReproEvidence {
  failure: Failure;
  testSha256: string;
  runs: TestRun[];
  flags: string[];
}

export async function checkReproduction(args: ReproArgs): Promise<Verdict> {
  const { target, report, base, proposal, workDir } = args;
  const flags: string[] = [];
  const fail = (reason: string, evidence?: unknown): Verdict => ({ ok: false, reason, evidence });

  const claimed = [...args.changedFiles].sort();
  if (claimed.length !== 1 || claimed[0] !== target.testFile) {
    return fail(changeReason(target.testFile, args.changedFiles));
  }

  const quote = collapse(proposal.quote);
  if (quote.length < 10) {
    return fail(`The quote must be at least 10 characters after collapsing whitespace; it is ${JSON.stringify(quote)}.`);
  }
  if (!collapse(report).includes(quote)) {
    return fail(`The quote is not part of the bug report: ${JSON.stringify(quote)}.`);
  }
  if (!proposal.wrongValue.trim()) return fail("The wrongValue must not be empty.");
  // The uncollapsed quote: line breaks decide whether a quote character closes a string.
  if (!valueAppearsIn(proposal.quote, proposal.wrongValue)) {
    return fail(`The wrongValue ${JSON.stringify(proposal.wrongValue)} does not appear in the quote ${JSON.stringify(quote)}.`);
  }

  // Before any test runs: the test may not reach an installed copy of the library.
  const libraryName = packageName(base.tree);
  const testRef = installedCopyRef(proposal.content, libraryName);
  if (testRef !== undefined) {
    return fail(installedCopyReason(testRef, libraryName, "The test"));
  }

  const testSha256 = sha256(proposal.content);
  const checkDir = path.join(workDir, "repro");
  const runs: TestRun[] = [];
  try {
    const ws = await freshWorkspace(base, checkDir);
    const testPath = path.join(ws.dir, target.testFile);
    writeNewFile(testPath, proposal.content);

    const setup = await runSteps(ws, target.setup);
    if (setup) {
      return fail(`The setup command failed with exit code ${setup.exitCode}: ${(setup.stderr || setup.stdout).slice(-2000)}`);
    }

    for (let i = 0; i < 3; i++) {
      const run = await runTests(target, "test", ws);
      runs.push(run);
      const label = `run ${i + 1} of 3`;
      if (run.timedOut) return fail(`${label} timed out; a reproduction must fail quickly and cleanly.`, { runs });
      if (run.parseError) return fail(`${label} produced no usable test report: ${run.parseError}`, { runs });
      if (runPassed(run)) return fail(`The test does not show the bug: it passed in ${label}.`, { runs });
      if (run.exitCode === 0) return fail(`The test exited with code 0 in ${label}; a reproduction must fail.`, { runs });
      if (run.failures.length !== 1) {
        return fail(`The test must have exactly 1 failure, but ${label} had ${run.failures.length}.`, { runs });
      }
      if (run.pending !== 0) {
        return fail(`The test must have 0 pending tests, but ${label} had ${run.pending}.`, { runs });
      }
    }

    const failures = runs.map((run) => run.failures[0] as Failure);
    const first = failures[0] as Failure;
    for (let i = 1; i < failures.length; i++) {
      const other = failures[i] as Failure;
      if (signature(other) !== signature(first)) {
        return fail(`The failure is not stable: run 1 failed with ${JSON.stringify(signature(first))}, but run ${i + 1} failed with ${JSON.stringify(signature(other))}.`, { runs });
      }
    }

    if (proposal.wrongKind === "value") {
      if (!isAssertionError(first)) {
        return fail(`wrongKind is "value", so the failure must be an assertion error, but it is ${first.errorName}.`, { runs });
      }
      let actual = first.actual;
      // A missing actual is only "undefined" when the assertion states an expected value.
      if (actual === undefined && first.expected !== undefined) actual = "undefined";
      if (actual === undefined) {
        return fail("The assertion failure has no actual value, so it cannot show the wrong value.", { runs });
      }
      if (!wrongValueMatches(target.runner, actual, proposal.wrongValue)) {
        return fail(`The test failed with actual ${short(actual)}, but the report says the wrong value is ${short(proposal.wrongValue)}.`, { runs });
      }
    } else {
      if (isAssertionError(first)) {
        return fail(`wrongKind is "throws", but the test failed with an ${first.errorName} assertion instead of a thrown error.`, { runs });
      }
      if (first.errorName === "SyntaxError") {
        return fail(`wrongKind is "throws", but the test failed with a SyntaxError.`, { runs });
      }
      const text = `${first.errorName}: ${first.message}`;
      if (/MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|Cannot find module|Cannot find package/.test(text)) {
        return fail(`wrongKind is "throws", but the failure is a missing module: ${text}.`, { runs });
      }
      if (!valueAppearsIn(text, proposal.wrongValue)) {
        return fail(`The thrown error ${JSON.stringify(text)} does not contain the wrong value ${JSON.stringify(proposal.wrongValue)}.`, { runs });
      }
      const frame = stackFrames(first.stack).find((f) => !STACK_NOISE.test(f));
      if (frame === undefined) {
        return fail("The stack trace has no frame outside node: and node_modules, so where the error came from cannot be checked.", { runs });
      }
      const rel = toRelative(frame, ws.dir);
      if (rel === undefined) return fail(`The first stack frame ${JSON.stringify(frame)} is outside the workspace.`, { runs });
      if (rel === target.testFile) {
        return fail(`The error was thrown by the test file ${rel}, not by the library source.`, { runs });
      }
      if (!inSourcePaths(target, rel)) {
        flags.push(`The first stack frame ${rel} is neither the test file nor a source path; it was accepted because it is inside the workspace.`);
      }
    }

    if (first.expected !== undefined && !valueAppearsIn(report, first.expected)) {
      flags.push(`The report does not state the expected value ${JSON.stringify(first.expected)}; check it yourself.`);
    }

    const after = await changedFiles(ws);
    if (after.length !== 1 || after[0] !== target.testFile) {
      return fail(`After the runs the only changed file must be ${target.testFile}, but they are ${JSON.stringify(after)}.`, { runs });
    }

    const evidence: ReproEvidence = { failure: first, testSha256, runs, flags };
    const reason = flags.length > 0 ? `The reproduction was accepted with warnings: ${flags.join(" ")}` : "The reproduction test was accepted.";
    return { ok: true, reason, evidence };
  } finally {
    rmSync(checkDir, { recursive: true, force: true });
  }
}

export interface FixArgs {
  target: Target;
  base: Base;
  patch: string;
  acceptedTest: { content: string; sha256: string };
  changedFiles: string[];
  workDir: string;
}

function hashFile(file: string): string {
  try {
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch {
    return "<missing>";
  }
}

export async function checkFix(args: FixArgs): Promise<Verdict> {
  const { target, base, patch, acceptedTest, workDir } = args;
  const fail = (reason: string, evidence?: unknown): Verdict => ({ ok: false, reason, evidence });

  if (args.changedFiles.length === 0) return fail("The fix changed no files.");
  const outside = args.changedFiles.filter((f) => !inSourcePaths(target, f));
  if (outside.length > 0) {
    return fail(`The fix changes files outside the source paths (${target.sourcePaths.join(", ")}): ${outside.join(", ")}.`);
  }

  if (sha256(acceptedTest.content) !== acceptedTest.sha256) {
    return fail("The accepted test's content does not match the recorded sha256, so the test was changed.");
  }

  const checkDir = path.join(workDir, "fix");
  try {
    const ws: Workspace = await freshWorkspace(base, checkDir);
    // Read the diff itself in the workspace first: it may touch files that git status cannot see.
    let touched: string[];
    try {
      touched = (await patchFiles(ws, patch)).filter((f) => !inSourcePaths(target, f));
    } catch (error) {
      return fail(`The patch could not be applied: ${(error as Error).message}`.slice(0, 2000));
    }
    if (touched.length > 0) {
      return fail(`The patch changes files outside the source paths (${target.sourcePaths.join(", ")}): ${touched.join(", ")}.`);
    }

    // Before anything runs, and only added lines: existing code is not blamed for its imports.
    const libraryName = packageName(base.tree);
    const fixRef = installedCopyRef(addedLines(patch), libraryName);
    if (fixRef !== undefined) {
      return fail(installedCopyReason(fixRef, libraryName, "The fix"));
    }

    const testPath = path.join(ws.dir, target.testFile);
    writeNewFile(testPath, acceptedTest.content);
    await commitAll(ws);
    try {
      await applyPatch(ws, patch);
    } catch (error) {
      return fail(`The patch could not be applied: ${(error as Error).message}`.slice(0, 2000));
    }

    // The patch comes from an AI, so verify its effect from the workspace itself.
    const afterPatch = await changedFiles(ws);
    const bad = afterPatch.filter((f) => !inSourcePaths(target, f));
    if (bad.length > 0) {
      return fail(`The patch changes files outside the source paths (${target.sourcePaths.join(", ")}): ${bad.join(", ")}.`);
    }
    for (const file of afterPatch) {
      let link = false;
      try {
        link = lstatSync(path.join(ws.dir, file)).isSymbolicLink();
      } catch {
        link = false; // deleted files are fine
      }
      if (link) return fail(`The patch creates a symlink at ${file}, which is not allowed.`);
    }
    const patched = new Map(afterPatch.map((file) => [file, hashFile(path.join(ws.dir, file))]));

    const setup = await runSteps(ws, target.setup);
    if (setup) {
      return fail(`The setup command failed after applying the fix with exit code ${setup.exitCode}: ${(setup.stderr || setup.stdout).slice(-2000)}`);
    }

    const describe = (run: TestRun): string => {
      const failure = run.failures[0];
      if (failure) {
        return `The failing test is ${JSON.stringify(failure.title)}, actual ${short(failure.actual)}, expected ${short(failure.expected)}.`;
      }
      if (run.parseError) return `It produced no usable report: ${run.parseError}.`;
      if (run.timedOut) return "The run timed out.";
      return `The run exited with code ${run.exitCode} and had ${run.passes} passes.`;
    };

    for (let i = 0; i < 3; i++) {
      const run = await runTests(target, "test", ws);
      if (!runPassed(run)) {
        return fail(`The test still fails after the fix (run ${i + 1} of 3). ${describe(run)}`.slice(0, 2000));
      }
    }

    const suite = await runTests(target, "suite", ws);
    if (!runPassed(suite)) return fail(`The suite does not pass after the fix. ${describe(suite)}`.slice(0, 2000));
    // Both counts go into the evidence: comparing them here would require knowing
    // whether runSuite picks the new test file up, which is not checked.
    if (suite.passes < base.suitePasses) {
      return fail(`The suite reports ${suite.passes} passes, fewer than the base's ${base.suitePasses}, so it probably stopped early.`);
    }

    if (sha256(readFileSync(testPath, "utf8")) !== acceptedTest.sha256) {
      return fail("The accepted test file changed while the fix was checked.");
    }
    for (const [file, hash] of patched) {
      if (hashFile(path.join(ws.dir, file)) !== hash) {
        return fail(`The source file ${file} changed after the patch was applied, so the patch is not the fix.`);
      }
    }

    const evidence = {
      testSha256: acceptedTest.sha256,
      files: afterPatch,
      suitePasses: suite.passes,
      baseSuitePasses: base.suitePasses,
    };
    return { ok: true, reason: "The fix was accepted.", evidence };
  } finally {
    rmSync(checkDir, { recursive: true, force: true });
  }
}
