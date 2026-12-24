import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import type { Score } from "../src/score.ts";
import type { Result } from "../src/store.ts";
import { createTrajectDb, loadRunRecord, recordRun, traceIdOf, type RunRecord } from "../src/trajectdb.ts";
import type { TraceRecord } from "../src/trace.ts";
import { makeWorkDir, PROJECT } from "./helpers.ts";

const CLI = path.join(PROJECT, "src/cli.ts");

const T0 = "2026-12-23T00:00:00.001Z";
const T1 = "2026-12-23T00:00:00.002Z";
const TRY_AT = "2026-12-23T00:00:05.000Z";
const FIX_AT = "2026-12-23T00:00:10.000Z";
const HIDDEN_TITLE = "hidden title must not leak";

interface FakeDb {
  url: string;
  /** Every request body as it went over the wire, in order. */
  requests: { path: string; body: string }[];
  rows: Record<string, unknown>[];
  status: number;
  error?: string;
  close(): Promise<void>;
}

async function startFakeDb(): Promise<FakeDb> {
  const state: FakeDb = {
    url: "",
    requests: [],
    rows: [],
    status: 200,
    close: async () => {},
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      state.requests.push({ path: req.url ?? "", body });
      res.writeHead(state.status, { "content-type": "application/json" });
      if ((req.url ?? "").startsWith("/api/v1/query")) {
        res.end(JSON.stringify(state.error === undefined ? { columns: ["trace_id", "bug", "cost_usd"], rows: state.rows } : { error: state.error }));
        return;
      }
      res.end(JSON.stringify(state.error === undefined ? {} : { error: state.error }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  state.url = `http://127.0.0.1:${address.port}`;
  state.close = () => new Promise((resolve) => server.close(() => resolve()));
  return state;
}

const events: TraceRecord[] = [
  {
    id: "aaaaaaaa-0000-4000-8000-000000000001",
    parentId: null,
    kind: "agent",
    name: "reproduce",
    startedAt: T0,
    ms: 9000,
    ok: true,
    attrs: {},
  },
  {
    id: "bbbbbbbb-0000-4000-8000-000000000002",
    parentId: "aaaaaaaa-0000-4000-8000-000000000001",
    kind: "step",
    name: "reproduce step 1",
    startedAt: T0,
    ms: 8000,
    ok: true,
    attrs: { step: 1 },
  },
  {
    id: "cccccccc-0000-4000-8000-000000000003",
    parentId: "bbbbbbbb-0000-4000-8000-000000000002",
    kind: "model",
    name: "deepseek",
    startedAt: T0,
    ms: 3000,
    ok: true,
    attrs: { model: "deepseek", promptTokens: 100, completionTokens: 20, costUsd: 0.0125 },
  },
  {
    id: "dddddddd-0000-4000-8000-000000000004",
    parentId: "bbbbbbbb-0000-4000-8000-000000000002",
    kind: "tool",
    name: "write_test",
    startedAt: T1,
    ms: 100,
    ok: true,
    attrs: { args: '{"content":"a test"}' },
  },
];

function fixtureResult(overrides: Partial<Result> = {}): Result {
  return {
    id: "tiny",
    targetFile: "bench/targets/tiny.json",
    commit: null,
    outcome: "fixed",
    reason: "Both checks passed.",
    model: "scripted",
    attempts: {
      reproduce: [
        {
          n: 1,
          startedAt: TRY_AT,
          ms: 2500,
          proposal: { kind: "reproduce", content: "test content", quote: "q", wrongValue: "false", wrongKind: "value", changedFiles: ["test/repro.test.js"] },
          verdict: { ok: true, reason: "the test fails as reported" },
        },
      ],
      fix: [
        {
          n: 1,
          startedAt: FIX_AT,
          ms: 4000,
          proposal: { kind: "fix", patch: "diff --git a/lib/index.js b/lib/index.js", changedFiles: ["lib/index.js"], summary: "s" },
          verdict: { ok: false, reason: "the suite fails" },
        },
      ],
    },
    changedFiles: [],
    flags: [],
    costUsd: 0.0772,
    tokens: { prompt: 100, completion: 20, total: 120 },
    startedAt: T0,
    finishedAt: "2026-12-23T00:01:00.000Z",
    resumed: 0,
    approval: "pending",
    merged: false,
    ...overrides,
  };
}

const score: Score = { maintainersTestsPass: false, passes: 1, failures: [HIDDEN_TITLE] };

/** A run folder the test writes itself; runs/ is not part of this copy. */
function writeRun(dir: string, result: Result | undefined, scores: Score | undefined = score): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "state.json"), JSON.stringify({ version: 1, id: result?.id ?? "tiny" }));
  if (result !== undefined) writeFileSync(path.join(dir, "result.json"), JSON.stringify(result, null, 2));
  const lines = events.map((event) => JSON.stringify(event));
  // A process killed mid-write leaves a broken last line, which must be skipped.
  lines.push('{"id":"eeeeeeee-0000-4000-8000-000000000005","kind":"to');
  writeFileSync(path.join(dir, "events.jsonl"), `${lines.join("\n")}\n`);
  if (scores !== undefined) writeFileSync(path.join(dir, "score.json"), JSON.stringify(scores, null, 2));
  return dir;
}

