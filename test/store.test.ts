import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { configurePaths } from "../src/paths.ts";
import {
  acquireLock,
  loadState,
  makeRoom,
  readResult,
  saveResult,
  saveState,
  targetHash,
  writeAtomic,
  type Result,
  type RunState,
} from "../src/store.ts";
import { createTracer } from "../src/trace.ts";
import { makeWorkDir, PROJECT } from "./helpers.ts";

function state(id: string): RunState {
  return {
    version: 1,
    id,
    targetFile: "/tmp/target.json",
    targetHash: "abc",
    startedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    resumed: 0,
    reproduce: [],
    fix: [],
    flags: [],
    changedFiles: [],
  };
}

function result(id: string): Result {
  return {
    id,
    targetFile: "/tmp/target.json",
    commit: null,
    outcome: "fixed",
    reason: "ok",
    model: "m",
    attempts: { reproduce: [], fix: [] },
    changedFiles: [],
    flags: [],
    costUsd: 0,
    tokens: { prompt: 0, completion: 0, total: 0 },
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
    resumed: 0,
    approval: "pending",
    merged: false,
  };
}

test("store: a save is atomic and leaves no temp file behind", async () => {
  const dir = makeWorkDir("store-save");
  saveState(dir, state("tiny"));
  assert.deepEqual(loadState(dir)?.id, "tiny");
  saveResult(dir, result("tiny"));
  assert.equal(readResult(dir)?.outcome, "fixed");
  assert.equal(readFileSync(path.join(dir, "state.json"), "utf8").includes("\"tiny\""), true);
  const leftovers = readdirSync(dir).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);
});

test("store: a half-written state.json is not loaded, so the run starts fresh", () => {
  const dir = makeWorkDir("store-broken");
  saveState(dir, state("tiny"));
  writeFileSync(path.join(dir, "state.json"), '{"version":1,"id":"ti');
  // A leftover temp file from a killed writer must be ignored too.
  writeFileSync(path.join(dir, ".state.json.999.tmp"), '{"version":1,"id":"x"');
  assert.equal(loadState(dir), undefined);
});

test("store: an old temp file does not stop the next save", () => {
  const dir = makeWorkDir("store-tmp");
  mkdirSync(path.join(dir), { recursive: true });
  writeFileSync(path.join(dir, ".state.json.1.tmp"), "{broken");
  const value = state("tiny");
  saveState(dir, value);
  assert.equal(loadState(dir)?.id, "tiny");
});

test("store: writeAtomic replaces the file in one step", () => {
  const dir = makeWorkDir("store-atom");
  const file = path.join(dir, "x.json");
  writeAtomic(file, "one");
  writeAtomic(file, "two");
  assert.equal(readFileSync(file, "utf8"), "two");
});

test("store: a live lock stops a second process, a dead one is taken over", () => {
  const dir = makeWorkDir("store-lock");
  const release = acquireLock(dir);
  assert.throws(() => acquireLock(dir), new RegExp(`locked by process ${process.pid}`));
  release();
  // A lock left by a process that no longer exists.
  writeFileSync(path.join(dir, "lock"), "999999");
  const again = acquireLock(dir);
  again();
  assert.equal(existsSync(path.join(dir, "lock")), false);
});

test("store: --fresh renames the old folder and never deletes it", () => {
  const dir = makeWorkDir("store-fresh");
  const run = path.join(dir, "tiny");
  saveState(run, state("tiny"));
  makeRoom(run);
  assert.equal(loadState(run), undefined);
  assert.equal(loadState(`${run}.1`)?.id, "tiny");
  saveState(run, state("tiny"));
  makeRoom(run);
  assert.equal(loadState(`${run}.2`)?.id, "tiny");
});

