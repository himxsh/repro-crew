import { parse as parseYaml } from "yaml";
import { runCommand } from "./sandbox.ts";
import type { Failure, Target, TestRun, Workspace } from "./types.ts";

const MOCHA_HEAD = '{\n  "stats"';

/** Extracts the mocha JSON reporter object; noise may surround it. */
export function extractMochaJson(output: string): string | undefined {
  const start = output.indexOf(MOCHA_HEAD);
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < output.length; i++) {
    const ch = output[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return output.slice(start, i + 1);
    }
  }
  return undefined;
}

function stringify(value: unknown): string {
  // An empty actual or expected is a value, not a missing one.
  if (value === "") return '""';
  return typeof value === "string" ? value : JSON.stringify(value);
}

interface MochaErr {
  name?: unknown;
  message?: unknown;
  stack?: unknown;
  actual?: unknown;
  expected?: unknown;
}

interface MochaTest {
  title?: unknown;
  err?: MochaErr;
}

function mochaFailure(test: MochaTest): Failure {
  const err = test.err ?? {};
  const stack = typeof err.stack === "string" ? err.stack : "";
  // mocha omits err.name for plain thrown errors; the stack still starts with it.
  const fromStack = /^([A-Za-z_$][\w$]*(?:Error|Exception))\b/.exec(stack)?.[1];
  const failure: Failure = {
    title: typeof test.title === "string" ? test.title : "",
    errorName: typeof err.name === "string" ? err.name : (fromStack ?? "Error"),
    message: typeof err.message === "string" ? err.message : "",
    stack,
  };
  if (err.actual !== undefined) failure.actual = stringify(err.actual);
  if (err.expected !== undefined) failure.expected = stringify(err.expected);
  return failure;
}

export function parseMocha(stdout: string, stderr: string, exitCode: number): TestRun {
  const output = stderr ? `${stdout}\n${stderr}`.trim() : stdout;
  const run: TestRun = { exitCode, timedOut: false, passes: 0, pending: 0, failures: [], output };
  const json = extractMochaJson(stdout);
  if (json === undefined) {
    // process.exit(0) prints nothing but exits 0; syntax/import errors print to stderr.
    const tail = (stderr || stdout).trim().split("\n").slice(-4).join("\n");
    run.parseError = exitCode === 0 && !stderr.trim()
      ? "mocha printed no JSON report and exited 0 (the test probably called process.exit)"
      : `mocha printed no JSON report: ${tail || "(no output)"}`;
    return run;
  }
  let parsed: { stats?: Record<string, unknown>; failures?: MochaTest[]; pending?: unknown[] };
  try {
    parsed = JSON.parse(json) as typeof parsed;
  } catch (error) {
    run.parseError = `mocha JSON report is invalid: ${(error as Error).message}`;
    return run;
  }
  run.passes = typeof parsed.stats?.passes === "number" ? parsed.stats.passes : 0;
  run.pending = Array.isArray(parsed.pending)
    ? parsed.pending.length
    : typeof parsed.stats?.pending === "number"
      ? parsed.stats.pending
      : 0;
  run.failures = (parsed.failures ?? []).map(mochaFailure);
  return run;
}

// ---------------------------------------------------------------- TAP

interface TapNode {
  depth: number;
  ok: boolean;
  title: string;
  directive?: string;
  diagnostics?: string;
  children: TapNode[];
}

function tapValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === "") return '""';
  return typeof value === "string" ? value : JSON.stringify(value);
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

function tapFailure(node: TapNode): Failure {
  const title = node.title;
  const base: Failure = { title, errorName: "AssertionError", message: title, stack: "" };
  const raw = node.diagnostics;
  if (raw === undefined) return base;
  let diag: Record<string, unknown>;
  try {
    const parsed = parseYaml(raw);
    if (typeof parsed !== "object" || parsed === null) throw new Error("not an object");
    diag = parsed as Record<string, unknown>;
  } catch {
    base.message = firstLine(raw);
    return base;
  }
  const stack = typeof diag.stack === "string" ? diag.stack : "";
  base.stack = stack;

  if (typeof diag.tapCaught === "string") {
    base.errorName = typeof diag.type === "string" ? diag.type : "Error";
    base.message = title;
    return base;
  }
  if ("found" in diag || "wanted" in diag) {
    base.actual = tapValue(diag.found);
    base.expected = tapValue(diag.wanted);
    base.message = `${title}: ${base.actual ?? "undefined"} !== ${base.expected ?? "undefined"}`;
    return base;
  }
  if (typeof diag.diff === "string") {
    base.message = `${title}\n${diag.diff.trim()}`;
    return base;
  }
  return base;
}