interface Child {
  code: number | null;
  stdout: string;
}

function cli(args: string[], env: NodeJS.ProcessEnv, runsDir: string, workDir: string): Promise<Child> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args, "--runs-dir", runsDir, "--work-dir", workDir], {
      cwd: PROJECT,
      env: { ...env, REPRO_ALLOW_UNSANDBOXED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stdout += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout }));
  });
}

test("the record maps events, checks and scores", () => {
  const record = loadRunRecord(writeRun(makeWorkDir("traject-map"), fixtureResult()));
  const traceId = traceIdOf(fixtureResult());
  assert.match(traceId, /^[0-9a-f]{32}$/);
  assert.deepEqual(
    record.spans.map((span) => [span.name, span.kind, span.step_index]),
    [
      ["reproduce", "AGENT", 1],
      ["reproduce step 1", "CHAIN", 2],
      ["deepseek", "LLM", 3],
      ["write_test", "TOOL", 4],
      ["check_reproduce", "TOOL", 5],
      ["check_fix", "TOOL", 6],
    ],
  );
  const [agent, step, model, tool, reproCheck, fixCheck] = record.spans;
  assert.equal(agent?.trace_id, traceId);
  assert.equal(agent?.project_id, "repro-crew");
  assert.deepEqual(agent?.attributes, { bug: "tiny", run: "tiny", outcome: "fixed" });
  assert.equal(agent?.span_id, "aaaaaaaa00004000");
  assert.equal(agent?.parent_span_id, null);
  assert.equal(step?.parent_span_id, "aaaaaaaa00004000");
  assert.equal(model?.parent_span_id, "bbbbbbbb00004000");
  assert.deepEqual(
    [model?.model, model?.input_tokens, model?.output_tokens, model?.cost_usd],
    ["deepseek", 100, 20, 0.0125],
  );
  assert.equal(tool?.tool_name, "write_test");
  assert.equal(tool?.tool_args, '{"content":"a test"}');
  assert.equal(reproCheck?.status, "OK");
  assert.equal(reproCheck?.status_message, "the test fails as reported");
  assert.equal(reproCheck?.tool_args, '{"attempt":1}');
  assert.equal(reproCheck?.output_text, "test content");
  assert.equal(fixCheck?.status, "ERROR");
  assert.equal(fixCheck?.output_text, "diff --git a/lib/index.js b/lib/index.js");
  assert.match(reproCheck?.span_id ?? "", /^[0-9a-f]{16}$/);
  assert.deepEqual(
    record.scores.map((entry) => [entry.name, entry.pass, entry.value_num, entry.score_id]),
    [
      ["repro_checks", true, 1, `${traceId}:repro_checks`],
      ["hidden_tests", false, 0, `${traceId}:hidden_tests`],
    ],
  );
  assert.ok(record.scores.every((entry) => entry.source === "UNIT_TEST" && entry.trace_id === traceId));
});

