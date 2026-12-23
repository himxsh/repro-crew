import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { readResult, runDir } from "../src/store.ts";
import { DEFAULT_MODEL } from "../src/model.ts";
import { GOOD_QUOTE, GOOD_TEST, makeWorkDir, PROJECT, writeTinyTarget } from "./helpers.ts";
import { startModelServer, type Scripted } from "./server.ts";

const CLI = path.join(PROJECT, "src/cli.ts");

const triageReply: Scripted = {
  calls: [
    {
      name: "submit_triage",
      args: { isBug: true, input: "hasTag(['a','b'],'a')", expected: "true", actual: "false", likelyFiles: ["lib/index.js"], reason: "indexOf is 0" },
    },
  ],
};
const writeTest: Scripted = { calls: [{ name: "write_test", args: { content: GOOD_TEST } }] };
const submitRepro: Scripted = {
  calls: [{ name: "submit_reproduction", args: { quote: GOOD_QUOTE, wrongValue: "false", wrongKind: "value" } }],
};
const goodFix: Scripted[] = [
  { calls: [{ name: "edit_file", args: { path: "lib/index.js", old: "indexOf(tag) > 0", new: "indexOf(tag) >= 0" } }] },
  { calls: [{ name: "submit_fix", args: { summary: "the first tag counts" } }] },
];

interface Child {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
}

function cli(args: string[], url: string, runsDir: string, workDir: string): Promise<Child> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args, "--runs-dir", runsDir, "--work-dir", workDir], {
      cwd: PROJECT,
      env: {
        ...process.env,
        REPRO_ALLOW_UNSANDBOXED: "1",
        REPRO_API_KEY: "sk-test",
        REPRO_BASE_URL: url,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout: stdout + stderr }));
  });
}

/** Starts the CLI and resolves once `ready` says it has reached the interesting point. */
async function killWhen(args: string[], url: string, runsDir: string, workDir: string, ready: () => Promise<void> | boolean): Promise<void> {
  const child = spawn(process.execPath, [CLI, ...args, "--runs-dir", runsDir, "--work-dir", workDir], {
    cwd: PROJECT,
    env: { ...process.env, REPRO_ALLOW_UNSANDBOXED: "1", REPRO_API_KEY: "sk-test", REPRO_BASE_URL: url },
    stdio: "ignore",
  });
  const closed = new Promise<void>((resolve) => child.on("close", () => resolve()));
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the ready point was not reached")), 120000));
  await Promise.race([Promise.resolve(ready()), timeout]);
  child.kill("SIGKILL");
  await closed;
}

