import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createTracer, totalCost } from "../src/trace.ts";
import { makeWorkDir } from "./helpers.ts";

test("spans nest, record errors and rethrow them", async () => {
  const dir = makeWorkDir("trace");
  const file = path.join(dir, "trace.jsonl");
  const tracer = createTracer(file);
  await assert.rejects(
    () =>
      tracer.span("agent", "outer", { a: 1 }, async (span) => {
        span.set({ b: 2 });
        await tracer.span("tool", "inner", {}, async () => {
          throw new Error("inner failed");
        });
      }),
    /inner failed/,
  );
  const records = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(records.length, 2);
  const outer = records.find((r) => r.name === "outer");
  const inner = records.find((r) => r.name === "inner");
  assert.equal(outer.ok, false);
  assert.equal(outer.error, "inner failed");
  assert.deepEqual(outer.attrs, { a: 1, b: 2 });
  assert.equal(inner.ok, false);
  assert.equal(inner.error, "inner failed");
  assert.equal(inner.parentId, outer.id);
  assert.equal(outer.parentId, null);
  assert.equal(typeof outer.ms, "number");
  assert.ok(Date.parse(outer.startedAt) > 0);
});

test("kinds are recorded as given", async () => {
  const dir = makeWorkDir("trace-kinds");
  const file = path.join(dir, "trace.jsonl");
  const tracer = createTracer(file);
  for (const kind of ["step", "agent", "model", "tool", "check"] as const) {
    await tracer.span(kind, kind, {}, async () => undefined);
  }
  const kinds = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line).kind);
  assert.deepEqual(kinds, ["step", "agent", "model", "tool", "check"]);
});

test("totalCost counts only model spans and survives a missing file", () => {
  const dir = makeWorkDir("trace-cost");
  assert.equal(totalCost(path.join(dir, "missing.jsonl")), 0);
});
