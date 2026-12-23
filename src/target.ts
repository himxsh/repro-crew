import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Runner, Source, Target } from "./types.ts";

export interface LoadedTarget {
  target: Target;
  report: string;
}

const RUNNERS: Runner[] = ["mocha", "tap"];

function fail(file: string, message: string): never {
  throw new Error(`Invalid target ${file}: ${message}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, file: string, field: string): string {
  if (typeof value !== "string" || value === "") fail(file, `"${field}" must be a non-empty string`);
  return value;
}

function stringArray(value: unknown, file: string, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0) fail(file, `"${field}" must be a non-empty array`);
  return value.map((item, i) => nonEmptyString(item, file, `${field}[${i}]`));
}

function commands(value: unknown, file: string, field: string): string[][] {
  if (!Array.isArray(value)) fail(file, `"${field}" must be an array of commands`);
  return value.map((cmd, i) => {
    if (!Array.isArray(cmd) || cmd.length === 0) fail(file, `"${field}[${i}]" must be a non-empty array`);
    return cmd.map((arg, j) => nonEmptyString(arg, file, `${field}[${i}][${j}]`));
  });
}

/** Rejects absolute paths and any `..` segment. */
function relativePath(value: unknown, file: string, field: string): string {
  const p = nonEmptyString(value, file, field);
  if (path.posix.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p)) fail(file, `"${field}" must be relative, got ${p}`);
  const norm = p.replace(/\\/g, "/");
  if (norm.split("/").includes("..")) fail(file, `"${field}" must not contain "..", got ${p}`);
  const clean = norm.replace(/^(?:\.\/)+/, "");
  if (clean === "" || clean === ".") fail(file, `"${field}" must name a path`);
  return clean;
}

function parseSource(value: unknown, file: string): Source {
  if (!isObject(value)) fail(file, '"source" must be an object');
  const hasRepo = "repo" in value || "commit" in value;
  const hasPath = "path" in value;
  if (hasRepo && hasPath) fail(file, '"source" must have either repo/commit or path, not both');
  if (hasPath) {
    return { path: nonEmptyString(value.path, file, "source.path") };
  }
  if (!hasRepo) fail(file, '"source" must have repo and commit, or path');
  return {
    repo: nonEmptyString(value.repo, file, "source.repo"),
    commit: nonEmptyString(value.commit, file, "source.commit"),
  };
}

export function loadTarget(file: string): LoadedTarget {
  const abs = path.resolve(file);
  if (!existsSync(abs)) fail(abs, "file does not exist");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(abs, "utf8"));
  } catch (error) {
    fail(abs, `not valid JSON (${(error as Error).message})`);
  }
  if (!isObject(raw)) fail(abs, "must be a JSON object");

  const id = nonEmptyString(raw.id, abs, "id");
  if (!/^[a-z0-9-]+$/.test(id)) fail(abs, `"id" must match /^[a-z0-9-]+$/, got ${id}`);

  const runner = nonEmptyString(raw.runner, abs, "runner");
  if (!RUNNERS.includes(runner as Runner)) fail(abs, `unknown runner "${runner}"`);

  const testFile = relativePath(raw.testFile, abs, "testFile");
  if (!Array.isArray(raw.sourcePaths) || raw.sourcePaths.length === 0) fail(abs, '"sourcePaths" must be a non-empty array');
  const sourcePaths = raw.sourcePaths.map((p, i) => relativePath(p, abs, `sourcePaths[${i}]`));
  for (const sourcePath of sourcePaths) {
    const inside = sourcePath.endsWith("/") ? testFile.startsWith(sourcePath) : testFile === sourcePath;
    if (inside) fail(abs, `"testFile" (${testFile}) must not be inside source path ${sourcePath}`);
  }

  const source = parseSource(raw.source, abs);
  const reportField = nonEmptyString(raw.report, abs, "report");
  const dir = path.dirname(abs);

  const target: Target = {
    id,
    library: nonEmptyString(raw.library, abs, "library"),
    issue: nonEmptyString(raw.issue, abs, "issue"),
    report: reportField,
    source: "path" in source ? { path: path.resolve(dir, source.path) } : source,
    install: commands(raw.install, abs, "install"),
    setup: commands(raw.setup, abs, "setup"),
    runner: runner as Runner,
    testFile,
    runTest: stringArray(raw.runTest, abs, "runTest"),
    runSuite: stringArray(raw.runSuite, abs, "runSuite"),
    sourcePaths,
  };
  if (typeof raw.testExample === "string") target.testExample = raw.testExample;
  if (typeof raw.testHint === "string") target.testHint = raw.testHint;

  const reportPath = path.resolve(dir, reportField);
  if (!existsSync(reportPath)) fail(abs, `report not found at ${reportPath}`);
  return { target, report: readFileSync(reportPath, "utf8") };
}
