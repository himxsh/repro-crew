import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runBug } from "../src/engine.ts";
import { ModelUnavailable, createModel } from "../src/model.ts";
import { readResult, loadState, runDir } from "../src/store.ts";
import { createTracer } from "../src/trace.ts";
import { GOOD_QUOTE, GOOD_TEST, makeWorkDir, writeTinyTarget } from "./helpers.ts";
import { startModelServer, type Scripted } from "./server.ts";

const work = makeWorkDir("engine");
const targetFile = writeTinyTarget(work);

function triageReply(isBug = true): Scripted {
  return {
    calls: [
      {
        name: "submit_triage",
        args: { isBug, input: "hasTag(['a','b'],'a')", expected: "true", actual: "false", likelyFiles: ["lib/index.js"], reason: "indexOf is 0" },
      },
    ],
  };
}

const writeTest = (content = GOOD_TEST): Scripted => ({ calls: [{ name: "write_test", args: { content } }] });

const submitRepro = (wrongValue = "false"): Scripted => ({
  calls: [{ name: "submit_reproduction", args: { quote: GOOD_QUOTE, wrongValue, wrongKind: "value" } }],
});

const goodFix: Scripted[] = [
  { calls: [{ name: "edit_file", args: { path: "lib/index.js", old: "indexOf(tag) > 0", new: "indexOf(tag) >= 0" } }] },
  { calls: [{ name: "submit_fix", args: { summary: "the first tag counts" } }] },
];

function harness(name: string, script: Scripted[]) {
  const dir = makeWorkDir(name);
  return startModelServer(script).then((server) => {
    const runsDir = path.join(dir, "runs");
    const traceFile = path.join(runsDir, "tiny", "events.jsonl");
    const tracer = createTracer(traceFile);
    const model = createModel({ REPRO_API_KEY: "sk-test", REPRO_MODEL: "scripted" }, tracer, {
      baseUrl: server.url,
      sleep: async () => {},
    });
    return {
      dir,
      server,
      runsDir,
      run: (more: { fresh?: boolean } = {}) =>
        runBug({
          targetFile,
          runsDir,
          workDir: dir,
          model,
          tracer,
          traceFile,
          modelName: "scripted",
          log: () => {},
          ...more,
        }),
      result: () => readResult(runDir(runsDir, "tiny")),
    };
  });
}