function splitDirective(text: string): { title: string; directive?: string } {
  for (let j = 0; j < text.length; j++) {
    if (text[j] === "\\" && text[j + 1] === "#") {
      j++;
      continue;
    }
    if (text[j] === "#" && (j === 0 || text[j - 1] === " ")) {
      return { title: text.slice(0, Math.max(0, j - 1)).trim().replace(/\\#/g, "#"), directive: text.slice(j + 1).trim() };
    }
  }
  return { title: text.trim().replace(/\\#/g, "#") };
}

/**
 * Parses TAP 13 with 4-space nested subtests. In TAP a parent's result line comes
 * after its children, so nodes are opened by "# Subtest:" and closed by their line.
 */
export function parseTap(output: string, exitCode: number): TestRun {
  const run: TestRun = { exitCode, timedOut: false, passes: 0, pending: 0, failures: [], output };
  const lines = output.split("\n");
  const roots: TapNode[] = [];
  const open = new Map<number, TapNode>();
  let last: TapNode | undefined;
  let plan: number | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";

    if (/^\s*---\s*$/.test(line)) {
      const block: string[] = [];
      while (i + 1 < lines.length && !/^\s*\.\.\.\s*$/.test(lines[i + 1] ?? "")) {
        i++;
        block.push(lines[i] ?? "");
      }
      i++;
      if (last) last.diagnostics = block.join("\n");
      continue;
    }

    const planMatch = /^(\s*)1\.\.(\d+)\s*$/.exec(line);
    if (planMatch) {
      if ((planMatch[1] ?? "").length === 0) plan = Number(planMatch[2]);
      continue;
    }

    const subtest = /^(\s*)# Subtest:\s*(.*)$/.exec(line);
    if (subtest) {
      const depth = (subtest[1] ?? "").length / 4;
      for (const d of [...open.keys()]) if (d >= depth) open.delete(d);
      const node: TapNode = { depth, ok: false, title: (subtest[2] ?? "").trim().replace(/\\#/g, "#"), children: [] };
      const parent = open.get(depth - 1);
      if (parent) parent.children.push(node);
      else roots.push(node);
      open.set(depth, node);
      last = node;
      continue;
    }

    const result = /^(\s*)(not )?ok\s+(\d+)(?:\s*-\s*(.*))?$/.exec(line);
    if (!result) continue;
    const depth = (result[1] ?? "").length / 4;
    const { title, directive } = splitDirective(result[4] ?? "");
    const closing = open.get(depth);
    if (closing) {
      closing.ok = result[2] === undefined;
      if (directive !== undefined) closing.directive = directive;
      if (title && closing.title === "") closing.title = title;
      for (const d of [...open.keys()]) if (d >= depth) open.delete(d);
      last = closing;
      continue;
    }
    const node: TapNode = { depth, ok: result[2] === undefined, title, children: [] };
    if (directive !== undefined) node.directive = directive;
    const parent = open.get(depth - 1);
    if (parent) parent.children.push(node);
    else roots.push(node);
    last = node;
  }

  let count = 0;
  const visit = (node: TapNode): void => {
    const dir = node.directive?.toUpperCase() ?? "";
    const pending = dir.startsWith("SKIP") || dir.startsWith("TODO");
    if (node.children.length > 0) {
      for (const child of node.children) visit(child);
      return;
    }
    count++;
    if (pending) run.pending++;
    else if (node.ok) run.passes++;
    else run.failures.push(tapFailure(node));
  };
  for (const root of roots) visit(root);

  if (plan === undefined) {
    run.parseError = "tap output has no plan line (1..N)";
  } else if (roots.length !== plan) {
    // tap itself reports the same mismatch as "# test count(n) != plan(m)".
    run.parseError = `tap output planned ${plan} tests but reported ${roots.length}`;
  }
  return run;
}

// ---------------------------------------------------------------- running

export function parseOutput(target: Target, stdout: string, stderr: string, exitCode: number): TestRun {
  return target.runner === "mocha" ? parseMocha(stdout, stderr, exitCode) : parseTap(stdout, exitCode);
}

export async function runTests(
  target: Target,
  kind: "test" | "suite",
  ws: Workspace,
  timeoutMs?: number,
): Promise<TestRun> {
  const cmd = kind === "test" ? target.runTest : target.runSuite;
  const result = await runCommand(cmd, { cwd: ws.dir, readable: ws.readable, timeoutMs });
  const run = parseOutput(target, result.stdout, result.stderr, result.exitCode);
  run.timedOut = result.timedOut;
  return run;
}

export function runPassed(run: TestRun): boolean {
  return (
    run.exitCode === 0 &&
    !run.timedOut &&
    run.parseError === undefined &&
    run.failures.length === 0 &&
    run.passes >= 1
  );
}
