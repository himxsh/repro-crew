import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import path from "node:path";
import test, { before } from "node:test";
import { checkReproduction, toRelative } from "../src/checks.ts";
import { loadTarget } from "../src/target.ts";
import { prepareBase } from "../src/workspace.ts";
import type { Base, Target } from "../src/types.ts";
import { GOOD_QUOTE, GOOD_TEST, makeWorkDir, goodProposal, writeTinyTarget } from "./helpers.ts";

const baseWork = makeWorkDir("repro-base");
let target: Target;
let report: string;
let base: Base;

before(async () => {
  const loaded = loadTarget(writeTinyTarget(baseWork));
  target = loaded.target;
  report = loaded.report;
  base = await prepareBase(target, baseWork);
});

async function repro(proposal: ReturnType<typeof goodProposal>, changedFiles: string[] = [target.testFile]) {
  return checkReproduction({
    target,
    report,
    base,
    proposal,
    changedFiles,
    workDir: makeWorkDir("repro-case"),
  });
}

test("base suite passes and its pass count is recorded", () => {
  assert.equal(base.suitePasses, 3);
});

test("reproduction: a good test is accepted", async () => {
  const verdict = await repro(goodProposal());
  assert.equal(verdict.ok, true, verdict.reason);
  const evidence = verdict.evidence as { failure: { title: string; actual?: string }; flags: string[]; testSha256: string };
  assert.equal(evidence.failure.actual, "false");
  assert.equal(evidence.failure.title, "finds a tag that is first");
  assert.match(evidence.testSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(evidence.flags, []);
});

test("reproduction: a syntax error is rejected", async () => {
  const content = GOOD_TEST.replace("assert.strictEqual(", "assert.strictEqual(((");
  const verdict = await repro(goodProposal({ content }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /no usable test report|SyntaxError/);
});

test("reproduction: an import error is rejected", async () => {
  const content = GOOD_TEST.replace("../lib/index.js", "../lib/nope.js");
  const verdict = await repro(goodProposal({ content }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /no usable test report/);
});

test("reproduction: a passing test is rejected", async () => {
  const content = GOOD_TEST.replace('"a"), true', '"b"), true');
  const verdict = await repro(goodProposal({ content }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /passed/);
});

test("reproduction: a quote missing from the report is rejected", async () => {
  const verdict = await repro(goodProposal({ quote: "this sentence is not in the report" }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /not part of the bug report/);
});

test("reproduction: a short quote is rejected", async () => {
  const verdict = await repro(goodProposal({ quote: "short" }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /at least 10 characters/);
});

test("reproduction: a wrongValue outside the quote is rejected", async () => {
  const verdict = await repro(goodProposal({ wrongValue: "857" }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /does not appear in the quote/);
});

test("reproduction: an empty wrongValue is rejected", async () => {
  const verdict = await repro(goodProposal({ wrongValue: "  " }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /must not be empty/);
});

test("reproduction: failing with a different value than reported is rejected", async () => {
  const quote = "hasTag(['a', 'b'], 'a'); // Expected: true, Actual: false";
  const verdict = await repro(goodProposal({ quote, wrongValue: "true" }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /actual "false"/);
  assert.match(verdict.reason, /wrong value is "true"/);
});

test("reproduction: a flaky failure is rejected", async () => {
  const content = GOOD_TEST.replace('"a"), true)', '"a"), true, "attempt " + Math.random())');
  const verdict = await repro(goodProposal({ content }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /not stable/);
});

test("reproduction: two failures are rejected", async () => {
  const content = `${GOOD_TEST}describe("more", () => {
  it("also fails", () => {
    assert.strictEqual(hasTag(["b"], "b"), true);
  });
});
`;
  const verdict = await repro(goodProposal({ content }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /exactly 1 failure/);
});

test("reproduction: a skipped test is rejected", async () => {
  const content = `${GOOD_TEST}describe("more", () => {
  it.skip("skipped", () => {});
});
`;
  const verdict = await repro(goodProposal({ content }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /0 pending/);
});

test("reproduction: a second changed file is rejected", async () => {
  const verdict = await repro(goodProposal(), [target.testFile, "lib/index.js"]);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /exactly/);
  assert.match(verdict.reason, /lib\/index\.js/);
});

test("reproduction: the wrong files for a good test are rejected", async () => {
  const verdict = await repro(goodProposal(), ["lib/index.js"]);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /test\/repro\.test\.js/);
});

test("reproduction: a TypeError in the test file claimed as throws is rejected", async () => {
  const content = `describe("repro", () => {
  it("throws", () => {
    throw new TypeError("hasTag returned false");
  });
});
`;
  const verdict = await repro(goodProposal({ content, wrongKind: "throws" }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /thrown by the test file/);
});

test("reproduction: an assertion error claimed as throws is rejected", async () => {
  const verdict = await repro(goodProposal({ wrongKind: "throws", wrongValue: "false" }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /assertion/);
});

test("reproduction: the quote is tokenized uncollapsed, so its line breaks matter", async () => {
  // Collapsed, `"open false close"` is one quoted string and "false" would be swallowed.
  const quote = 'The report said "open\nfalse\nclose" and more';
  const verdict = await checkReproduction({
    target,
    report: `${quote}\n`,
    base,
    proposal: goodProposal({ quote }),
    changedFiles: [target.testFile],
    workDir: makeWorkDir("repro-quote"),
  });
  assert.equal(verdict.ok, true, verdict.reason);
});

test("reproduction: the expected value is looked for in the uncollapsed report", async () => {
  // Collapsing would join `start and the expected "true" into one quoted string.
  const report = `${GOOD_QUOTE}\n\nExpected: \`start\ntrue end\`\n`;
  const verdict = await checkReproduction({
    target,
    report,
    base,
    proposal: goodProposal(),
    changedFiles: [target.testFile],
    workDir: makeWorkDir("repro-report"),
  });
  assert.equal(verdict.ok, true, verdict.reason);
  const evidence = verdict.evidence as { flags: string[] };
  assert.deepEqual(evidence.flags, []);
});

test("reproduction: a report that never states the expected value is flagged", async () => {
  const verdict = await checkReproduction({
    target,
    report: `${GOOD_QUOTE}\n\nnothing about the wanted value\n`,
    base,
    proposal: goodProposal(),
    changedFiles: [target.testFile],
    workDir: makeWorkDir("repro-no-expected"),
  });
  assert.equal(verdict.ok, true, verdict.reason);
  const evidence = verdict.evidence as { flags: string[] };
  assert.match(evidence.flags.join(" "), /does not state the expected value/);
});

test("reproduction: a throws proposal from the source is accepted", async () => {
  const content = `import { requireTag } from "../lib/index.js";

describe("repro", () => {
  it("throws", () => {
    requireTag(["a"], "a");
  });
});
`;
  const verdict = await repro(goodProposal({ content, wrongKind: "throws", wrongValue: "false" }));
  assert.equal(verdict.ok, true, verdict.reason);
  const evidence = verdict.evidence as { failure: { errorName: string }; flags: string[] };
  assert.equal(evidence.failure.errorName, "TypeError");
  assert.deepEqual(evidence.flags, []);
});

test("toRelative resolves relative frames against the workspace's real path", () => {
  const dir = makeWorkDir("frames");
  assert.equal(toRelative("test/integration/x.js", dir), "test/integration/x.js");
  assert.equal(toRelative(path.join(dir, "lib/index.js"), dir), "lib/index.js");
  assert.equal(toRelative("../outside.js", dir), undefined);
  assert.equal(toRelative("/elsewhere/file.js", dir), undefined);
});

test("toRelative handles a symlinked workspace path and an absolute real frame", () => {
  const parent = makeWorkDir("frames-link");
  const real = path.join(parent, "real");
  mkdirSync(real);
  const link = path.join(parent, "work");
  symlinkSync(real, link, "dir");
  const frame = path.join(realpathSync(real), "lib/index.js");
  assert.equal(toRelative(frame, link), "lib/index.js");
  assert.equal(toRelative("test/repro.test.js", link), "test/repro.test.js");
});

