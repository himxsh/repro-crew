import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { normalizeMessage, sameValue, signature, valueAppearsIn, tokenize, wrongValueMatches } from "../src/checks.ts";
import { PROJECT } from "./helpers.ts";

test("sameValue ignores whitespace, commas, quote kind and outer quotes", () => {
  assert.equal(sameValue("true", '"true"'), true);
  assert.equal(sameValue("test1", "`test1`"), true);
  assert.equal(sameValue("a\n  b", "a b"), true);
  assert.equal(sameValue("1,2", "1 2"), true);
  assert.equal(sameValue('{\n  "x": [\n    3,\n    1\n  ]\n}', "{ x: [3 1] }"), true);
  assert.equal(sameValue('{\n  "x-y": [\n    3\n    1\n  ]\n}', "{ 'x-y': [3, 1] }"), true);
  assert.equal(sameValue("'a'", '"a"'), true);
});

test("sameValue never joins neighbouring values", () => {
  assert.equal(sameValue("['ab', 'c']", "['a', 'bc']"), false);
  assert.equal(sameValue("12", "1 2"), false);
  assert.equal(sameValue("undefined", "undefined value"), false);
  assert.equal(sameValue("true", "false"), false);
});

test("quoted text is never split to match other tokens", () => {
  assert.equal(sameValue("['a b']", "['a','b']"), false);
  assert.equal(sameValue("['a','b']", "['a b']"), false);
  assert.equal(sameValue("", '""'), true);
  assert.equal(sameValue('""', "''"), true);
});

test("valueAppearsIn never merges tokens from inside and outside a quoted token", () => {
  assert.equal(valueAppearsIn("x: ['a b']", "['a','b']"), false);
  assert.equal(valueAppearsIn("gives `{ x: 4 }`", "4"), true);
  assert.equal(valueAppearsIn("gives `{ x: 4 }`", "x: 4"), true);
  assert.equal(valueAppearsIn("gives `{ x: 4 }` and 4", "4"), true);
});

test("tokenize separates punctuation and strings", () => {
  assert.deepEqual(
    tokenize('x: [3, 1] "a b"').map((t) => t.text),
    ["x", ":", "[", "3", "1", "]", "a b"],
  );
});

test("valueAppearsIn matches whole tokens only", () => {
  assert.equal(valueAppearsIn("{ x: 4 }", "4"), true);
  assert.equal(valueAppearsIn("14", "4"), false);
  assert.equal(valueAppearsIn("4.5", "4"), false);
  assert.equal(valueAppearsIn("v4a", "4"), false);
  assert.equal(valueAppearsIn("untrue", "true"), false);
  assert.equal(valueAppearsIn("x: [3,1] }", "[ 3, 1 ]"), true);
  assert.equal(valueAppearsIn('"false"', "false"), true);
  assert.equal(valueAppearsIn("", "4"), false);
});

test("an unclosed quote or one inside a word is a separator", () => {
  assert.deepEqual(tokenize("shouldn't").map((t) => t.text), ["shouldnt"]);
  assert.equal(valueAppearsIn("```\nfalse\n```", "false"), true);
  assert.equal(valueAppearsIn("run ```js\nvalue\n```\nmore", "value"), true);
});

test("real reports are searched without a quote swallowing the rest", () => {
  const reports = path.join(PROJECT, "bench/reports");
  const validator = readFileSync(path.join(reports, "validator-2383.md"), "utf8");
  const yargs367 = readFileSync(path.join(reports, "yargs-367.md"), "utf8");
  const yargs506 = readFileSync(path.join(reports, "yargs-506.md"), "utf8");
  assert.equal(valueAppearsIn(validator, "false"), true);
  assert.equal(valueAppearsIn(yargs367, "''"), true);
  assert.equal(valueAppearsIn(yargs367, '""'), true);
  assert.equal(valueAppearsIn(yargs367, "{ _: [], o: '', opt: ''"), true);
  assert.equal(valueAppearsIn(yargs506, "[3,1]"), true);
});

test("sentence punctuation and equals signs separate values", () => {
  assert.equal(valueAppearsIn("Actual: false.", "false"), true);
  assert.equal(sameValue("false.", "false"), true);
  assert.equal(sameValue("4.", "4"), true);
  assert.equal(sameValue("4.5", "4"), false);
  assert.equal(valueAppearsIn("x=4", "4"), true);
  assert.equal(valueAppearsIn("x=4", "x"), true);
  assert.equal(valueAppearsIn("x=4", "x4"), false);
});

test("quoted strings with spaces still match unquoted text", () => {
  assert.equal(sameValue("hello world", "'hello world'"), true);
  assert.equal(valueAppearsIn("got 'hello world' here", "hello world"), true);
  assert.equal(sameValue("ab c", "a bc"), false);
  assert.equal(sameValue("[object Object]", "`[object Object]`"), true);
});

test("a tap runner prints undefined as null", () => {
  assert.equal(wrongValueMatches("tap", "null", "undefined"), true);
  assert.equal(wrongValueMatches("mocha", "null", "undefined"), false);
  assert.equal(wrongValueMatches("tap", "null", "nulled"), false);
  assert.equal(wrongValueMatches("tap", "undefined", "undefined"), true);
});

test("normalizeMessage removes absolute paths, durations and hex addresses", () => {
  const message = "failed at /work/lib/a.js:3:4 after 15ms at 0xdeadbeef and /tmp/x/y.js";
  assert.equal(normalizeMessage(message), "failed at <path>:3:4 after <time> at <hex> and <path>");
});

test("signature includes title, error, values and the normalized message", () => {
  const a = { title: "t", errorName: "AssertionError", message: "at /a/b.js 12ms", actual: "1", expected: "2", stack: "" };
  const b = { ...a, message: "at /c/d.js 90ms" };
  const c = { ...a, actual: "2" };
  assert.equal(signature(a), signature(b));
  assert.notEqual(signature(a), signature(c));
});
