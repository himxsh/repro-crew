import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { runBug } from "../src/engine.ts";
import { createModel } from "../src/model.ts";
import { checkBench, scoreRun, truthOf } from "../src/score.ts";
import { runDir } from "../src/store.ts";
import { createTracer } from "../src/trace.ts";
import {
  FIXTURE,
  GOOD_QUOTE,
  GOOD_TEST,
  makeWorkDir,
  SOURCE_FILE,
  SOURCE_FIXED,
  writeTinyTarget,
} from "./helpers.ts";
import { startModelServer, type Scripted } from "./server.ts";

const MAINTAINERS_TEST = `import assert from "node:assert";
import { hasTag } from "../lib/index.js";

describe("maintainers", () => {
  it("finds the first tag", () => {
    assert.strictEqual(hasTag(["a", "b"], "a"), true);
  });
});
`;

/** A local stand-in for the maintainers' release: the fixed source with its own tests. */
function maintainers(dir: string): string {
  const truth = path.join(dir, "maintainers");
  cpSync(FIXTURE, truth, { recursive: true, filter: (src) => !src.split(path.sep).includes(".git") });
  writeFileSync(path.join(truth, SOURCE_FILE), SOURCE_FIXED);
  writeFileSync(path.join(truth, "test", "maintainers.test.js"), MAINTAINERS_TEST);
  return truth;
}

function writeTruth(dir: string, sourcePath: string): string {
  const truthDir = path.join(dir, "truth");
  mkdirSync(truthDir, { recursive: true });
  writeFileSync(
    path.join(truthDir, "tiny.json"),
    JSON.stringify({ fixCommit: "local", fixMerged: "2026-01-01", testPaths: ["test"], sourcePath }),
  );
  return truthDir;
}

const triageReply: Scripted = {
  calls: [
    {
      name: "submit_triage",
      args: { isBug: true, input: "hasTag(['a'],'a')", expected: "true", actual: "false", likelyFiles: [SOURCE_FILE], reason: "indexOf is 0" },
    },
  ],
};
const writeTest: Scripted = { calls: [{ name: "write_test", args: { content: GOOD_TEST } }] };
const submitRepro: Scripted = {
  calls: [{ name: "submit_reproduction", args: { quote: GOOD_QUOTE, wrongValue: "false", wrongKind: "value" } }],
};
const goodFix: Scripted[] = [
  { calls: [{ name: "edit_file", args: { path: SOURCE_FILE, old: "indexOf(tag) > 0", new: "indexOf(tag) >= 0" } }] },
  { calls: [{ name: "submit_fix", args: { summary: "the first tag counts" } }] },
];

test("score: the truth names a commit and the test paths", () => {
  const dir = makeWorkDir("score-truth");
  const truthDir = writeTruth(dir, maintainers(dir));
  const truth = truthOf("tiny", { workDir: dir, truthDir });
  assert.equal(truth.fixCommit, "local");
  assert.deepEqual(truth.testPaths, ["test"]);
  assert.throws(() => truthOf("missing", { workDir: dir, truthDir }), /Cannot read the truth/);
});

test("score: check-bench passes all four cases for a usable target", async () => {
  const dir = makeWorkDir("score-bench");
  const targetFile = writeTinyTarget(dir);
  const source = maintainers(dir);
  const truthDir = writeTruth(dir, source);
  const outcome = await checkBench(targetFile, { workDir: dir, truthDir });
  assert.equal(outcome.pass, true, JSON.stringify(outcome.results));
  assert.equal(outcome.results.length, 4);
  for (const result of outcome.results) assert.equal(result.pass, true, `${result.name}: ${result.detail}`);
});

test("score: check-bench fails when the maintainers' code contradicts an old test", async () => {
  const dir = makeWorkDir("score-bench-bad");
  const targetFile = writeTinyTarget(dir);
  const source = maintainers(dir);
  // The maintainers' version reversed a rule that the frozen tests still assert.
  writeFileSync(path.join(source, SOURCE_FILE), SOURCE_FIXED.replace("return a + b;", "return a - b;"));
  const truthDir = writeTruth(dir, source);
  const outcome = await checkBench(targetFile, { workDir: dir, truthDir });
  assert.equal(outcome.pass, false);
  const ownTests = outcome.results.find((result) => result.name.includes("frozen code's own tests"));
  assert.ok(ownTests?.pass === false);
});

test("score: score <id> runs the maintainers' tests on frozen code plus our patch", async () => {
  const dir = makeWorkDir("score-run");
  const targetFile = writeTinyTarget(dir);
  const runsDir = path.join(dir, "runs");
  const traceFile = path.join(runDir(runsDir, "tiny"), "events.jsonl");
  const server = await startModelServer([triageReply, writeTest, submitRepro, ...goodFix]);
  const model = createModel({ REPRO_API_KEY: "sk-test" }, createTracer(traceFile), {
    baseUrl: server.url,
    sleep: async () => {},
  });
  try {
    const outcome = await runBug({
      targetFile,
      runsDir,
      workDir: dir,
      model,
      tracer: createTracer(traceFile),
      traceFile,
      modelName: "scripted",
      log: () => {},
    });
    assert.equal(outcome.code, 0, outcome.result.reason);
    const truthDir = writeTruth(dir, maintainers(dir));
    const score = await scoreRun(runsDir, "tiny", targetFile, { workDir: dir, truthDir });
    assert.equal(typeof score, "object");
    if (typeof score === "string") throw new Error(score);
    assert.equal(score.maintainersTestsPass, true);
    assert.deepEqual(score.failures, []);
    const saved = path.join(runDir(runsDir, "tiny"), "score.json");
    assert.equal(existsSync(saved), true);
    assert.equal(JSON.parse((await import("node:fs")).readFileSync(saved, "utf8")).passes, score.passes);

    // A run that was refused has nothing to score.
    const refused = await scoreRun(runsDir, "nope", targetFile, { workDir: dir, truthDir });
    assert.match(String(refused), /nothing to score/);
  } finally {
    await server.close();
  }
});
