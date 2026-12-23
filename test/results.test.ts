import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { parseMocha, parseTap, extractMochaJson, runPassed } from "../src/results.ts";
import { RUNNER_OUTPUT } from "./helpers.ts";

const read = (name: string) => readFileSync(path.join(RUNNER_OUTPUT, name), "utf8");

test("mocha: mixed output with noise and both value styles", () => {
  const run = parseMocha(read("mocha-mixed.txt"), "", 6);
  assert.equal(run.parseError, undefined);
  assert.equal(run.passes, 1);
  assert.equal(run.pending, 1);
  assert.deepEqual(
    run.failures.map((f) => f.title),
    ["num", "str", "undef", "type", "obj", "throws"],
  );
  const [num, str, undef, type, obj, thrown] = run.failures;
  assert.equal(num?.actual, "4");
  assert.equal(num?.expected, "5");
  assert.equal(str?.actual, "a");
  assert.equal(str?.expected, "b");
  assert.equal(undef?.actual, undefined);
  assert.equal(undef?.expected, "1");
  assert.equal(type?.actual, "4");
  assert.equal(type?.expected, "4");
  assert.equal(obj?.actual, '{\n  "x": [\n    3\n    1\n  ]\n  "y-z": "q"\n}');
  assert.equal(obj?.expected, "{}");
  assert.equal(thrown?.errorName, "TypeError");
  assert.match(thrown?.stack ?? "", /mixed\.mjs/);
});

test("mocha: extract survives braces in strings", () => {
  assert.equal(extractMochaJson('x {\n  "stats": {"a": "}{"} }'), '{\n  "stats": {"a": "}{"} }');
  assert.equal(extractMochaJson('x {\n  "stats": {"a": "}{"\n'), undefined);
  assert.equal(extractMochaJson('noise {\n  "stat": 1}'), undefined);
});

test("mocha: no JSON with exit 0 is a parseError", () => {
  const run = parseMocha("", "", 0);
  assert.ok(run.parseError);
  assert.equal(runPassed(run), false);
});

test("mocha: syntax and import errors are parseErrors", () => {
  for (const name of ["mocha-syntax.err", "mocha-import.err"]) {
    const run = parseMocha("", read(name), 1);
    assert.ok(run.parseError, name);
    assert.match(run.output, name === "mocha-syntax.err" ? /SyntaxError/ : /ERR_MODULE_NOT_FOUND/);
  }
});

test("tap: passing output", () => {
  const run = parseTap(read("tap-passing.txt"), 0);
  assert.equal(run.parseError, undefined);
  assert.equal(run.passes, 2);
  assert.equal(run.pending, 0);
  assert.deepEqual(run.failures, []);
  assert.equal(runPassed(run), true);
});

test("tap: object diff, values and escaped titles", () => {
  const run = parseTap(read("tap-objects.txt"), 1);
  assert.equal(run.parseError, undefined);
  assert.equal(run.failures.length, 3);
  assert.deepEqual(
    run.failures.map((f) => f.title),
    ["same", "odd # name", "should throw"],
  );
  assert.match(run.failures[0]?.message ?? "", /--- expected/);
  assert.match(run.failures[0]?.message ?? "", /\+    2,/);
  assert.equal(run.failures[0]?.actual, undefined);
  assert.equal(run.failures[1]?.actual, 'text: "x"');
  assert.equal(run.failures[1]?.expected, "null");
  assert.equal(run.failures[2]?.errorName, "AssertionError");
  assert.equal(run.failures[2]?.actual, undefined);
});

test("tap: skipped and todo are pending, not failures", () => {
  const run = parseTap(read("tap-skipped.txt"), 0);
  assert.equal(run.parseError, undefined);
  assert.equal(run.failures.length, 0);
  assert.equal(run.pending, 4);
  assert.equal(run.passes, 0);
});

test("tap: nested thrown error is the only failure", () => {
  const run = parseTap(read("tap-thrown.txt"), 1);
  assert.equal(run.parseError, undefined);
  assert.equal(run.failures.length, 1);
  assert.equal(run.passes, 1);
  const failure = run.failures[0];
  assert.equal(failure?.errorName, "TypeError");
  assert.equal(failure?.message, "Cannot read properties of null (reading 'foo')");
  assert.match(failure?.stack ?? "", /thrown\.js:2:52/);
});

test("tap: process.exit output has a broken plan", () => {
  const run = parseTap(read("tap-exit0.txt"), 0);
  assert.ok(run.parseError);
});

test("tap: no plan, syntax and import errors are parseErrors", () => {
  for (const [output, code] of [
    [read("tap-syntax.err"), 1],
    [read("tap-import.err"), 1],
    ["", 0],
    ["TAP version 13\nok 1 - a\n", 0],
  ] as const) {
    const run = parseTap(output, code);
    assert.ok(run.parseError, output.slice(0, 40));
  }
});

test("tap: fewer results than planned is a parseError", () => {
  const run = parseTap("TAP version 13\nok 1 - a\n1..2\n", 0);
  assert.ok(run.parseError);
});

test("an empty actual or expected value is a quoted empty string", () => {
  const mocha = `{
  "stats": {"passes": 0, "failures": 1},
  "failures": [{"title": "empty", "err": {"message": "nope", "actual": "", "expected": "''"}}]
}`;
  const fromMocha = parseMocha(mocha, "", 1);
  assert.equal(fromMocha.failures[0]?.actual, '""');
  assert.equal(fromMocha.failures[0]?.expected, "''");

  const tap = [
    "TAP version 13",
    "not ok 1 - empty",
    "  ---",
    "  found: ''",
    "  wanted: ''",
    "  ...",
    "1..1",
  ].join("\n");
  const fromTap = parseTap(tap, 1);
  assert.equal(fromTap.failures[0]?.actual, '""');
  assert.equal(fromTap.failures[0]?.expected, '""');
});

test("runPassed requires exit 0, results and no failures", () => {
  assert.equal(runPassed({ exitCode: 0, timedOut: false, passes: 1, pending: 0, failures: [], output: "" }), true);
  assert.equal(runPassed({ exitCode: 0, timedOut: false, passes: 0, pending: 0, failures: [], output: "" }), false);
  assert.equal(runPassed({ exitCode: 1, timedOut: false, passes: 1, pending: 0, failures: [], output: "" }), false);
  assert.equal(runPassed({ exitCode: 0, timedOut: true, passes: 1, pending: 0, failures: [], output: "" }), false);
  assert.equal(runPassed({ exitCode: 0, timedOut: false, passes: 1, pending: 0, failures: [], parseError: "x", output: "" }), false);
});
