import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadState, readResult, runDir, saveResult, type Result } from "../src/store.ts";
import { loadRunRecord, traceIdOf } from "../src/trajectdb.ts";
import { GOOD_QUOTE, GOOD_TEST, makeWorkDir, PROJECT, writeTinyTarget } from "./helpers.ts";
import { startModelServer, type Scripted } from "./server.ts";

const CLI = path.join(PROJECT, "src/cli.ts");
const NOTE = "the first tag is the bug, look at indexOf";

const triageReply: Scripted = {
  calls: [
    {
      name: "submit_triage",
      args: { isBug: true, input: "hasTag(['a','b'],'a')", expected: "true", actual: "false", likelyFiles: ["lib/index.js"], reason: "indexOf is 0" },
    },
  ],
};
const notABug: Scripted = {
  calls: [
    {
      name: "submit_triage",
      args: { isBug: false, input: "", expected: "", actual: "", likelyFiles: [], reason: "not about wrong behaviour" },
    },
  ],
};
const writeTest: Scripted = { calls: [{ name: "write_test", args: { content: GOOD_TEST } }] };
const failingTest: Scripted = { calls: [{ name: "write_test", args: { content: GOOD_TEST.replace('"a"), true', '"b"), true') } }] };
const submitRepro: Scripted = {
  calls: [{ name: "submit_reproduction", args: { quote: GOOD_QUOTE, wrongValue: "false", wrongKind: "value" } }],
};
const goodFix: Scripted[] = [
  { calls: [{ name: "edit_file", args: { path: "lib/index.js", old: "indexOf(tag) > 0", new: "indexOf(tag) >= 0" } }] },
  { calls: [{ name: "submit_fix", args: { summary: "the first tag counts" } }] },
];

interface FakeDb {
  url: string;
  requests: { path: string; body: string }[];
  diffRows: Record<string, unknown>[];
  close(): Promise<void>;
}

async function startFakeDb(): Promise<FakeDb> {
  const state: FakeDb = { url: "", requests: [], diffRows: [], close: async () => {} };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const url = req.url ?? "";
      state.requests.push({ path: url, body });
      res.writeHead(200, { "content-type": "application/json" });
      if (url.startsWith("/api/v1/query")) {
        res.end(JSON.stringify({ columns: ["op"], rows: state.diffRows }));
        return;
      }
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  state.url = `http://127.0.0.1:${address.port}`;
  state.close = () => new Promise((resolve) => server.close(() => resolve()));
  return state;
}

interface Child {
  code: number | null;
  stdout: string;
}

function cli(args: string[], env: NodeJS.ProcessEnv, runsDir: string, workDir: string): Promise<Child> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args, "--runs-dir", runsDir, "--work-dir", workDir], {
      cwd: PROJECT,
      env: { ...process.env, REPRO_ALLOW_UNSANDBOXED: "1", REPRO_API_KEY: "sk-test", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stdout += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout }));
  });
}

async function killWhen(args: string[], env: NodeJS.ProcessEnv, runsDir: string, workDir: string, ready: () => Promise<void> | boolean): Promise<void> {
  const child = spawn(process.execPath, [CLI, ...args, "--runs-dir", runsDir, "--work-dir", workDir], {
    cwd: PROJECT,
    env: { ...process.env, REPRO_ALLOW_UNSANDBOXED: "1", REPRO_API_KEY: "sk-test", ...env },
    stdio: "ignore",
  });
  const closed = new Promise<void>((resolve) => child.on("close", () => resolve()));
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the ready point was not reached")), 120000));
  await Promise.race([Promise.resolve(ready()), timeout]);
  child.kill("SIGKILL");
  await closed;
}

/** Every file under the run folder, so a branch that touches the parent is caught. */
function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name);
      files[path.relative(dir, file)] = readFileSync(file, "utf8");
    }
  }
  return files;
}

