import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadTarget } from "../src/target.ts";
import { makeWorkDir, writeTinyTarget } from "./helpers.ts";

function targetFile(dir: string, patch: Record<string, unknown>): string {
  const file = path.join(dir, "target.json");
  writeFileSync(
    file,
    JSON.stringify({
      id: "tiny",
      library: "tiny",
      issue: "https://example.invalid/1",
      report: path.join(import.meta.dirname, "fixtures/tiny-lib/report.md"),
      source: { path: path.join(import.meta.dirname, "fixtures/tiny-lib") },
      install: [],
      setup: [],
      runner: "mocha",
      testFile: "test/repro.test.js",
      runTest: ["mocha"],
      runSuite: ["mocha"],
      sourcePaths: ["lib/"],
      ...patch,
    }),
  );
  return file;
}

function rejects(patch: Record<string, unknown>, pattern: RegExp): void {
  const file = targetFile(makeWorkDir("target"), patch);
  assert.throws(() => loadTarget(file), pattern);
}

test("a valid target loads and resolves paths", () => {
  const { target, report } = loadTarget(writeTinyTarget(makeWorkDir("target-ok")));
  assert.equal(target.id, "tiny");
  assert.equal(target.runner, "mocha");
  assert.ok(path.isAbsolute((target.source as { path: string }).path));
  assert.match(report, /hasTag/);
});

test("the bench targets are valid", () => {
  for (const name of ["semver-757", "yargs-367", "yargs-193", "validator-2383", "yargs-506"]) {
    const { target } = loadTarget(path.join(import.meta.dirname, "../bench/targets", `${name}.json`));
    assert.equal(target.id, name);
  }
});

test("an id that does not match the allowed pattern is rejected", () => {
  rejects({ id: "Tiny Lib" }, /"id" must match/);
});

test("an unknown runner is rejected", () => {
  rejects({ runner: "jest" }, /unknown runner/);
});

test("an absolute testFile is rejected", () => {
  rejects({ testFile: "/test/repro.test.js" }, /must be relative/);
});

test("a testFile with .. is rejected", () => {
  rejects({ testFile: "../repro.test.js" }, /must not contain "\.\."/);
});

test("an absolute or parent sourcePaths entry is rejected", () => {
  rejects({ sourcePaths: ["/lib/"] }, /must be relative/);
  rejects({ sourcePaths: ["../lib/"] }, /must not contain "\.\."/);
  rejects({ sourcePaths: [""] }, /must be a non-empty string/);
});

test("a testFile inside a source path is rejected", () => {
  rejects({ testFile: "lib/repro.test.js", sourcePaths: ["lib/"] }, /must not be inside source path/);
  rejects({ testFile: "index.js", sourcePaths: ["index.js"] }, /must not be inside source path/);
});

test("a source with both repo and path, or neither, is rejected", () => {
  rejects({ source: { repo: "x", commit: "y", path: "/tmp" } }, /not both/);
  rejects({ source: {} }, /repo and commit, or path/);
});

test("missing and malformed fields are reported clearly", () => {
  rejects({ id: undefined }, /"id" must be a non-empty string/);
  rejects({ install: "npm install" }, /"install" must be an array/);
  rejects({ runTest: [] }, /"runTest" must be a non-empty array/);
  rejects({ report: "/nope/missing.md" }, /report not found/);
});

test("a missing target file is reported", () => {
  assert.throws(() => loadTarget(path.join(makeWorkDir("target-missing"), "nope.json")), /file does not exist/);
});

test("invalid JSON is reported", () => {
  const file = path.join(makeWorkDir("target-json"), "bad.json");
  writeFileSync(file, "{ not json");
  assert.throws(() => loadTarget(file), /not valid JSON/);
});