test("a refused run scores zero and an unfinished run cannot be recorded", () => {
  const dir = writeRun(makeWorkDir("traject-refused"), fixtureResult({ outcome: "refused" }));
  rmSync(path.join(dir, "score.json"), { force: true });
  const record = loadRunRecord(dir);
  assert.deepEqual(record.scores.map((entry) => entry.name), ["repro_checks"]);
  assert.equal(record.scores[0]?.pass, false);
  const unfinished = path.join(makeWorkDir("traject-unfinished"), "tiny");
  mkdirSync(unfinished, { recursive: true });
  assert.throws(() => loadRunRecord(unfinished), /result\.json/);
});

test("sending twice produces identical bodies with exact nanoseconds and no hidden test names", async () => {
  const db = await startFakeDb();
  try {
    const client = createTrajectDb({ TRAJECTDB_URL: db.url });
    assert.ok(client);
    const record = loadRunRecord(writeRun(makeWorkDir("traject-send"), fixtureResult()));
    await client.sendRun(record);
    await client.sendRun(record);
    assert.deepEqual(
      db.requests.map((request) => request.path),
      ["/api/v1/spans/batch?dedup_span_id=1", "/api/v1/scores", "/api/v1/spans/batch?dedup_span_id=1", "/api/v1/scores"],
    );
    assert.equal(db.requests[0]?.body, db.requests[2]?.body);
    assert.equal(db.requests[1]?.body, db.requests[3]?.body);
    // ms times 1e6 is past Number.MAX_SAFE_INTEGER, so the digits must not be rounded.
    const start = `${BigInt(Date.parse(T0)) * 1000000n}`;
    assert.ok(db.requests[0]?.body.includes(`"start_ns":${start}`), db.requests[0]?.body.slice(0, 400));
    assert.ok(db.requests[0]?.body.includes(`"end_ns":${BigInt(Date.parse(T1) + 100) * 1000000n}`));
    for (const request of db.requests) assert.equal(request.body.includes(HIDDEN_TITLE), false);
    assert.equal(db.requests[1]?.body.includes("failures"), false);
  } finally {
    await db.close();
  }
});

test("a bad URL is refused and an error names only the origin", async () => {
  assert.equal(createTrajectDb({}), undefined);
  assert.equal(createTrajectDb({ TRAJECTDB_URL: "" }), undefined);
  assert.throws(() => createTrajectDb({ TRAJECTDB_URL: "ftp://127.0.0.1/db" }), /http or https/);

  const db = await startFakeDb();
  try {
    db.error = "no such column";
    db.status = 400;
    const plain = createTrajectDb({ TRAJECTDB_URL: `${db.url}?token=secret` });
    assert.ok(plain);
    await assert.rejects(() => plain.query("SELECT 1"), (error: Error) => {
      assert.match(error.message, /no such column/);
      assert.ok(error.message.includes(db.url));
      assert.equal(error.message.includes("token=secret"), false);
      return true;
    });
    const withCredentials = createTrajectDb({ TRAJECTDB_URL: db.url.replace("http://", "http://user:hunter2@") });
    assert.ok(withCredentials);
    await assert.rejects(() => withCredentials.query("SELECT 1"), (error: Error) => {
      assert.equal(error.message.includes("hunter2"), false);
      assert.ok(error.message.includes(db.url));
      return true;
    });
  } finally {
    await db.close();
  }
});

test("the recorded spans stay in one trace with parent links", () => {
  const record: RunRecord = loadRunRecord(writeRun(makeWorkDir("traject-links"), fixtureResult()));
  const ids = new Set(record.spans.map((span) => span.span_id));
  assert.equal(ids.size, record.spans.length);
  for (const span of record.spans) {
    assert.match(span.trace_id, /^[0-9a-f]{32}$/);
    assert.match(span.span_id, /^[0-9a-f]{16}$/);
    assert.ok(span.start_ns <= span.end_ns);
    if (span.parent_span_id !== null) assert.ok(ids.has(span.parent_span_id), span.name);
  }
});