test("store: saved files lose the home, work and project paths, and keep the test and patch as they are", () => {
  const dir = makeWorkDir("store-redact");
  const { workDir } = { workDir: path.resolve(dir) };
  configurePaths(workDir);
  const home = os.homedir();
  const value = state("tiny");
  value.targetFile = path.join(PROJECT, "bench/targets/tiny.json");
  saveState(dir, value);
  const saved = readFileSync(path.join(dir, "state.json"), "utf8");
  assert.equal(saved.includes(home), false);
  assert.equal(saved.includes(PROJECT), false);
  assert.equal(saved.includes(dir), false);
  assert.match(saved, /"targetFile": "bench\/targets\/tiny.json"/);
  // Reading resolve the relative target again.
  assert.equal(loadState(dir)?.targetFile, path.join(PROJECT, "bench/targets/tiny.json"));

  const evidence = { output: `${home}/logs/${"x".repeat(3000)}` };
  const run = result("tiny");
  run.targetFile = path.join(PROJECT, "bench/targets/tiny.json");
  run.test = { path: "test/repro.test.js", content: `const where = "${home}";`, sha256: "abc" };
  run.patch = `+ const where = "${home}";`;
  run.patchSha256 = "def";
  run.attempts.reproduce.push({
    n: 1,
    startedAt: "2026-01-01T00:00:00.000Z",
    verdict: { ok: false, reason: `failed under ${workDir}`, evidence },
  });
  saveResult(dir, run);
  const written = JSON.parse(readFileSync(path.join(dir, "result.json"), "utf8")) as Result & {
    attempts: { reproduce: { verdict?: { evidence?: { output: string } } }[] };
  };
  const { test: _test, patch: _patch, ...rest } = written;
  const text = JSON.stringify(rest);
  assert.equal(text.includes(home), false);
  assert.equal(text.includes(dir), false);
  // The proof itself is never changed, so it may still name a folder.
  assert.equal(written.test?.content, run.test.content);
  assert.equal(written.test?.sha256, "abc");
  assert.equal(written.patch, run.patch);
  assert.equal(written.patchSha256, "def");
  assert.match(written.attempts.reproduce[0]?.verdict?.reason ?? "", /failed under <work>/);
  assert.equal(written.attempts.reproduce[0]?.verdict?.evidence?.output.length, 2000);
  assert.equal(readResult(dir)?.targetFile, path.join(PROJECT, "bench/targets/tiny.json"));
});

test("store: --fresh refuses a folder a live process holds and leaves an empty one alone", () => {
  const dir = makeWorkDir("store-fresh-live");
  const run = path.join(dir, "tiny");
  saveState(run, state("tiny"));
  const release = acquireLock(run);
  try {
    assert.throws(() => makeRoom(run), /locked by process/);
    assert.equal(loadState(run)?.id, "tiny");
  } finally {
    release();
  }
  // A folder only a tracer made has no state.json and must not be renamed.
  const empty = path.join(dir, "other");
  createTracer(path.join(empty, "events.jsonl"));
  makeRoom(empty);
  assert.equal(existsSync(empty), true);
  assert.equal(existsSync(`${empty}.1`), false);
});

test("store: the target hash covers the target file and its report", () => {
  const dir = makeWorkDir("store-hash");
  const target = path.join(dir, "t.json");
  const report = path.join(dir, "r.md");
  writeFileSync(target, "{}");
  writeFileSync(report, "report");
  const first = targetHash(target, report);
  assert.equal(first, targetHash(target, report));
  writeFileSync(report, "changed");
  assert.notEqual(first, targetHash(target, report));
});

test("trace: a file cut off mid-line gets a newline before the next record", async () => {
  const dir = makeWorkDir("trace-tail");
  const file = path.join(dir, "events.jsonl");
  writeFileSync(file, '{"kind":"model","attrs":{');
  const tracer = createTracer(file);
  await tracer.span("check", "after", {}, async () => undefined);
  const lines = readFileSync(file, "utf8").split("\n");
  assert.deepEqual(lines[0], '{"kind":"model","attrs":{');
  assert.equal(JSON.parse(lines[1] ?? "").name, "after");
});

test("trace: events.jsonl holds placeholders instead of the home and work paths", async () => {
  const dir = makeWorkDir("trace-redact");
  configurePaths(dir);
  const file = path.join(dir, "events.jsonl");
  const tracer = createTracer(file);
  await tracer.span("tool", path.join(dir, "a"), { args: JSON.stringify({ path: `${os.homedir()}/x` }) }, async () => undefined);
  const text = readFileSync(file, "utf8");
  assert.equal(text.includes(dir), false);
  assert.equal(text.includes(os.homedir()), false);
  assert.match(text, /<work>\/a/);
  assert.ok(text.includes('\\"path\\":\\"~/x\\"'), text);
});
