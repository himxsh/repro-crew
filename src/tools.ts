import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runTests, runPassed } from "./results.ts";
import { runCommand } from "./sandbox.ts";
import { runSteps } from "./workspace.ts";
import type { Target, TestRun, Workspace } from "./types.ts";
import type { ToolDef } from "./model.ts";

export const READ_TOOLS = ["list_files", "read_file", "search"];
export const TRIAGE_TOOLS = [...READ_TOOLS, "submit_triage"];
export const REPRO_TOOLS = [...READ_TOOLS, "write_test", "run_test", "submit_reproduction"];
export const FIX_TOOLS = [...READ_TOOLS, "edit_file", "write_file", "run_test", "run_suite", "submit_fix"];

const MAX_FILES = 400;
const MAX_MATCHES = 60;
const MAX_LINE = 300;
const MAX_READ_LINES = 400;
const MAX_READ_CHARS = 30000;
const MAX_SUMMARY = 4000;

export interface ToolContext {
  ws: Workspace;
  target: Target;
}

export interface ToolOutcome {
  content: string;
  /** Set by a finishing tool: the arguments the agent submitted. */
  done?: Record<string, unknown>;
}

export interface ToolKit {
  defs(names: string[]): ToolDef[];
  run(name: string, args: unknown): Promise<ToolOutcome>;
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** Refuses anything that resolves outside the workspace, or into .git or node_modules. */
function safePath(root: string, input: unknown): string {
  if (typeof input !== "string" || input.trim() === "") throw new Error("path must be a non-empty string");
  if (path.isAbsolute(input) || /^[A-Za-z]:[\\/]/.test(input)) throw new Error(`path must be relative: ${input}`);
  const asked = path.normalize(input).split(path.sep);
  if (asked.includes("..")) throw new Error(`path must not climb out of the workspace: ${input}`);
  if (asked.includes(".git")) throw new Error(`path is inside .git: ${input}`);
  if (asked.includes("node_modules")) throw new Error(`path is inside node_modules: ${input}`);
  const full = path.resolve(root, input);
  // Walk up to the deepest existing folder: realpath also sees through symlinked parents.
  let existing = full;
  const suffix: string[] = [];
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    suffix.unshift(path.basename(existing));
    existing = parent;
  }
  const real = path.join(realOrSelf(existing), ...suffix);
  const rel = path.relative(realpathSync(root), real);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`path is outside the workspace: ${input}`);
  const segments = rel === "" ? [] : rel.split(path.sep);
  if (segments.includes(".git")) throw new Error(`path is inside .git: ${input}`);
  if (segments.includes("node_modules")) throw new Error(`path is inside node_modules: ${input}`);
  return real;
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  return value;
}

