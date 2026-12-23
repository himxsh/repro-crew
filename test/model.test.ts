import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { ModelUnavailable, createModel } from "../src/model.ts";
import { createTracer, totalCost } from "../src/trace.ts";
import { makeWorkDir } from "./helpers.ts";

interface Script {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

interface Harness {
  url: string;
  requests: { method: string; url: string; body: string }[];
  close: () => Promise<void>;
}

async function serve(script: Script[]): Promise<Harness> {
  const requests: Harness["requests"] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push({ method: req.method ?? "", url: req.url ?? "", body });
      const next = script.shift() ?? { status: 500, body: "no more replies" };
      res.writeHead(next.status, { "content-type": "application/json", ...(next.headers ?? {}) });
      res.end(typeof next.body === "string" ? next.body : JSON.stringify(next.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

const completion = (credits: number | string, content = "hi") => ({
  model: "test-model",
  choices: [{ message: { content, tool_calls: [] } }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, credits_charged_decimal: credits },
});

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { REPRO_API_KEY: "sk-secret-value", REPRO_BALANCE_FLOOR_USD: "10", ...extra };
}

const noSleep = async () => {};

test("model: retries a 500 and then succeeds", async () => {
  const harness = await serve([{ status: 500, body: { error: "boom" } }, { status: 200, body: completion("1000") }]);
  const dir = makeWorkDir("model-retry");
  const tracer = createTracer(path.join(dir, "trace.jsonl"));
  const model = createModel(env(), tracer, { baseUrl: harness.url, fetch: fetch, sleep: noSleep });
  try {
    const reply = await model.chat([{ role: "user", content: "hello" }], []);
    assert.equal(reply.content, "hi");
    assert.equal(harness.requests.length, 2);
    assert.equal(harness.requests[0]?.url, "/v1/chat/completions");
    const body = JSON.parse(harness.requests[1]?.body ?? "{}") as { max_tokens: number };
    assert.equal(body.max_tokens, 32000);
  } finally {
    await harness.close();
  }
});

test("model: gives up with ModelUnavailable after five tries", async () => {
  const harness = await serve(Array.from({ length: 5 }, () => ({ status: 503, body: "down" })));
  const dir = makeWorkDir("model-down");
  const model = createModel(env(), createTracer(path.join(dir, "trace.jsonl")), {
    baseUrl: harness.url,
    sleep: noSleep,
  });
  try {
    await assert.rejects(model.chat([{ role: "user", content: "hello" }], []), ModelUnavailable);
    assert.equal(harness.requests.length, 5);
  } finally {
    await harness.close();
  }
});

test("model: 401 is ModelUnavailable and never leaks the key", async () => {
  const harness = await serve([{ status: 401, body: { error: "bad key sk-secret-value" } }]);
  const dir = makeWorkDir("model-401");
  const file = path.join(dir, "trace.jsonl");
  const model = createModel(env(), createTracer(file), { baseUrl: harness.url, sleep: noSleep });
  try {
    await assert.rejects(model.chat([{ role: "user", content: "hello" }], []), (error: Error) => {
      assert.ok(error instanceof ModelUnavailable);
      assert.doesNotMatch(error.message, /sk-secret-value/);
      return true;
    });
    assert.doesNotMatch(readFileSync(file, "utf8"), /sk-secret-value/);
  } finally {
    await harness.close();
  }
});

test("model: other 4xx include the first 500 characters of the body", async () => {
  const harness = await serve([{ status: 422, body: { error: "x".repeat(900) } }]);
  const dir = makeWorkDir("model-422");
  const model = createModel(env(), createTracer(path.join(dir, "trace.jsonl")), {
    baseUrl: harness.url,
    sleep: noSleep,
  });
  try {
    await assert.rejects(model.chat([{ role: "user", content: "hello" }], []), (error: Error) => {
      assert.ok(error instanceof ModelUnavailable);
      assert.match(error.message, /422/);
      assert.ok(error.message.length < 600);
      return true;
    });
  } finally {
    await harness.close();
  }
});

test("model: a missing key names the variable", () => {
  const dir = makeWorkDir("model-nokey");
  assert.throws(
    () => createModel({ REPRO_BASE_URL: "http://127.0.0.1:1/v1" }, createTracer(path.join(dir, "t.jsonl"))),
    /REPRO_API_KEY/,
  );
});

test("model: the balance is read once, before the first call", async () => {
  const harness = await serve([
    { status: 200, body: { balance_decimal: 2_000_000 } },
    { status: 200, body: completion("1000") },
    { status: 200, body: completion("1000") },
  ]);
  const dir = makeWorkDir("model-balance");
  const model = createModel(env(), createTracer(path.join(dir, "trace.jsonl")), {
    baseUrl: harness.url,
    assumeDefaultUrl: true,
    sleep: noSleep,
  });
  try {
    await model.chat([{ role: "user", content: "one" }], []);
    await model.chat([{ role: "user", content: "two" }], []);
    // 2000000 credits are $20; the spend is subtracted once by the client, not twice by the server.
    assert.ok(Math.abs(model.spentUsd() - 0.02) < 1e-9);
    assert.deepEqual(
      harness.requests.map((request) => request.url),
      ["/v1/usage", "/v1/chat/completions", "/v1/chat/completions"],
    );
  } finally {
    await harness.close();
  }
});

test("model: a balance under the floor throws ModelUnavailable before any call", async () => {
  const harness = await serve([{ status: 200, body: { balance: 500_000 } }]);
  const dir = makeWorkDir("model-floor");
  const model = createModel(env(), createTracer(path.join(dir, "trace.jsonl")), {
    baseUrl: harness.url,
    assumeDefaultUrl: true,
    sleep: noSleep,
  });
  try {
    await assert.rejects(model.chat([{ role: "user", content: "hello" }], []), ModelUnavailable);
    assert.equal(harness.requests.length, 1);
    assert.equal(harness.requests[0]?.url, "/v1/usage");
  } finally {
    await harness.close();
  }
});

test("model: cost goes into the trace and totalCost adds the model spans", async () => {
  const harness = await serve([{ status: 200, body: completion("2500") }, { status: 200, body: completion("500") }]);
  const dir = makeWorkDir("model-cost");
  const file = path.join(dir, "trace.jsonl");
  const model = createModel(env(), createTracer(file), { baseUrl: harness.url, sleep: noSleep });
  try {
    await model.chat([{ role: "user", content: "one" }], []);
    await model.chat([{ role: "user", content: "two" }], []);
    assert.ok(Math.abs(totalCost(file) - 0.03) < 1e-9);
    assert.ok(Math.abs(model.spentUsd() - 0.03) < 1e-9);
    const records = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(records.length, 2);
    assert.equal(records[0].kind, "model");
    assert.equal(records[0].attrs.model, "test-model");
    assert.equal(records[0].attrs.totalTokens, 15);
  } finally {
    await harness.close();
  }
});

test("model: retries malformed JSON and network errors", async () => {
  const harness = await serve([{ status: 200, body: "{not json" }, { status: 200, body: completion("100") }]);
  const dir = makeWorkDir("model-badjson");
  let calls = 0;
  const flaky: typeof fetch = async (input, init) => {
    calls++;
    if (calls === 1) throw new Error("socket hang up");
    return fetch(input, init);
  };
  const model = createModel(env(), createTracer(path.join(dir, "trace.jsonl")), {
    baseUrl: harness.url,
    fetch: flaky,
    sleep: noSleep,
  });
  try {
    const reply = await model.chat([{ role: "user", content: "hello" }], []);
    assert.equal(reply.content, "hi");
    assert.equal(calls, 3);
    assert.equal(harness.requests.length, 2);
  } finally {
    await harness.close();
  }
});

test("model: Retry-After is honoured, capped at 60 seconds", async () => {
  const harness = await serve([
    { status: 429, body: "slow down", headers: { "retry-after": "7" } },
    { status: 503, body: "down", headers: { "retry-after": "600" } },
    { status: 200, body: completion("100") },
  ]);
  const dir = makeWorkDir("model-after");
  const waits: number[] = [];
  const model = createModel(env(), createTracer(path.join(dir, "trace.jsonl")), {
    baseUrl: harness.url,
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  try {
    await model.chat([{ role: "user", content: "hello" }], []);
    assert.deepEqual(waits, [7000, 60000]);
  } finally {
    await harness.close();
  }
});

test("model: an empty variable counts as unset", () => {
  const dir = makeWorkDir("model-empty");
  const tracer = createTracer(path.join(dir, "trace.jsonl"));
  const model = createModel(
    { REPRO_API_KEY: "", SIE_API_KEY: "sk-sie", REPRO_MODEL: "", REPRO_BASE_URL: "" },
    tracer,
  );
  assert.equal(typeof model.chat, "function");
  assert.throws(() => createModel({ REPRO_API_KEY: "", REPRO_BASE_URL: "http://127.0.0.1:1/v1" }, tracer), /REPRO_API_KEY/);
  assert.throws(() => createModel({ REPRO_BALANCE_FLOOR_USD: "", REPRO_BASE_URL: "http://127.0.0.1:1/v1" }, tracer), /no API key/i);
});

test("model: a 200 without choices[0].message is retried like malformed JSON", async () => {
  const harness = await serve([
    { status: 200, body: { choices: [] } },
    { status: 200, body: { choices: [{ message: null }] } },
    { status: 200, body: completion("100") },
  ]);
  const dir = makeWorkDir("model-empty-choices");
  const model = createModel(env(), createTracer(path.join(dir, "trace.jsonl")), {
    baseUrl: harness.url,
    sleep: noSleep,
  });
  try {
    const reply = await model.chat([{ role: "user", content: "hello" }], []);
    assert.equal(reply.content, "hi");
    assert.equal(harness.requests.length, 3);
  } finally {
    await harness.close();
  }
});

test("model: SIE_API_KEY only stands in for the default base URL", () => {
  const dir = makeWorkDir("model-sie");
  const tracer = createTracer(path.join(dir, "trace.jsonl"));
  assert.throws(() => createModel({ SIE_API_KEY: "sk-sie", REPRO_BASE_URL: "http://127.0.0.1:1/v1" }, tracer), /REPRO_API_KEY/);
  const model = createModel({ SIE_API_KEY: "sk-sie", REPRO_BASE_URL: "https://api.superlinked.com/v1/" }, tracer);
  assert.equal(typeof model.chat, "function");
});

test("model: totalCost ignores a cut-off last line", async () => {
  const dir = makeWorkDir("model-cut");
  const file = path.join(dir, "trace.jsonl");
  const tracer = createTracer(file);
  await tracer.span("model", "m", { costUsd: 0.5 }, async () => 1);
  await tracer.span("tool", "t", {}, async () => 1);
  rmSync(path.join(dir, "missing"), { force: true });
  const { appendFileSync } = await import("node:fs");
  appendFileSync(file, '{"kind":"model","attrs":{"costUsd":9');
  assert.equal(totalCost(file), 0.5);
});