/** A finished run made by the scripted model, with the replies for this run pushed first. */
async function finishedRun(dir: string, script: Scripted[]): Promise<{ runsDir: string; targetFile: string; server: Awaited<ReturnType<typeof startModelServer>> }> {
  const runsDir = path.join(dir, "runs");
  const targetFile = writeTinyTarget(dir);
  const server = await startModelServer(script);
  const run = await cli(["run", targetFile], { REPRO_BASE_URL: server.url }, runsDir, dir);
  assert.equal(run.code, 0, run.stdout);
  return { runsDir, targetFile, server };
}

test("branch from fix redoes only the fix with another model and the person's note", async () => {
  const dir = makeWorkDir("branch-fix");
  const { runsDir, server } = await finishedRun(dir, [triageReply, writeTest, submitRepro, ...goodFix]);
  try {
    const parentDir = runDir(runsDir, "tiny");
    const before = snapshot(parentDir);
    const triageAsked = server.requests.length;
    server.push({ calls: [{ name: "edit_file", args: { path: "lib/index.js", old: "indexOf(tag) > 0", new: "indexOf(tag) >= 0" } }] }, goodFix[1] as Scripted);

    const branch = await cli(
      ["branch", "tiny", "--from", "fix", "--model", "other-model", "--note", NOTE],
      { REPRO_BASE_URL: server.url },
      runsDir,
      dir,
    );
    assert.equal(branch.code, 0, branch.stdout);
    const result = readResult(runDir(runsDir, "tiny.b1"));
    assert.equal(result?.id, "tiny.b1");
    assert.deepEqual(result?.branch, { parent: "tiny", from: "fix", model: "other-model", note: NOTE });
    assert.equal(result?.model, "other-model");
    assert.equal(result?.attempts.fix.length, 1);
    assert.match(result?.flags.join(" ") ?? "", /does not count as an independent success/);
    assert.equal(result?.resumed, 0);
    // The parent's triage and reproduction are reused; only the two fix calls are new.
    assert.equal(server.requests.length - triageAsked, 2);
    const fixUser = String(server.requests.at(-1)?.messages[1]?.content ?? "");
    assert.match(fixUser, /A person's note for this run:\n.*the first tag is the bug/);
    // The parent folder is not changed at all.
    assert.deepEqual(snapshot(parentDir), before);
    const state = loadState(runDir(runsDir, "tiny.b1"));
    assert.deepEqual(state?.triage?.done, loadState(parentDir)?.triage?.done);
  } finally {
    await server.close();
  }
});

test("branch without --model keeps the parent's model, not REPRO_MODEL or the default", async () => {
  const dir = makeWorkDir("branch-model");
  const { runsDir, server } = await finishedRun(dir, [triageReply, writeTest, submitRepro, ...goodFix]);
  try {
    const parentDir = runDir(runsDir, "tiny");
    const parentResult = readResult(parentDir) as Result;
    saveResult(parentDir, { ...parentResult, model: "parent-model" });
    const asked = server.requests.length;
    server.push(goodFix[0] as Scripted, goodFix[1] as Scripted);
    const branch = await cli(["branch", "tiny", "--from", "fix", "--note", NOTE], { REPRO_BASE_URL: server.url, REPRO_MODEL: "env-model" }, runsDir, dir);
    assert.equal(branch.code, 0, branch.stdout);
    const sent = server.requests.slice(asked).map((request) => request.model);
    assert.deepEqual(sent, ["parent-model", "parent-model"]);
    const result = readResult(runDir(runsDir, "tiny.b1"));
    assert.equal(result?.model, "parent-model");
    assert.equal(result?.branch?.model, undefined, "the state keeps no model when --model was not given");
    assert.equal(loadState(runDir(runsDir, "tiny.b1"))?.branch?.model, undefined);
  } finally {
    await server.close();
  }
});

test("branch from reproduce keeps the triage and writes a new test, and a branch of a branch is refused", async () => {
  const dir = makeWorkDir("branch-reproduce");
  const { runsDir, server } = await finishedRun(dir, [triageReply, writeTest, submitRepro, ...goodFix]);
  try {
    const triageAsked = server.requests.length;
    server.push(writeTest, submitRepro, ...goodFix);
    const branch = await cli(["branch", "tiny", "--from", "reproduce", "--note", NOTE], { REPRO_BASE_URL: server.url }, runsDir, dir);
    assert.equal(branch.code, 0, branch.stdout);
    const result = readResult(runDir(runsDir, "tiny.b1"));
    assert.equal(result?.outcome, "fixed");
    assert.equal(result?.branch?.from, "reproduce");
    // Triage is not asked again; the reproduce and fix agents each get their two calls.
    assert.equal(server.requests.length - triageAsked, 4);
    const reproUser = String(server.requests[triageAsked]?.messages[1]?.content ?? "");
    assert.match(reproUser, /A person's note for this run:/);

    const twice = await cli(["branch", "tiny.b1", "--from", "fix", "--note", "again"], { REPRO_BASE_URL: server.url }, runsDir, dir);
    assert.equal(twice.code, 2, twice.stdout);
    assert.match(twice.stdout, /itself a branch of tiny, so it cannot be branched again/);
  } finally {
    await server.close();
  }
});

test("branch: the refusals name what is missing", async () => {
  const dir = makeWorkDir("branch-refusals");
  const runsDir = path.join(dir, "runs");
  const targetFile = writeTinyTarget(dir);
  const env = { REPRO_BASE_URL: "http://127.0.0.1:1" };
  const noFrom = await cli(["branch", "tiny", "--note", "x"], env, runsDir, dir);
  assert.equal(noFrom.code, 2);
  assert.match(noFrom.stdout, /needs --from reproduce or --from fix/);
  const badFrom = await cli(["branch", "tiny", "--from", "code", "--note", "x"], env, runsDir, dir);
  assert.match(badFrom.stdout, /Unknown --from code/);
  const noChoice = await cli(["branch", "tiny", "--from", "fix"], env, runsDir, dir);
  assert.match(noChoice.stdout, /needs --model or --note/);

  const server = await startModelServer([triageReply, writeTest, submitRepro, ...goodFix]);
  try {
    const run = await cli(["run", targetFile], { REPRO_BASE_URL: server.url }, runsDir, dir);
    assert.equal(run.code, 0, run.stdout);
    const missing = await cli(["branch", "nope", "--from", "reproduce", "--note", "x"], { REPRO_BASE_URL: server.url }, runsDir, dir);
    assert.match(missing.stdout, /has no result\.json/);
  } finally {
    await server.close();
  }

  // A refused run has no accepted test.
  const refusedServer = await startModelServer([triageReply, failingTest, submitRepro, failingTest, submitRepro, failingTest, submitRepro]);
  try {
    writeTinyTarget(dir, { id: "other" });
    const refused = await cli(["run", path.join(dir, "other.json")], { REPRO_BASE_URL: refusedServer.url }, runsDir, dir);
    assert.equal(refused.code, 10, refused.stdout);
    const noTest = await cli(["branch", "other", "--from", "fix", "--note", "x"], { REPRO_BASE_URL: refusedServer.url }, runsDir, dir);
    assert.match(noTest.stdout, /no accepted test/);
  } finally {
    await refusedServer.close();
  }

  // A triage that says "not a bug" cannot be branched.
  const notBugServer = await startModelServer([notABug]);
  try {
    writeTinyTarget(dir, { id: "notbug" });
    const refusedAgain = await cli(["run", path.join(dir, "notbug.json")], { REPRO_BASE_URL: notBugServer.url }, runsDir, dir);
    assert.equal(refusedAgain.code, 10, refusedAgain.stdout);
    const notBug = await cli(["branch", "notbug", "--from", "reproduce", "--note", "x"], { REPRO_BASE_URL: notBugServer.url }, runsDir, dir);
    assert.match(notBug.stdout, /says it is not a bug/);
  } finally {
    await notBugServer.close();
  }
});

test("branch: a killed branch resumes in the same folder with the same request", async () => {
  const dir = makeWorkDir("branch-kill");
  const { runsDir, server } = await finishedRun(dir, [triageReply, writeTest, submitRepro, ...goodFix]);
  try {
    const args = ["branch", "tiny", "--from", "fix", "--note", NOTE];
    server.push({ hang: true });
    await killWhen(args, { REPRO_BASE_URL: server.url }, runsDir, dir, () => server.waitForHang(1));
    const branchDir = runDir(runsDir, "tiny.b1");
    assert.equal(readResult(branchDir), undefined);
    assert.equal(loadState(branchDir)?.branch?.note, NOTE);
    assert.equal(existsSync(runDir(runsDir, "tiny.b2")), false);

    server.push(goodFix[0] as Scripted, goodFix[1] as Scripted);
    const resumed = await cli(args, { REPRO_BASE_URL: server.url }, runsDir, dir);
    assert.equal(resumed.code, 0, resumed.stdout);
    assert.match(resumed.stdout, /branch tiny\.b1: resuming/);
    assert.equal(readResult(branchDir)?.outcome, "fixed");
    assert.equal(readResult(branchDir)?.resumed, 1);
    assert.equal(existsSync(runDir(runsDir, "tiny.b2")), false);
  } finally {
    await server.close();
  }
});

test("compare prints the table, and the trajectory diff only with TRAJECTDB_URL", async () => {
  const dir = makeWorkDir("branch-compare");
  const runsDir = path.join(dir, "runs");
  const parent = readResult(path.join(dir, "runs", "tiny"));
  assert.equal(parent, undefined);
  const { server } = await finishedRun(dir, [triageReply, writeTest, submitRepro, ...goodFix]);
  try {
    const parentResult = readResult(runDir(runsDir, "tiny")) as Result;
    const branchDir = runDir(runsDir, "tiny.b1");
    mkdirSync(branchDir, { recursive: true });
    saveResult(branchDir, { ...parentResult, id: "tiny.b1", model: "other-model", costUsd: 0.5, branch: { parent: "tiny", from: "fix", note: NOTE } });
    writeFileSync(path.join(runDir(runsDir, "tiny"), "score.json"), '{"maintainersTestsPass":true,"passes":9,"failures":[]}');

    const plain = await cli(["compare", "tiny", "tiny.b1"], {}, runsDir, dir);
    assert.equal(plain.code, 0, plain.stdout);
    assert.match(plain.stdout, /^outcome +fixed +fixed$/m);
    assert.match(plain.stdout, /^hidden tests +pass +not scored$/m);
    assert.match(plain.stdout, /other-model/);
    assert.match(plain.stdout, /The trajectory diff needs TRAJECTDB_URL/);

    const db = await startFakeDb();
    try {
      db.diffRows = [
        { op: "SAME", step_a: "1", step_b: "1", label_a: "triage", label_b: "triage", detail: "" },
        { op: "SAME", step_a: "2", step_b: "2", label_a: "write_test", label_b: "write_test", detail: "" },
        { op: "CHANGED", step_a: "3", step_b: "3", label_a: "edit_file", label_b: "write_file", detail: "different tool" },
        { op: "ONLY_B", step_a: "", step_b: "4", label_a: "", label_b: "run_suite", detail: "" },
      ];
      const withDb = await cli(["compare", "tiny", "tiny.b1"], { TRAJECTDB_URL: db.url }, runsDir, dir);
      assert.equal(withDb.code, 0, withDb.stdout);
      assert.match(withDb.stdout, /trajectory diff: SAME 2, CHANGED 1, ONLY_B 1/);
      assert.match(withDb.stdout, /first difference \(CHANGED\): 3: edit_file \(different tool\) \| 3: write_file/);
      const diff = db.requests.find((request) => request.body.includes("DIFF TRAJECTORIES"));
      assert.ok(diff !== undefined);
      assert.match(diff.body, new RegExp(`DIFF TRAJECTORIES '${traceIdOf(parentResult)}' VS '${traceIdOf({ ...parentResult, id: "tiny.b1" })}'`));
      // Both runs were recorded before the diff.
      assert.ok(db.requests.some((request) => request.body.includes("parent_run")));
    } finally {
      await db.close();
    }
  } finally {
    await server.close();
  }
});

test("a branch's trace starts with the parent's spans at zero cost and records run and bug", async () => {
  const dir = makeWorkDir("branch-inherit");
  const { runsDir, server } = await finishedRun(dir, [triageReply, writeTest, submitRepro, ...goodFix]);
  try {
    server.push(goodFix[0] as Scripted, goodFix[1] as Scripted);
    const branch = await cli(["branch", "tiny", "--from", "fix", "--note", NOTE], { REPRO_BASE_URL: server.url }, runsDir, dir);
    assert.equal(branch.code, 0, branch.stdout);
    const record = loadRunRecord(runDir(runsDir, "tiny.b1"));
    const attributes = record.spans[0]?.attributes ?? {};
    assert.deepEqual(
      { bug: attributes.bug, run: attributes.run, parent_run: attributes.parent_run, branch_from: attributes.branch_from },
      { bug: "tiny", run: "tiny.b1", parent_run: "tiny", branch_from: "fix" },
    );
    const inherited = record.spans.filter((span) => span.attributes.inherited === "true");
    assert.ok(inherited.length > 0);
    assert.ok(inherited.some((span) => span.name === "triage"));
    assert.ok(inherited.some((span) => span.name === "reproduce"));
    // The reused reproduce attempt still sends its check, so gaps can find a passed check before the fix.
    const reproCheck = record.spans.find((span) => span.name === "check_reproduce");
    assert.ok(reproCheck !== undefined, "a branch from fix sends the reproduce checks it inherited");
    assert.equal(reproCheck.status, "OK");
    assert.equal(reproCheck.attributes.inherited, "true");
    const fixCheck = record.spans.find((span) => span.name === "check_fix");
    assert.ok(fixCheck !== undefined);
    assert.ok(reproCheck.step_index < fixCheck.step_index);
    for (const span of inherited) {
      assert.equal(span.cost_usd, 0);
      assert.equal(span.input_tokens, 0);
      assert.equal(span.output_tokens, 0);
      assert.deepEqual({ bug: span.attributes.bug, run: span.attributes.run }, { bug: "tiny", run: "tiny.b1" });
    }
    // The branch's own work comes after the inherited start, and every link is inside the trace.
    const ids = new Set(record.spans.map((span) => span.span_id));
    for (const span of record.spans) if (span.parent_span_id !== null) assert.ok(ids.has(span.parent_span_id), span.name);
    assert.equal(ids.size, record.spans.length);
    assert.ok(record.spans.some((span) => span.name === "fix" && span.attributes.inherited === undefined));
    // Only the branch's own spans carry a cost.
    const own = record.spans.filter((span) => span.attributes.inherited === undefined);
    assert.ok(own.some((span) => span.cost_usd > 0));
  } finally {
    await server.close();
  }
});

test("a branch with no parent folder still records its own spans", async () => {
  const dir = makeWorkDir("branch-missing-parent");
  const runsDir = path.join(dir, "runs");
  const branchDir = runDir(runsDir, "gone.b1");
  mkdirSync(branchDir, { recursive: true });
  const result: Result = {
    id: "gone.b1",
    targetFile: path.join(dir, "missing.json"),
    commit: null,
    outcome: "fixed",
    reason: "ok",
    model: "m",
    attempts: { reproduce: [], fix: [] },
    changedFiles: [],
    flags: [],
    costUsd: 0,
    tokens: { prompt: 0, completion: 0, total: 0 },
    startedAt: "2026-12-23T00:00:00.000Z",
    finishedAt: "2026-12-23T00:01:00.000Z",
    resumed: 0,
    merged: false,
    branch: { parent: "gone", from: "fix", note: NOTE },
  };
  saveResult(branchDir, result);
  writeFileSync(path.join(branchDir, "events.jsonl"), `${JSON.stringify({ id: "aaaaaaaa-0000-4000-8000-000000000001", parentId: null, kind: "agent", name: "fix", startedAt: "2026-12-23T00:00:00.000Z", ms: 1, ok: true, attrs: {} })}\n`);
  const record = loadRunRecord(branchDir);
  assert.deepEqual(record.spans.map((span) => span.name), ["fix"]);
});