function integer(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${field} must be a non-negative whole number`);
  return n;
}

async function gitLsFiles(ws: Workspace): Promise<string[]> {
  const result = await runCommand(["git", "ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: ws.dir,
    readable: ws.readable,
    timeoutMs: 60000,
  });
  if (result.exitCode !== 0) throw new Error(`git ls-files failed: ${(result.stderr || result.stdout).slice(0, 500)}`);
  return result.stdout.split("\n").filter((line) => line !== "");
}

function inSourcePaths(target: Target, file: string): boolean {
  return target.sourcePaths.some((p) => (p.endsWith("/") ? file.startsWith(p) : file === p));
}

function failureText(run: TestRun, limit: number): string[] {
  const lines: string[] = [];
  for (const failure of run.failures.slice(0, limit)) {
    lines.push(`failure: ${failure.title}`);
    lines.push(`error: ${failure.errorName}`);
    lines.push(`actual: ${failure.actual ?? "undefined"}`);
    lines.push(`expected: ${failure.expected ?? "undefined"}`);
    lines.push(`message: ${failure.message}`);
  }
  return lines;
}

/** A short account of a test run: what passed, what failed and why. */
export function summarize(run: TestRun, maxFailures = 1): string {
  const lines: string[] = [];
  lines.push(
    `${runPassed(run) ? "passed" : "failed"}: ${run.passes} passes, ${run.pending} pending, ${run.failures.length} failures, exit code ${run.exitCode}${run.timedOut ? ", timed out" : ""}`,
  );
  if (run.parseError) lines.push(`no usable test report: ${run.parseError}`);
  lines.push(...failureText(run, maxFailures));
  if (!runPassed(run)) {
    const tail = run.output.trim().split("\n").slice(-20).join("\n");
    if (tail !== "") lines.push(`output tail:\n${tail}`);
  }
  return lines.join("\n").slice(0, MAX_SUMMARY);
}

async function runKind(target: Target, ws: Workspace, kind: "test" | "suite"): Promise<TestRun> {
  const setup = await runSteps(ws, target.setup);
  if (setup) throw new Error(`The setup command failed with exit code ${setup.exitCode}: ${(setup.stderr || setup.stdout).slice(-1000)}`);
  return runTests(target, kind, ws);
}

const PARAMETERS = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: "object",
  properties,
  required,
});

const PATH = { type: "string", description: "A path relative to the workspace root." };
const CONTENTS = { type: "string", description: "The full file contents." };

export function createTools(ctx: ToolContext): ToolKit {
  const { ws, target } = ctx;
  const root = realpathSync(ws.dir);
  let wroteTest = false;
  const changed = new Set<string>();
  let ranTest = false;
  let ranSuite = false;

  const defs: ToolDef[] = [
    {
      type: "function",
      function: {
        name: "list_files",
        description: "Lists files tracked by git, at most 400.",
        parameters: PARAMETERS({ dir: PATH }, []),
      },
    },
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Reads a file with line numbers; 400 lines at most.",
        parameters: PARAMETERS(
          { path: PATH, offset: { type: "integer", description: "First line, from 1." }, limit: { type: "integer" } },
          ["path"],
        ),
      },
    },
    {
      type: "function",
      function: {
        name: "search",
        description: "Fixed-string search in the workspace, at most 60 matches.",
        parameters: PARAMETERS({ text: { type: "string" }, dir: PATH }, ["text"]),
      },
    },
    {
      type: "function",
      function: {
        name: "write_test",
        description: `Writes the reproduction test to ${target.testFile}.`,
        parameters: PARAMETERS({ content: CONTENTS }, ["content"]),
      },
    },
    {
      type: "function",
      function: {
        name: "run_test",
        description: "Runs setup and the reproduction test.",
        parameters: PARAMETERS({}),
      },
    },
    {
      type: "function",
      function: {
        name: "run_suite",
        description: "Runs setup and the whole test suite.",
        parameters: PARAMETERS({}),
      },
    },
    {
      type: "function",
      function: {
        name: "edit_file",
        description: "Replaces exactly one occurrence of old with new.",
        parameters: PARAMETERS(
          { path: PATH, old: { type: "string" }, new: { type: "string" } },
          ["path", "old", "new"],
        ),
      },
    },
    {
      type: "function",
      function: {
        name: "write_file",
        description: "Replaces a source file with new contents.",
        parameters: PARAMETERS({ path: PATH, content: CONTENTS }, ["path", "content"]),
      },
    },
    {
      type: "function",
      function: {
        name: "submit_triage",
        description: "Finishes the triage with what the report says.",
        parameters: PARAMETERS(
          {
            isBug: { type: "boolean" },
            input: { type: "string" },
            expected: { type: "string" },
            actual: { type: "string" },
            likelyFiles: { type: "array", items: { type: "string" } },
            reason: { type: "string" },
          },
          ["isBug", "input", "expected", "actual", "likelyFiles", "reason"],
        ),
      },
    },
    {
      type: "function",
      function: {
        name: "submit_reproduction",
        description: "Finishes the reproduction after writing and running the test.",
        parameters: PARAMETERS(
          {
            quote: { type: "string", description: "Copied exactly from the report." },
            wrongValue: { type: "string", description: "The wrong value from the quote." },
            wrongKind: { type: "string", enum: ["value", "throws"] },
          },
          ["quote", "wrongValue", "wrongKind"],
        ),
      },
    },
    {
      type: "function",
      function: {
        name: "submit_fix",
        description: "Finishes the fix after the test and the suite pass.",
        parameters: PARAMETERS({ summary: { type: "string" } }, ["summary"]),
      },
    },
  ];

  const handlers: Record<string, (args: Record<string, unknown>) => Promise<ToolOutcome>> = {
    async list_files(args) {
      let prefix = args.dir === undefined ? "" : text(args.dir, "dir").replace(/^\.\//, "").replace(/\/+$/, "");
      if (prefix === ".") prefix = "";
      const all = await gitLsFiles(ws);
      const files = prefix === "" ? all : all.filter((f) => f === prefix || f.startsWith(`${prefix}/`));
      const shown = files.slice(0, MAX_FILES);
      const more = files.length > shown.length ? `\n(${files.length - shown.length} more files not shown)` : "";
      return { content: shown.join("\n") + more || "(no files)" };
    },

    async read_file(args) {
      const file = safePath(root, args.path);
      const offset = integer(args.offset, "offset") ?? 1;
      const limit = integer(args.limit, "limit") ?? MAX_READ_LINES;
      const content = readFileSync(file, "utf8");
      const all = content.split("\n");
      const slice = all.slice(Math.max(0, offset - 1), Math.max(0, offset - 1) + Math.min(limit, MAX_READ_LINES));
      const numbered = slice.map((line, i) => `${offset + i}\t${line}`).join("\n");
      const more = offset - 1 + slice.length < all.length ? `\n(more lines follow; use offset=${offset + slice.length})` : "";
      return { content: (numbered + more).slice(0, MAX_READ_CHARS) };
    },

    async search(args) {
      const needle = text(args.text, "text");
      const dir = args.dir === undefined ? undefined : safePath(root, args.dir);
      const cmd = ["git", "grep", "-n", "-I", "-F", "-e", needle];
      if (dir !== undefined) cmd.push("--", path.relative(root, dir) || ".");
      const result = await runCommand(cmd, { cwd: ws.dir, readable: ws.readable, timeoutMs: 60000 });
      if (result.exitCode === 1) return { content: "(no matches)" };
      if (result.exitCode !== 0) throw new Error(`git grep failed: ${(result.stderr || result.stdout).slice(0, 500)}`);
      const lines = result.stdout.split("\n").filter((line) => line !== "");
      const shown = lines.slice(0, MAX_MATCHES).map((line) => line.slice(0, MAX_LINE));
      if (lines.length > shown.length) shown.push(`(${lines.length - shown.length} more matches not shown)`);
      return { content: shown.join("\n") || "(no matches)" };
    },

    async write_test(args) {
      const content = text(args.content, "content");
      const file = safePath(root, target.testFile);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
      wroteTest = true;
      return { content: `Wrote ${target.testFile}. Run run_test to see it fail.` };
    },

    async run_test() {
      const run = await runKind(target, ws, "test");
      ranTest = true;
      return { content: summarize(run, 1) };
    },

    async run_suite() {
      const run = await runKind(target, ws, "suite");
      ranSuite = true;
      return { content: summarize(run, 5) };
    },

    async edit_file(args) {
      const requested = text(args.path, "path");
      if (!inSourcePaths(target, requested.replace(/^\.\//, ""))) {
        throw new Error(`edit_file may only change ${target.sourcePaths.join(", ")}, not ${requested}`);
      }
      const file = safePath(root, requested);
      const old = text(args.old, "old");
      const replacement = text(args.new, "new");
      if (old === "") throw new Error("old must not be empty");
      const content = readFileSync(file, "utf8");
      const first = content.indexOf(old);
      if (first < 0) throw new Error(`old text does not occur in ${requested}`);
      if (content.indexOf(old, first + old.length) >= 0) {
        throw new Error(`old text occurs more than once in ${requested}; it must occur exactly once`);
      }
      // A function replacement inserts the text literally, so "$&" is not special.
      writeFileSync(file, content.replace(old, () => replacement));
      changed.add(requested);
      return { content: `Edited ${requested}.` };
    },

    async write_file(args) {
      const requested = text(args.path, "path");
      if (!inSourcePaths(target, requested.replace(/^\.\//, ""))) {
        throw new Error(`write_file may only change ${target.sourcePaths.join(", ")}, not ${requested}`);
      }
      const file = safePath(root, requested);
      writeFileSync(file, text(args.content, "content"));
      changed.add(requested);
      return { content: `Wrote ${requested}.` };
    },

    async submit_triage(args) {
      if (typeof args.isBug !== "boolean") throw new Error("isBug must be true or false");
      const likelyFiles = args.likelyFiles;
      if (!Array.isArray(likelyFiles) || !likelyFiles.every((f) => typeof f === "string")) {
        throw new Error("likelyFiles must be an array of paths");
      }
      const done: Record<string, unknown> = {
        isBug: args.isBug,
        input: text(args.input, "input"),
        expected: text(args.expected, "expected"),
        actual: text(args.actual, "actual"),
        likelyFiles,
        reason: text(args.reason, "reason"),
      };
      return { content: "Triage submitted.", done };
    },

    async submit_reproduction(args) {
      const quote = text(args.quote, "quote");
      const wrongValue = text(args.wrongValue, "wrongValue");
      if (wrongValue.trim() === "") throw new Error("wrongValue must not be empty");
      const wrongKind = args.wrongKind;
      if (wrongKind !== "value" && wrongKind !== "throws") throw new Error('wrongKind must be "value" or "throws"');
      if (!wroteTest) throw new Error("write_test must be called before submit_reproduction");
      return { content: "Reproduction submitted.", done: { quote, wrongValue, wrongKind } };
    },

    async submit_fix(args) {
      const summary = text(args.summary, "summary");
      if (summary.trim() === "") throw new Error("summary must not be empty");
      if (changed.size === 0) throw new Error("No file changed yet; edit a source file before submit_fix");
      const notes = [];
      if (!ranTest) notes.push("run_test was not called");
      if (!ranSuite) notes.push("run_suite was not called");
      const more = notes.length > 0 ? ` Note: ${notes.join(" and ")}.` : "";
      return { content: `Fix submitted.${more}`, done: { summary, files: [...changed] } };
    },
  };

  const byName = new Map(defs.map((def) => [def.function.name, def]));

  return {
    defs(names) {
      return names.flatMap((name) => {
        const def = byName.get(name);
        return def === undefined ? [] : [def];
      });
    },
    async run(name, args) {
      const handler = handlers[name];
      if (handler === undefined) return { content: `Unknown tool: ${name}` };
      if (typeof args !== "object" || args === null || Array.isArray(args)) {
        return { content: "The tool arguments must be a JSON object." };
      }
      try {
        return await handler(args as Record<string, unknown>);
      } catch (error) {
        return { content: `Error: ${(error as Error).message}` };
      }
    },
  };
}