test("engine: a whole scripted run ends fixed and waits for approval", async () => {
  const h = await harness("engine-fixed", [triageReply(), writeTest(), submitRepro(), ...goodFix]);
  try {
    const outcome = await h.run();
    assert.equal(outcome.code, 0, outcome.result.reason);
    assert.equal(outcome.result.outcome, "fixed");
    assert.equal(outcome.result.approval, "pending");
    assert.equal(outcome.result.merged, false);
    assert.ok(outcome.result.patch?.includes("indexOf(tag) >= 0"));
    assert.equal(outcome.result.test?.content, GOOD_TEST);
    assert.match(outcome.result.test?.sha256 ?? "", /^[0-9a-f]{64}$/);
    assert.equal(outcome.result.failure?.actual, "false");
    assert.deepEqual(outcome.result.changedFiles, ["lib/index.js"]);
    assert.match(outcome.result.patchSha256 ?? "", /^[0-9a-f]{64}$/);
    assert.equal(outcome.result.tokens.total, 5 * 15);
    assert.equal(outcome.result.resumed, 0);
    assert.equal(h.server.requests.length, 5);
    // The saved result is the same object a later `show` reads.
    assert.equal(h.result()?.outcome, "fixed");
    // saved files never publish the home or work path; the target is relative to the project
    const saved = readFileSync(path.join(h.runsDir, "tiny", "result.json"), "utf8");
    assert.equal(saved.includes(h.dir), false);
    assert.equal(saved.includes(os.homedir()), false);
    assert.match(saved, /"targetFile": "work\//);
  } finally {
    await h.server.close();
  }
});

test("engine: three bad tests make it refused, each reason reaches the next attempt", async () => {
  const passing = writeTest(GOOD_TEST.replace('"a"), true', '"b"), true'));
  const h = await harness("engine-refused", [triageReply(), passing, submitRepro(), passing, submitRepro(), passing, submitRepro()]);
  try {
    const outcome = await h.run();
    assert.equal(outcome.code, 10);
    assert.equal(outcome.result.outcome, "refused");
    assert.equal(outcome.result.attempts.reproduce.length, 3);
    for (const attempt of outcome.result.attempts.reproduce) {
      assert.match(attempt.verdict?.reason ?? "", /does not show the bug/);
    }
    // Each attempt has two model calls (write the test, submit it); attempt 1 has no rejections.
    const users = h.server.requests.map((request) => String(request.messages[1]?.content ?? ""));
    assert.doesNotMatch(users[1] ?? "", /Rejected so far/);
    assert.match(users[3] ?? "", /rejection 1/);
    assert.match(users[3] ?? "", /does not show the bug/);
    assert.match(users[5] ?? "", /rejection 1/);
    assert.match(users[5] ?? "", /rejection 2/);
    assert.equal(h.result()?.attempts.fix.length, 0);
  } finally {
    await h.server.close();
  }
});

test("engine: three bad fixes make it needs_human", async () => {
  const otherFile: Scripted[] = [
    { calls: [{ name: "write_file", args: { path: "lib/other.js", content: "export const two = 2;\n" } }] },
    { calls: [{ name: "submit_fix", args: { summary: "unrelated" } }] },
  ];
  const h = await harness("engine-human", [triageReply(), writeTest(), submitRepro(), ...otherFile, ...otherFile, ...otherFile]);
  try {
    const outcome = await h.run();
    assert.equal(outcome.code, 11);
    assert.equal(outcome.result.outcome, "needs_human");
    assert.equal(outcome.result.attempts.fix.length, 3);
    assert.match(outcome.result.attempts.fix[0]?.verdict?.reason ?? "", /still fails/);
    assert.equal(outcome.result.patch, undefined);
    assert.equal(outcome.result.test?.content, GOOD_TEST);
  } finally {
    await h.server.close();
  }
});

test("engine: a triage that says it is not a bug refuses the run", async () => {
  const h = await harness("engine-notabug", [triageReply(false)]);
  try {
    const outcome = await h.run();
    assert.equal(outcome.code, 10);
    assert.equal(outcome.result.outcome, "refused");
    assert.match(outcome.result.reason, /cannot be tested/);
    assert.equal(outcome.result.test, undefined);
  } finally {
    await h.server.close();
  }
});

test("engine: a failed triage is recorded and the run still reproduces", async () => {
  const texts: Scripted[] = [{ content: "a" }, { content: "b" }, { content: "c" }];
  const h = await harness("engine-triage-failed", [...texts, writeTest(), submitRepro(), ...goodFix]);
  try {
    const outcome = await h.run();
    assert.equal(outcome.code, 0, outcome.result.reason);
    const state = loadState(runDir(h.runsDir, "tiny"));
    assert.equal(state?.triage?.ok, false);
    assert.match(state?.triage?.reason ?? "", /without calling a tool/);
    assert.equal(state?.triage?.done, undefined);
    assert.equal(outcome.result.test?.content, GOOD_TEST);
  } finally {
    await h.server.close();
  }
});

test("engine: ModelUnavailable pauses without using an attempt, and a resume finishes", async () => {
  const h = await harness("engine-unavailable", [triageReply(), { status: 401 }]);
  try {
    await assert.rejects(h.run(), ModelUnavailable);
    assert.equal(h.result(), undefined);
    h.server.push(writeTest(), submitRepro(), ...goodFix);
    const outcome = await h.run();
    assert.equal(outcome.code, 0, outcome.result.reason);
    assert.equal(outcome.result.attempts.reproduce.length, 1);
    assert.equal(outcome.result.attempts.fix.length, 1);
    assert.equal(outcome.result.resumed, 1);
  } finally {
    await h.server.close();
  }
});

test("engine: a finished run is not run again", async () => {
  const h = await harness("engine-twice", [triageReply(), writeTest(), submitRepro(), ...goodFix]);
  try {
    await h.run();
    const requests = h.server.requests.length;
    const again = await h.run();
    assert.equal(again.code, 0);
    assert.equal(h.server.requests.length, requests);
  } finally {
    await h.server.close();
  }
});

test("engine: --fresh on a new id does not rename the empty folder the tracer made", async () => {
  const h = await harness("engine-fresh-new", [triageReply(), writeTest(), submitRepro(), ...goodFix]);
  try {
    const outcome = await h.run({ fresh: true });
    assert.equal(outcome.code, 0, outcome.result.reason);
    assert.equal(existsSync(`${path.join(h.runsDir, "tiny")}.1`), false);
    assert.equal(existsSync(path.join(h.runsDir, "tiny", "state.json")), true);
  } finally {
    await h.server.close();
  }
});

test("engine: a changed target is refused unless --fresh is given", async () => {
  const h = await harness("engine-fresh", [triageReply(), writeTest(), submitRepro(), ...goodFix]);
  try {
    await h.run();
    const { writeFileSync, readFileSync, existsSync } = await import("node:fs");
    const text = readFileSync(targetFile, "utf8");
    writeFileSync(targetFile, text.replace("repro-crew/tiny-lib", "repro-crew/tiny-lib2"));
    try {
      await assert.rejects(h.run(), /--fresh/);
      assert.equal(existsSync(path.join(h.runsDir, "tiny", "result.json")), true);
      h.server.push(triageReply(), writeTest(), submitRepro(), ...goodFix);
      const fresh = await h.run({ fresh: true });
      assert.equal(fresh.code, 0);
      assert.equal(existsSync(`${path.join(h.runsDir, "tiny")}.1/result.json`), true);
      assert.equal(h.result()?.resumed, 0);
    } finally {
      writeFileSync(targetFile, text);
    }
  } finally {
    await h.server.close();
  }
});
