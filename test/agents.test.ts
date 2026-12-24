import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test, { before } from "node:test";
import { fix, reproduce, runAgent, triage } from "../src/agents.ts";
import { ModelUnavailable, createModel, type Model, type Reply } from "../src/model.ts";
import { loadTarget } from "../src/target.ts";
import { createTools, TRIAGE_TOOLS } from "../src/tools.ts";
import { createTracer } from "../src/trace.ts";
import { freshWorkspace, prepareBase } from "../src/workspace.ts";
import type { Base, Failure, Target } from "../src/types.ts";
import { GOOD_QUOTE, GOOD_TEST, makeWorkDir, SOURCE_FIXED, writeTinyTarget } from "./helpers.ts";

const baseWork = makeWorkDir("agents-base");
let target: Target;
let base: Base;

before(async () => {
  target = loadTarget(writeTinyTarget(baseWork)).target;
  base = await prepareBase(target, baseWork);
});

type Scripted = Reply | { status: number };

function callReply(name: string, args: unknown): Reply {
  return {
    content: "",
    toolCalls: [{ id: `call_${name}_${Math.random().toString(16).slice(2)}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
  };
}

function textReply(content: string): Reply {
  return { content, toolCalls: [] };
}

function toCompletion(reply: Reply | { status: number }): { status: number; body: unknown } {
  if ("status" in reply) return { status: reply.status, body: { error: "nope" } };
  return {
    status: 200,
    body: {
      model: "scripted",
      choices: [
        {
          message: {
            content: reply.content === "" ? null : reply.content,
            tool_calls: reply.toolCalls.map((call) => ({
              id: call.id,
              type: "function",
              function: call.function,
            })),
          },
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, credits_charged_decimal: "100" },
    },
  };
}

interface ScriptedModel {
  model: Model;
  requests: {
    messages: {
      role: string;
      content: string | null;
      tool_calls?: { function: { name: string; arguments: string } }[];
    }[];
    tools?: { function: { name: string } }[];
  }[];
  close: () => Promise<void>;
}

/** A local server that plays back the scripted replies, so the real client is used. */
async function scriptedModel(replies: Array<Reply | { status: number }>, dir: string, tracer = createTracer(path.join(dir, "trace.jsonl"))): Promise<ScriptedModel> {
  const requests: ScriptedModel["requests"] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push(JSON.parse(body) as ScriptedModel["requests"][number]);
      const next = toCompletion(replies.shift() ?? { status: 500 });
      res.writeHead(next.status, { "content-type": "application/json" });
      res.end(JSON.stringify(next.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const model = createModel({ REPRO_API_KEY: "sk-test" }, tracer, {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    sleep: async () => {},
  });
  return { model, requests, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

async function workspace(name: string) {
  return freshWorkspace(base, path.join(baseWork, `ws-${name}`));
}

const failure: Failure = {
  title: "finds a tag that is first",
  errorName: "AssertionError",
  message: "false !== true",
  actual: "false",
  expected: "true",
  stack: "",
};

test("reproduce: a full scripted run writes the test and submits the reproduction", async () => {
  const dir = makeWorkDir("agent-repro");
  const ws = await workspace("repro");
  const scripted = await scriptedModel(
    [
      callReply("search", { text: "indexOf" }),
      callReply("write_test", { content: GOOD_TEST }),
      callReply("run_test", {}),
      callReply("submit_reproduction", { quote: GOOD_QUOTE, wrongValue: "false", wrongKind: "value" }),
    ],
    dir,
  );
  try {
    const result = await reproduce({
      target,
      report: loadTarget(writeTinyTarget(dir)).report,
      triage: { isBug: true },
      ws,
      model: scripted.model,
      tracer: createTracer(path.join(dir, "trace.jsonl")),
    });
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(result.done, { quote: GOOD_QUOTE, wrongValue: "false", wrongKind: "value" });
    assert.equal(readFileSync(path.join(ws.dir, target.testFile), "utf8"), GOOD_TEST);
    // The rejected-test reasons are offered on a second attempt.
    assert.match(scripted.requests[0]?.messages[1]?.content ?? "", /BUG REPORT START/);
  } finally {
    await scripted.close();
  }
});

test("reproduce: rejection reasons and the previous test reach the prompt", async () => {
  const dir = makeWorkDir("agent-repro-again");
  const ws = await workspace("repro-again");
  const scripted = await scriptedModel([
    callReply("write_test", { content: GOOD_TEST }),
    callReply("run_test", {}),
    callReply("submit_reproduction", { quote: GOOD_QUOTE, wrongValue: "false", wrongKind: "value" }),
  ], dir);
  try {
    await reproduce({
      target,
      report: "report",
      triage: undefined,
      ws,
      model: scripted.model,
      tracer: createTracer(path.join(dir, "trace.jsonl")),
      rejections: [{ reason: "The test passed.", attempt: GOOD_TEST }],
    });
    const user = scripted.requests[0]?.messages[1]?.content ?? "";
    assert.match(user, /Rejected so far/);
    assert.match(user, /The test passed\./);
    assert.match(user, /repro\.test\.js/);
  } finally {
    await scripted.close();
  }
});

test("fix: a full scripted run edits the source and submits", async () => {
  const dir = makeWorkDir("agent-fix");
  const ws = await workspace("fix");
  const scripted = await scriptedModel(
    [
      callReply("read_file", { path: "lib/index.js" }),
      callReply("edit_file", { path: "lib/index.js", old: "indexOf(tag) > 0", new: "indexOf(tag) >= 0" }),
      callReply("run_test", {}),
      callReply("run_suite", {}),
      callReply("submit_fix", { summary: "compare with >= so the first element is found" }),
    ],
    dir,
  );
  try {
    const result = await fix({
      target,
      report: "report",
      triage: { isBug: true },
      ws,
      model: scripted.model,
      tracer: createTracer(path.join(dir, "trace.jsonl")),
      acceptedTest: GOOD_TEST,
      failure,
    });
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(result.done?.files, ["lib/index.js"]);
    assert.equal(readFileSync(path.join(ws.dir, "lib/index.js"), "utf8"), SOURCE_FIXED);
    assert.equal(readFileSync(path.join(ws.dir, target.testFile), "utf8"), GOOD_TEST);
    // The suite summary reports the passes after the fix.
    const toolMessages = scripted.requests.at(-1)?.messages.filter((m) => m.role === "tool") ?? [];
    assert.match(toolMessages.at(-1)?.content ?? "", /^passed: /);
  } finally {
    await scripted.close();
  }
});

test("triage: a full scripted run submits the triage", async () => {
  const dir = makeWorkDir("agent-triage");
  const ws = await workspace("triage");
  const scripted = await scriptedModel(
    [
      callReply("list_files", {}),
      callReply("submit_triage", {
        isBug: true,
        input: "hasTag(['a', 'b'], 'a')",
        expected: "true",
        actual: "false",
        likelyFiles: ["lib/index.js"],
        reason: "indexOf returns 0",
      }),
    ],
    dir,
  );
  try {
    const result = await triage({ target, report: "report", ws, model: scripted.model, tracer: createTracer(path.join(dir, "trace.jsonl")) });
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.done?.isBug, true);
    const tools = JSON.parse(JSON.stringify(scripted.requests[0])); // the request was well formed
    assert.ok(tools);
  } finally {
    await scripted.close();
  }
});

test("a reply without a tool call gets a reminder, twice at most", async () => {
  const dir = makeWorkDir("agent-reminder");
  const ws = await workspace("reminder");
  const scripted = await scriptedModel([textReply("thinking"), textReply("still thinking"), callReply("submit_triage", {
    isBug: false,
    input: "i",
    expected: "e",
    actual: "a",
    likelyFiles: [],
    reason: "r",
  })], dir);
  try {
    const result = await triage({ target, report: "report", ws, model: scripted.model, tracer: createTracer(path.join(dir, "trace.jsonl")) });
    assert.equal(result.ok, true, result.reason);
    assert.match(scripted.requests[1]?.messages.at(-1)?.content ?? "", /submit_triage/);
    assert.equal(scripted.requests.length, 3);
  } finally {
    await scripted.close();
  }
});

test("three replies without a tool call fail the agent", async () => {
  const dir = makeWorkDir("agent-no-finish");
  const ws = await workspace("no-finish");
  const scripted = await scriptedModel([textReply("a"), textReply("b"), textReply("c")], dir);
  try {
    const result = await triage({ target, report: "report", ws, model: scripted.model, tracer: createTracer(path.join(dir, "trace.jsonl")) });
    assert.equal(result.ok, false);
    assert.match(result.reason, /without calling a tool/);
  } finally {
    await scripted.close();
  }
});

test("running out of steps fails the agent", async () => {
  const dir = makeWorkDir("agent-steps");
  const ws = await workspace("steps");
  const scripted = await scriptedModel([callReply("list_files", {}), callReply("list_files", {})], dir);
  try {
    const tools = createTools({ ws, target });
    const result = await runAgent({
      name: "triage",
      system: "s",
      user: "u",
      tools,
      toolNames: TRIAGE_TOOLS,
      model: scripted.model,
      tracer: createTracer(path.join(dir, "trace.jsonl")),
      maxSteps: 2,
    });
    assert.equal(result.ok, false);
    assert.match(result.reason, /all 2 steps/);
  } finally {
    await scripted.close();
  }
});

test("runAgent: 3 steps left gets a reminder after the tool results, and the last step offers only the finishing tool", async () => {
  const dir = makeWorkDir("agent-steps-left");
  const ws = await workspace("steps-left");
  const scripted = await scriptedModel(
    [callReply("list_files", {}), callReply("list_files", {}), callReply("list_files", {}), callReply("list_files", {})],
    dir,
  );
  try {
    const result = await runAgent({
      name: "triage",
      system: "s",
      user: "u",
      tools: createTools({ ws, target }),
      toolNames: TRIAGE_TOOLS,
      model: scripted.model,
      tracer: createTracer(path.join(dir, "trace.jsonl")),
      maxSteps: 4,
    });
    assert.equal(result.ok, false);
    // After step 1 of 4 the reminder follows the tool result, not the assistant call.
    const second = scripted.requests[1]?.messages ?? [];
    assert.equal(second.at(-2)?.role, "tool");
    assert.equal(second.at(-1)?.role, "user");
    assert.equal(second.at(-1)?.content, "3 steps left. Finish now with submit_triage.");
    // The last step offers the finishing tool alone.
    const last = scripted.requests[3]?.tools ?? [];
    assert.deepEqual(last.map((def) => def.function.name), ["submit_triage"]);
    assert.ok((scripted.requests[0]?.tools ?? []).length > 1);
  } finally {
    await scripted.close();
  }
});

test("unknown tools and unparsable arguments return an error to the model", async () => {
  const dir = makeWorkDir("agent-bad-tool");
  const ws = await workspace("bad-tool");
  const badArgs: Reply = {
    content: "",
    toolCalls: [{ id: "x", type: "function", function: { name: "read_file", arguments: "{not json" } }],
  };
  const scripted = await scriptedModel([callReply("no_such_tool", {}), badArgs, callReply("submit_triage", {
    isBug: false,
    input: "i",
    expected: "e",
    actual: "a",
    likelyFiles: [],
    reason: "r",
  })], dir);
  try {
    const result = await triage({ target, report: "report", ws, model: scripted.model, tracer: createTracer(path.join(dir, "trace.jsonl")) });
    assert.equal(result.ok, true, result.reason);
    const toolMessages = scripted.requests.at(-1)?.messages.filter((m) => m.role === "tool").map((m) => m.content) ?? [];
    assert.match(toolMessages[0] ?? "", /Unknown tool/);
    assert.match(toolMessages[1] ?? "", /not usable/);
    // The history sent back holds valid JSON, so an API that checks it does not refuse it.
    const assistant = scripted.requests.at(-1)?.messages.filter((m) => m.role === "assistant") ?? [];
    const broken = assistant.find((m) => m.tool_calls?.[0]?.function.name === "read_file");
    assert.equal(broken?.tool_calls?.[0]?.function.arguments, "{}");
  } finally {
    await scripted.close();
  }
});

test("a reply with no tool calls and no text is stored as (empty)", async () => {
  const dir = makeWorkDir("agent-empty");
  const ws = await workspace("empty");
  const scripted = await scriptedModel(
    [
      textReply(""),
      textReply("   "),
      callReply("submit_triage", { isBug: false, input: "i", expected: "e", actual: "a", likelyFiles: [], reason: "r" }),
    ],
    dir,
  );
  try {
    await triage({ target, report: "report", ws, model: scripted.model, tracer: createTracer(path.join(dir, "trace.jsonl")) });
    const assistant = scripted.requests.at(-1)?.messages.filter((m) => m.role === "assistant") ?? [];
    assert.equal(assistant[0]?.content, "(empty)");
    assert.equal(assistant[1]?.content, "   ");
  } finally {
    await scripted.close();
  }
});

test("ModelUnavailable passes through the agent", async () => {
  const dir = makeWorkDir("agent-unavailable");
  const ws = await workspace("unavailable");
  const scripted = await scriptedModel([{ status: 401 }], dir);
  try {
    await assert.rejects(
      triage({ target, report: "report", ws, model: scripted.model, tracer: createTracer(path.join(dir, "trace.jsonl")) }),
      ModelUnavailable,
    );
  } finally {
    await scripted.close();
  }
});

test("the trace records the agent, its steps, tools and model calls", async () => {
  const dir = makeWorkDir("agent-trace");
  const file = path.join(dir, "trace.jsonl");
  const ws = await workspace("trace");
  const tracer = createTracer(file);
  const scripted = await scriptedModel([callReply("read_file", { path: "lib/index.js" }), callReply("submit_triage", {
    isBug: true,
    input: "i",
    expected: "e",
    actual: "a",
    likelyFiles: [],
    reason: "r",
  })], dir, tracer);
  try {
    await triage({ target, report: "report", ws, model: scripted.model, tracer });
    const records = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const kinds = records.map((r) => r.kind);
    assert.ok(kinds.includes("agent"));
    assert.ok(kinds.includes("step"));
    assert.ok(kinds.includes("tool"));
    assert.ok(kinds.includes("model"));
    const agent = records.find((r) => r.kind === "agent");
    const step = records.find((r) => r.kind === "step");
    const model = records.find((r) => r.kind === "model");
    assert.equal(step.parentId, agent.id);
    assert.equal(model.parentId, step.id);
    for (const record of records) assert.equal(record.ok, true);
  } finally {
    await scripted.close();
  }
});