async function waitFile(file: string, test: (text: string) => boolean): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 120000) {
    if (existsSync(file)) {
      try {
        if (test(readFileSync(file, "utf8"))) return;
      } catch {
        // being written right now
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${file}`);
}

test("kill: killed during the fix agent's model call, then resumed", async () => {
  const dir = makeWorkDir("kill-agent");
  const runsDir = path.join(dir, "runs");
  const targetFile = writeTinyTarget(dir);
  const server = await startModelServer([triageReply, writeTest, submitRepro, goodFix[0] as Scripted, { hang: true }]);
  try {
    const events = path.join(runDir(runsDir, "tiny"), "events.jsonl");
    await killWhen(["run", targetFile], server.url, runsDir, dir, () => server.waitForHang(1));
    assert.equal(readResult(runDir(runsDir, "tiny")), undefined);
    // The proposal of the hanging fix was never saved: the step restarts from a fresh workspace.
    server.push({ calls: [{ name: "edit_file", args: { path: "lib/index.js", old: "indexOf(tag) > 0", new: "indexOf(tag) >= 0" } }] }, goodFix[1] as Scripted);

    const before = server.requests.length;
    const resumed = await cli(["run", targetFile], server.url, runsDir, dir);
    assert.equal(resumed.code, 0, resumed.stdout);
    const result = readResult(runDir(runsDir, "tiny"));
    assert.equal(result?.outcome, "fixed");
    // triage, the test and its verdict are not asked again; only the fix agent runs.
    assert.equal(server.requests.length - before, 2);
    assert.equal(result?.resumed, 1);
    assert.ok(existsSync(events));
  } finally {
    await server.close();
  }
});

test("kill: killed after a proposal is saved but before its verdict, plus a half-written save", async () => {
  const dir = makeWorkDir("kill-proposal");
  const runsDir = path.join(dir, "runs");
  const targetFile = writeTinyTarget(dir);
  const server = await startModelServer([triageReply, writeTest, submitRepro, ...goodFix]);
  try {
    const stateFile = path.join(runDir(runsDir, "tiny"), "state.json");
    // The fix proposal is saved once the second fix model call is answered.
    await killWhen(["run", targetFile], server.url, runsDir, dir, async () => {
      await server.waitForRequests(5);
      await waitFile(stateFile, (text) => text.includes("\"kind\": \"fix\""));
    });
    // A temp file left half-written by the kill must be ignored.
    writeFileSync(path.join(runDir(runsDir, "tiny"), ".state.json.999.tmp"), '{"version":1,"id":"ti');
    const before = server.requests.length;
    const resumed = await cli(["run", targetFile], server.url, runsDir, dir);
    assert.equal(resumed.code, 0, resumed.stdout);
    assert.equal(server.requests.length, before, "a saved proposal is checked without the model");
    const result = readResult(runDir(runsDir, "tiny"));
    assert.equal(result?.outcome, "fixed");
    assert.equal(result?.attempts.fix.length, 1);
  } finally {
    await server.close();
  }
});

test("cli: a model failure exits 3 and the run stays resumable", async () => {
  const dir = makeWorkDir("cli-unavailable");
  const runsDir = path.join(dir, "runs");
  const targetFile = writeTinyTarget(dir);
  const server = await startModelServer([{ status: 401 }]);
  try {
    const first = await cli(["run", targetFile], server.url, runsDir, dir);
    assert.equal(first.code, 3, first.stdout);
    assert.equal(readResult(runDir(runsDir, "tiny")), undefined);
    server.push(triageReply, writeTest, submitRepro, ...goodFix);
    const second = await cli(["run", targetFile], server.url, runsDir, dir);
    assert.equal(second.code, 0, second.stdout);
    const status = await cli(["status"], server.url, runsDir, dir);
    assert.match(status.stdout, /fixed/);
    const show = await cli(["show", "tiny"], server.url, runsDir, dir);
    assert.match(show.stdout, /outcome: fixed/);
    assert.match(show.stdout, /quote: /);
    assert.match(show.stdout, /failure before the fix/);
    assert.match(show.stdout, /patch/);
  } finally {
    await server.close();
  }
});

test("cli: approve works once and notices a tampered patch", async () => {
  const dir = makeWorkDir("cli-approve");
  const runsDir = path.join(dir, "runs");
  const targetFile = writeTinyTarget(dir);
  const server = await startModelServer([triageReply, writeTest, submitRepro, ...goodFix]);
  try {
    const run = await cli(["run", targetFile], server.url, runsDir, dir);
    assert.equal(run.code, 0, run.stdout);
    const first = await cli(["approve", "tiny"], server.url, runsDir, dir);
    assert.equal(first.code, 0, first.stdout);
    assert.match(first.stdout, /git apply .*change\.patch/);
    assert.equal(readResult(runDir(runsDir, "tiny"))?.approval, "approved");
    assert.equal(readResult(runDir(runsDir, "tiny"))?.merged, false);
    const twice = await cli(["approve", "tiny"], server.url, runsDir, dir);
    assert.equal(twice.code, 2);
    assert.match(twice.stdout, /already approved/);

    writeFileSync(path.join(runDir(runsDir, "tiny"), "change.patch"), "tampered\n");
    // A fresh run is needed to get back to pending; tamper with that one instead.
    server.push(triageReply, writeTest, submitRepro, ...goodFix);
    await cli(["run", targetFile, "--fresh"], server.url, runsDir, dir);
    writeFileSync(path.join(runDir(runsDir, "tiny"), "change.patch"), "tampered\n");
    const tampered = await cli(["approve", "tiny"], server.url, runsDir, dir);
    assert.equal(tampered.code, 2);
    assert.match(tampered.stdout, /changed after the run/);
  } finally {
    await server.close();
  }
});

test("cli: approve prints the flags and an absolute patch path that works from the library folder", async () => {
  const dir = makeWorkDir("cli-approve-path");
  const runsDir = path.join(dir, "runs");
  const targetFile = writeTinyTarget(dir);
  const server = await startModelServer([triageReply, writeTest, submitRepro, ...goodFix]);
  try {
    const run = await cli(["run", targetFile], server.url, runsDir, dir);
    assert.equal(run.code, 0, run.stdout);
    // A run may carry warnings; they must be shown before the person decides.
    const resultFile = path.join(runDir(runsDir, "tiny"), "result.json");
    const result = JSON.parse(readFileSync(resultFile, "utf8")) as { flags: string[] };
    result.flags = ["The report does not state the expected value \"true\"; check it yourself."];
    writeFileSync(resultFile, JSON.stringify(result, null, 2));
    const approved = await cli(["approve", "tiny"], server.url, runsDir, dir);
    assert.equal(approved.code, 0, approved.stdout);
    assert.match(approved.stdout, /flags:\n  The report does not state/);
    const apply = /git apply (\S+)/.exec(approved.stdout);
    assert.equal(apply?.[1], path.join(runDir(runsDir, "tiny"), "change.patch"));
    assert.equal(path.isAbsolute(apply?.[1] ?? ""), true);
  } finally {
    await server.close();
  }
});

test("cli: show prints the accepted test and score.json when there is one", async () => {
  const dir = makeWorkDir("cli-show");
  const runsDir = path.join(dir, "runs");
  const targetFile = writeTinyTarget(dir);
  const server = await startModelServer([triageReply, writeTest, submitRepro, ...goodFix]);
  try {
    const run = await cli(["run", targetFile], server.url, runsDir, dir);
    assert.equal(run.code, 0, run.stdout);
    writeFileSync(path.join(runDir(runsDir, "tiny"), "score.json"), '{"maintainersTestsPass":true,"passes":9,"failures":[]}');
    const show = await cli(["show", "tiny"], server.url, runsDir, dir);
    assert.match(show.stdout, /accepted test \(test\/repro\.test\.js/);
    assert.match(show.stdout, /score\.json:\n\{"maintainersTestsPass":true/);
  } finally {
    await server.close();
  }
});

test("cli: an empty REPRO_MODEL is unset, so the result names the default model", async () => {
  const dir = makeWorkDir("cli-model-empty");
  const runsDir = path.join(dir, "runs");
  const targetFile = writeTinyTarget(dir);
  const server = await startModelServer([triageReply, writeTest, submitRepro, ...goodFix]);
  try {
    const child = await new Promise<Child>((resolve, reject) => {
      const proc = spawn(process.execPath, [CLI, "run", targetFile, "--runs-dir", runsDir, "--work-dir", dir], {
        cwd: PROJECT,
        env: { ...process.env, REPRO_ALLOW_UNSANDBOXED: "1", REPRO_API_KEY: "sk-test", REPRO_BASE_URL: server.url, REPRO_MODEL: "" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      proc.stdout.on("data", (chunk) => (stdout += chunk));
      proc.stderr.on("data", (chunk) => (stdout += chunk));
      proc.on("error", reject);
      proc.on("close", (code, signal) => resolve({ code, signal, stdout }));
    });
    assert.equal(child.code, 0, child.stdout);
    assert.equal(readResult(runDir(runsDir, "tiny"))?.model, DEFAULT_MODEL);
  } finally {
    await server.close();
  }
});

test("cli: a rejected run is recorded with its reason", async () => {
  const dir = makeWorkDir("cli-reject");
  const runsDir = path.join(dir, "runs");
  const targetFile = writeTinyTarget(dir);
  const server = await startModelServer([triageReply, writeTest, submitRepro, ...goodFix]);
  try {
    await cli(["run", targetFile], server.url, runsDir, dir);
    const rejected = await cli(["reject", "tiny", "--reason", "wrong approach"], server.url, runsDir, dir);
    assert.equal(rejected.code, 0, rejected.stdout);
    const result = readResult(runDir(runsDir, "tiny"));
    assert.equal(result?.approval, "rejected");
    assert.equal(result?.approvalReason, "wrong approach");
    assert.equal(result?.merged, false);
  } finally {
    await server.close();
  }
});

test("cli: a missing target file exits 2", async () => {
  const dir = makeWorkDir("cli-error");
  const result = await cli(["run", path.join(dir, "missing.json")], "http://127.0.0.1:1/v1", path.join(dir, "runs"), dir);
  assert.equal(result.code, 2);
});

test("cli: --fresh keeps the old folder instead of deleting it", async () => {
  const dir = makeWorkDir("cli-fresh");
  const runsDir = path.join(dir, "runs");
  const targetFile = writeTinyTarget(dir);
  const server = await startModelServer([triageReply, writeTest, submitRepro, ...goodFix]);
  try {
    await cli(["run", targetFile], server.url, runsDir, dir);
    rmSync(path.join(dir, "work"), { recursive: true, force: true });
    server.push(triageReply, writeTest, submitRepro, ...goodFix);
    const fresh = await cli(["run", targetFile, "--fresh"], server.url, runsDir, dir);
    assert.equal(fresh.code, 0, fresh.stdout);
    assert.equal(existsSync(path.join(runsDir, "tiny.1", "state.json")), true);
    assert.equal(readResult(path.join(runsDir, "tiny"))?.outcome, "fixed");
  } finally {
    await server.close();
  }
});
