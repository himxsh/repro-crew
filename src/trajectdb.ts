import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { envValue } from "./model.ts";
import { redactPaths } from "./paths.ts";
import type { Score } from "./score.ts";
import { readResult, type AttemptRecord, type Result } from "./store.ts";
import type { TraceRecord } from "./trace.ts";

export type DbKind = "AGENT" | "CHAIN" | "LLM" | "TOOL";
export type DbStatus = "OK" | "ERROR";

export interface DbSpan {
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  project_id: string;
  kind: DbKind;
  name: string;
  status: DbStatus;
  status_message: string;
  step_index: number;
  /** Nanoseconds as a bigint, so the JSON keeps the exact digits past 2^53. */
  start_ns: bigint;
  end_ns: bigint;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  tool_name: string;
  tool_args: string;
  output_text: string;
  attributes: Record<string, string>;
}

export interface DbScore {
  score_id: string;
  trace_id: string;
  name: string;
  value_num: number;
  pass: boolean;
  source: "UNIT_TEST";
}

export interface RunRecord {
  traceId: string;
  spans: DbSpan[];
  scores: DbScore[];
}

const PROJECT_ID = "repro-crew";
const NS_PER_MS = 1000000n;
const MAX_SPANS = 10000;
const TIMEOUT_MS = 10000;

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** `--fresh` runs share an id but not a start, so each finished run is its own trace. */
export function traceIdOf(result: Result): string {
  return sha(`${result.id}\0${result.startedAt}`).slice(0, 32);
}

function hex(id: string): string {
  return id.replace(/-/g, "").slice(0, 16);
}

function ns(ms: number): bigint {
  // Timestamps in ms times 1e6 are past Number.MAX_SAFE_INTEGER; BigInt keeps them exact.
  return BigInt(ms) * NS_PER_MS;
}

const KIND: Record<TraceRecord["kind"], DbKind> = {
  agent: "AGENT",
  step: "CHAIN",
  model: "LLM",
  tool: "TOOL",
  check: "TOOL",
};

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function isTool(kind: TraceRecord["kind"]): boolean {
  return kind === "tool" || kind === "check";
}

/** The proposed test or patch of an attempt, as the check span's output. */
function proposalText(attempt: AttemptRecord): string {
  const proposal = attempt.proposal;
  if (proposal === undefined) return "";
  return proposal.kind === "reproduce" ? proposal.content : proposal.patch;
}

function validEvent(event: TraceRecord): boolean {
  return (
    typeof event?.id === "string" &&
    typeof event.startedAt === "string" &&
    typeof event.ms === "number" &&
    Number.isFinite(Date.parse(event.startedAt)) &&
    KIND[event.kind] !== undefined
  );
}

interface Placed {
  span: DbSpan;
  /** A check span sorts at the end of its attempt, after that attempt's own work. */
  sortMs: number;
  depth: number;
  order: number;
}

/** A pure copy of one run for the database; paths are redacted like everywhere else. */
export function buildRunRecord(result: Result, events: TraceRecord[], score?: Score): RunRecord {
  const traceId = traceIdOf(result);
  const base = { trace_id: traceId, project_id: PROJECT_ID, attributes: { bug: result.id, outcome: result.outcome } };

  // A parent must sort before its child when both start in the same millisecond.
  const depthOf = new Map<string, number>();
  const depth = (event: TraceRecord): number => {
    const seen = new Set<string>();
    let node = event;
    let d = 0;
    while (node.parentId !== null && !seen.has(node.id)) {
      seen.add(node.id);
      const known = depthOf.get(node.parentId);
      if (known !== undefined) return d + 1 + known;
      const parent = events.find((candidate) => candidate.id === node.parentId);
      if (parent === undefined) return d + 1;
      node = parent;
      d++;
    }
    return d;
  };

  const placed: Placed[] = [];
  events.forEach((event, index) => {
    const startMs = Date.parse(event.startedAt);
    const d = depth(event);
    depthOf.set(event.id, d);
    const isModel = event.kind === "model";
    placed.push({
      sortMs: startMs,
      depth: d,
      order: index,
      span: {
        ...base,
        span_id: hex(event.id),
        parent_span_id: event.parentId === null ? null : hex(event.parentId),
        kind: KIND[event.kind] as DbKind,
        name: event.name,
        status: event.ok ? "OK" : "ERROR",
        status_message: event.error ?? "",
        step_index: 0,
        start_ns: ns(startMs),
        end_ns: ns(startMs + event.ms),
        model: isModel ? textOf(event.attrs?.model) : "",
        input_tokens: isModel ? numberOr(event.attrs?.promptTokens, 0) : 0,
        output_tokens: isModel ? numberOr(event.attrs?.completionTokens, 0) : 0,
        cost_usd: isModel ? numberOr(event.attrs?.costUsd, 0) : 0,
        tool_name: isTool(event.kind) ? event.name : "",
        tool_args: isTool(event.kind) ? textOf(event.attrs?.args) : "",
        output_text: "",
      },
    });
  });

  // One extra span per saved attempt, so gaps can look for a passed check and then a passed fix.
  for (const phase of ["reproduce", "fix"] as const) {
    for (const attempt of result.attempts[phase]) {
      const verdict = attempt.verdict;
      if (verdict === undefined) continue;
      const name = phase === "reproduce" ? "check_reproduce" : "check_fix";
      const startMs = Date.parse(attempt.startedAt);
      placed.push({
        sortMs: startMs + (attempt.ms ?? 0),
        depth: 0,
        order: placed.length,
        span: {
          ...base,
          span_id: sha(`${traceId}\0${phase}\0${attempt.n}`).slice(0, 16),
          parent_span_id: null,
          kind: "TOOL",
          name,
          status: verdict.ok ? "OK" : "ERROR",
          status_message: verdict.reason,
          step_index: 0,
          start_ns: ns(startMs),
          end_ns: ns(startMs + (attempt.ms ?? 0)),
          model: "",
          input_tokens: 0,
          output_tokens: 0,
          cost_usd: 0,
          tool_name: name,
          tool_args: JSON.stringify({ attempt: attempt.n }),
          output_text: proposalText(attempt),
        },
      });
    }
  }

  placed.sort((a, b) => a.sortMs - b.sortMs || a.depth - b.depth || a.order - b.order);
  placed.forEach((entry, index) => {
    entry.span.step_index = index + 1;
  });

  const passed = result.outcome === "fixed";
  const scores: DbScore[] = [
    {
      score_id: `${traceId}:repro_checks`,
      trace_id: traceId,
      name: "repro_checks",
      value_num: passed ? 1 : 0,
      pass: passed,
      source: "UNIT_TEST",
    },
  ];
  if (score !== undefined) {
    scores.push({
      score_id: `${traceId}:hidden_tests`,
      trace_id: traceId,
      name: "hidden_tests",
      value_num: score.maintainersTestsPass ? 1 : 0,
      pass: score.maintainersTestsPass,
      source: "UNIT_TEST",
    });
  }
  return { traceId, spans: placed.map((entry) => entry.span), scores };
}