test("sync sends every finished run, skips unfinished ones and gaps prints the query and rows", async () => {
  const db = await startFakeDb();
  const dir = makeWorkDir("traject-cli");
  const runsDir = path.join(dir, "runs");
  const env = { ...process.env, TRAJECTDB_URL: db.url };
  try {
    writeRun(path.join(runsDir, "tiny"), fixtureResult());
    mkdirSync(path.join(runsDir, "half"), { recursive: true });
    writeFileSync(path.join(runsDir, "half", "state.json"), JSON.stringify({ version: 1, id: "half" }));

    const synced = await cli(["sync"], env, runsDir, dir);
    assert.equal(synced.code, 0, synced.stdout);
    assert.match(synced.stdout, /synced tiny: 6 spans, 2 scores/);
    assert.match(synced.stdout, /skipped half: not finished/);

    db.rows = [{ trace_id: traceIdOf(fixtureResult()), run: "tiny", bug: "tiny", cost_usd: 0.0772 }];
    const gaps = await cli(["gaps"], env, runsDir, dir);
    assert.equal(gaps.code, 0, gaps.stdout);
    const lines = gaps.stdout.trim().split("\n");
    assert.match(lines[0] ?? "", /^SELECT t\.trace_id AS trace_id/);
    assert.match(lines[0] ?? "", /t\.TRAJECTORY 'TOOL\(check_reproduce, OK\) >> TOOL\(check_fix, OK\)'/);
    assert.match(lines[1] ?? "", /^tiny {2}tiny {2}[0-9a-f]{32} {2}\$0\.0772$/);
    assert.match(lines[2] ?? "", /^1 gap$/);

    db.rows = [];
    const none = await cli(["gaps"], env, runsDir, dir);
    assert.match(none.stdout, /No run passed our checks and failed the hidden tests\./);
  } finally {
    await db.close();
  }
});

test("without TRAJECTDB_URL sync fails and nothing is recorded anywhere", async () => {
  const dir = makeWorkDir("traject-unset");
  const runsDir = path.join(dir, "runs");
  writeRun(path.join(runsDir, "tiny"), fixtureResult());
  const env = { ...process.env };
  delete env.TRAJECTDB_URL;
  const synced = await cli(["sync"], env, runsDir, dir);
  assert.equal(synced.code, 2, synced.stdout);
  assert.match(synced.stdout, /TRAJECTDB_URL is not set\./);
  const gaps = await cli(["gaps"], env, runsDir, dir);
  assert.equal(gaps.code, 2, gaps.stdout);
  assert.match(gaps.stdout, /TRAJECTDB_URL is not set\./);
});

test("a database that is down changes neither the run folder nor the exit code", async () => {
  const dir = makeWorkDir("traject-down");
  const runDirPath = writeRun(path.join(dir, "runs", "tiny"), fixtureResult());
  const before = readFileSync(path.join(runDirPath, "result.json"), "utf8");
  const logged: string[] = [];
  // The same call `run` and `score` make after they finish.
  await recordRun({ TRAJECTDB_URL: "http://127.0.0.1:1" }, runDirPath, (line) => logged.push(line));
  assert.equal(logged.length, 1);
  assert.match(logged[0] ?? "", /^TrajectDB: not recorded — TrajectDB at http:\/\/127\.0\.0\.1:1: /);
  assert.equal(readFileSync(path.join(runDirPath, "result.json"), "utf8"), before);

  // In `sync` the same failure is an error.
  const synced = await cli(["sync"], { ...process.env, TRAJECTDB_URL: "http://127.0.0.1:1" }, path.join(dir, "runs"), dir);
  assert.equal(synced.code, 2, synced.stdout);
  assert.match(synced.stdout, /TrajectDB at http:\/\/127\.0\.0\.1:1/);
});