/** A process killed mid-write leaves a broken last line, which is not a record. */
function readEvents(file: string): TraceRecord[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const events: TraceRecord[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const event = JSON.parse(line) as TraceRecord;
      if (validEvent(event)) events.push(event);
    } catch {
      continue;
    }
  }
  return events;
}

function readScore(file: string): Score | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Score;
  } catch {
    return undefined;
  }
}

/** A run without result.json is unfinished, so it cannot be recorded. */
export function loadRunRecord(dir: string): RunRecord {
  const result = readResult(dir);
  if (result === undefined) throw new Error(`Run ${dir} has no result.json, so it cannot be recorded.`);
  return buildRunRecord(result, readEvents(path.join(dir, "events.jsonl")), readScore(path.join(dir, "score.json")));
}

const RAW_TOKEN = "@@ns";

/**
 * JSON.stringify would round nanoseconds past 2^53; every timestamp ends in 000000,
 * so the bigints are written as the exact digits they are. The marker is random, so
 * text that happens to hold it cannot be mistaken for a timestamp.
 */
function exactJson(value: unknown): string {
  const marker = `${RAW_TOKEN}${randomUUID()}`;
  const json = JSON.stringify(value, (_key, inner: unknown) => (typeof inner === "bigint" ? `${marker}${inner}` : inner));
  return json
    .split(`"${marker}`)
    .map((part, i) => (i === 0 ? part : part.replace(/^(\d+)"/, "$1")))
    .join("");
}

export interface TrajectDb {
  sendRun(run: RunRecord): Promise<void>;
  query(sql: string): Promise<Record<string, unknown>[]>;
}

/** An error names the server's origin, never its credentials or a query string. */
function failure(origin: string, message: string): Error {
  return new Error(`TrajectDB at ${origin}: ${message}`);
}

export function createTrajectDb(env: NodeJS.ProcessEnv = process.env): TrajectDb | undefined {
  const raw = envValue(env, "TRAJECTDB_URL");
  if (raw === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("TRAJECTDB_URL is not a valid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`TRAJECTDB_URL must be http or https, not ${url.protocol.replace(":", "")}.`);
  }
  const origin = url.origin;
  const base = `${origin}${url.pathname.replace(/\/+$/, "")}`;

  async function post(endpoint: string, body: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(`${base}/api/v1/${endpoint}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        // Everything sent is redacted the same way the run folder is.
        body: redactPaths(exactJson(body)),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      const reason = (error as Error).name === "TimeoutError" ? "the request timed out after 10 s" : (error as Error).message;
      throw failure(origin, `the request failed: ${reason}`);
    }
    const text = await response.text();
    if (!response.ok) {
      let message = text.trim().slice(0, 500) || `HTTP ${response.status}`;
      try {
        const payload = JSON.parse(text) as { error?: unknown };
        if (typeof payload.error === "string") message = payload.error;
      } catch {
        // not JSON; the body itself says what went wrong
      }
      throw failure(origin, `HTTP ${response.status}: ${message}`);
    }
    if (text.trim() === "") return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw failure(origin, "the reply is not JSON.");
    }
  }

  return {
    async sendRun(run) {
      for (let i = 0; i < run.spans.length; i += MAX_SPANS) {
        await post("spans/batch?dedup_span_id=1", { spans: run.spans.slice(i, i + MAX_SPANS) });
      }
      if (run.scores.length > 0) await post("scores", { scores: run.scores });
    },
    async query(sql) {
      const reply = (await post("query", { query: sql })) as { rows?: unknown } | undefined;
      const rows = reply?.rows;
      return Array.isArray(rows) ? rows.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null) : [];
    },
  };
}

/** `run` and `score` call this: a database failure changes neither the exit code nor a file. */
export async function recordRun(env: NodeJS.ProcessEnv, dir: string, log: (line: string) => void): Promise<void> {
  try {
    const db = createTrajectDb(env);
    if (db === undefined) return;
    // Without a result nothing finished, so there is nothing to send.
    if (readResult(dir) === undefined) return;
    await db.sendRun(loadRunRecord(dir));
  } catch (error) {
    log(`TrajectDB: not recorded — ${error instanceof Error ? error.message : String(error)}`);
  }
}
