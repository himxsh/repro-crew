import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { envValue } from "./model.ts";
import { redactPaths } from "./paths.ts";
import { reportTitle } from "./report.ts";
import type { Score } from "./score.ts";
import { readResult, type AttemptRecord, type Result } from "./store.ts";
import { loadTarget } from "./target.ts";
import type { TraceRecord } from "./trace.ts";
import type { Lesson } from "./types.ts";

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
  /** The lessons of the run, sent as memories so an earlier bug can hint at a later one. */
  lessons: DbLesson[];
}

export interface DbLesson {
  memoryId: string;
  userId: string;
  conversationId: string;
  agentName: "reproduce" | "fix";
  content: string;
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

export interface RecordContext {
  /** The parent's trace, so a branch shares the start of the run it branches off. */
  parentEvents?: TraceRecord[];
  library?: string;
  reportTitle?: string;
}

const MAX_LESSON_CHARS = 600;

function lessonId(userId: string, agentName: string, content: string): string {
  return sha(`${userId}\0${agentName}\0${content}`).slice(0, 32);
}

/**
 * What this run learned, one memory per distinct lesson. A branch sends none: a person's
 * note may carry the answer, so its outcome must not teach later runs.
 */
export function lessonsOf(result: Result, library: string, title: string, score?: Score): DbLesson[] {
  if (result.branch !== undefined || library === "") return [];
  const lessons: Array<{ phase: "reproduce" | "fix"; content: string }> = [];
  const seen = new Set<string>();
  for (const phase of ["reproduce", "fix"] as const) {
    for (const attempt of result.attempts[phase]) {
      const verdict = attempt.verdict;
      if (verdict === undefined || verdict.ok) continue;
      const content = redactPaths(`${library}: ${title}. A ${phase} attempt was rejected: ${verdict.reason}`);
      const key = `${phase}\0${content}`;
      if (seen.has(key)) continue;
      seen.add(key);
      lessons.push({ phase, content });
    }
  }
  const fixed = result.outcome === "fixed";
  const summary = result.attempts.fix.find((attempt) => attempt.verdict?.ok)?.proposal;
  if (fixed && score !== undefined && !score.maintainersTestsPass) {
    const changed = summary?.kind === "fix" ? summary.summary : "";
    const content = redactPaths(
      `${library}: ${title}. The fix passed our checks but failed independent tests, so it was incomplete. What it changed: ${changed}`,
    );
    const key = `fix\0${content}`;
    if (!seen.has(key)) {
      seen.add(key);
      lessons.push({ phase: "fix", content });
    }
  }
  return lessons.map((lesson) => {
    const content = lesson.content.slice(0, MAX_LESSON_CHARS);
    return {
      memoryId: lessonId(library, lesson.phase, content),
      userId: library,
      conversationId: result.id,
      agentName: lesson.phase,
      content,
    };
  });
}

/** The parent's spans from before the branch point, renumbered and with no cost of their own. */
function inheritedEvents(parentEvents: TraceRecord[], result: Result, traceId: string): TraceRecord[] {
  const branch = result.branch;
  if (branch === undefined) return [];
  const wanted = new Set(["triage"]);
  if (branch.from === "fix") wanted.add("reproduce");
  const byId = new Map(parentEvents.map((event) => [event.id, event]));
  const rootOf = (event: TraceRecord): TraceRecord => {
    const seen = new Set<string>();
    let node = event;
    while (node.parentId !== null && !seen.has(node.id)) {
      seen.add(node.id);
      const parent = byId.get(node.parentId);
      if (parent === undefined) break;
      node = parent;
    }
    return node;
  };
  const idOf = (id: string | null): string | null =>
    id === null ? null : sha(`${traceId}\0parent\0${id}`).slice(0, 16);
  return parentEvents
    .filter((event) => {
      const root = rootOf(event);
      return root.kind === "agent" && wanted.has(root.name);
    })
    .map((event) => ({
      ...event,
      id: idOf(event.id) as string,
      parentId: idOf(event.parentId),
      attrs: { ...event.attrs, inherited: "true", costUsd: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    }));
}

/** A pure copy of one run for the database; paths are redacted like everywhere else. */
export function buildRunRecord(result: Result, events: TraceRecord[], score?: Score, context: RecordContext = {}): RunRecord {
  const traceId = traceIdOf(result);
  const bug = result.branch?.parent ?? result.id;
  const attributes: Record<string, string> = { bug, run: result.id, outcome: result.outcome };
  if (result.branch !== undefined) {
    attributes.parent_run = result.branch.parent;
    attributes.branch_from = result.branch.from;
  }
  const base = { trace_id: traceId, project_id: PROJECT_ID, attributes };
  const inherited = inheritedEvents(context.parentEvents ?? [], result, traceId);
  if (inherited.length > 0) events = [...inherited, ...events];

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
    const spanAttributes = event.attrs?.inherited === "true" ? { ...attributes, inherited: "true" } : attributes;
    placed.push({
      sortMs: startMs,
      depth: d,
      order: index,
      span: {
        ...base,
        attributes: spanAttributes,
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
  // A branch from fix reuses the parent's reproduce attempts, so their checks are inherited: gaps
  // still needs a passed check_reproduce before the branch's own check_fix.
  for (const phase of ["reproduce", "fix"] as const) {
    const inheritedCheck = phase === "reproduce" && result.branch?.from === "fix";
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
          attributes: inheritedCheck ? { ...attributes, inherited: "true" } : attributes,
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
  return { traceId, spans: placed.map((entry) => entry.span), scores, lessons: lessonsOf(result, context.library ?? "", context.reportTitle ?? "", score) };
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

/** The parent run folder sits next to the branch's; a missing folder simply sends no inherited spans. */
function parentEventsOf(dir: string, result: Result): TraceRecord[] {
  const branch = result.branch;
  if (branch === undefined) return [];
  return readEvents(path.join(path.dirname(dir), branch.parent, "events.jsonl"));
}

function targetContext(file: string): { library: string; reportTitle: string } {
  try {
    const { target, report } = loadTarget(file);
    return { library: target.library, reportTitle: reportTitle(report) };
  } catch {
    // A published or moved run keeps no usable target; the spans still matter.
    return { library: "", reportTitle: "" };
  }
}

/** A run without result.json is unfinished, so it cannot be recorded. */
export function loadRunRecord(dir: string): RunRecord {
  const result = readResult(dir);
  if (result === undefined) throw new Error(`Run ${dir} has no result.json, so it cannot be recorded.`);
  const context = { parentEvents: parentEventsOf(dir, result), ...targetContext(result.targetFile) };
  return buildRunRecord(result, readEvents(path.join(dir, "events.jsonl")), readScore(path.join(dir, "score.json")), context);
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
  sendLessons(lessons: DbLesson[]): Promise<void>;
  query(sql: string): Promise<Record<string, unknown>[]>;
  recallLessons(query: string, userId: string, limit: number): Promise<LessonMemory[]>;
}

export interface LessonMemory {
  memoryId: string;
  conversationId: string;
  agentName: string;
  content: string;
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

  async function sendLessons(lessons: DbLesson[]): Promise<void> {
    // The same memory_id replaces the old memory, so sending twice is harmless.
    for (const lesson of lessons) {
      await post("memories", {
        memory_id: lesson.memoryId,
        tier: "EPISODIC",
        user_id: lesson.userId,
        agent_name: lesson.agentName,
        conversation_id: lesson.conversationId,
        confidence: 1,
        salience: 1,
        content: lesson.content,
      });
    }
  }

  return {
    async sendRun(run) {
      for (let i = 0; i < run.spans.length; i += MAX_SPANS) {
        await post("spans/batch?dedup_span_id=1", { spans: run.spans.slice(i, i + MAX_SPANS) });
      }
      if (run.scores.length > 0) await post("scores", { scores: run.scores });
      await sendLessons(run.lessons);
    },
    sendLessons,
    async query(sql) {
      const reply = (await post("query", { query: sql })) as { rows?: unknown } | undefined;
      const rows = reply?.rows;
      return Array.isArray(rows) ? rows.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null) : [];
    },
    async recallLessons(query, userId, limit) {
      const reply = await post("memories/recall", { query, user_id: userId, limit });
      const memories: LessonMemory[] = [];
      for (const row of Array.isArray(reply) ? reply : []) {
        const memory = (row as { memory?: unknown }).memory;
        if (typeof memory !== "object" || memory === null) continue;
        const entry = memory as Record<string, unknown>;
        if (typeof entry.memory_id !== "string" || typeof entry.content !== "string") continue;
        memories.push({
          memoryId: entry.memory_id,
          conversationId: typeof entry.conversation_id === "string" ? entry.conversation_id : "",
          agentName: typeof entry.agent_name === "string" ? entry.agent_name : "",
          content: entry.content,
        });
      }
      return memories;
    },
  };
}

export interface DiffRow {
  op: string;
  step_a: string;
  step_b: string;
  label_a: string;
  label_b: string;
  detail: string;
}

function cell(value: unknown): string {
  return value === undefined || value === null ? "" : String(value);
}

/** `DIFF TRAJECTORIES` answers one row per aligned step, best effort for both traces. */
export async function diffTrajectories(db: TrajectDb, traceA: string, traceB: string): Promise<DiffRow[]> {
  const rows = await db.query(`DIFF TRAJECTORIES '${traceA}' VS '${traceB}'`);
  return rows.map((row) => ({
    op: cell(row.op),
    step_a: cell(row.step_a),
    step_b: cell(row.step_b),
    label_a: cell(row.label_a),
    label_b: cell(row.label_b),
    detail: cell(row.detail),
  }));
}

/**
 * The lookup the engine gets as a plain function. A branch is never given one: it copies
 * its parent's lessons, and a person's note may carry the answer.
 */
export function createLessonLookup(
  env: NodeJS.ProcessEnv = process.env,
): ((query: string, library: string, targetId: string) => Promise<Lesson[]>) | undefined {
  if (envValue(env, "TRAJECTDB_URL") === undefined) return undefined;
  return async (query, library, targetId) => {
    const db = createTrajectDb(env);
    if (db === undefined) return [];
    const memories = await db.recallLessons(query, library, 10);
    const lessons: Lesson[] = [];
    const seen = new Set<string>();
    for (const memory of memories) {
      // A target's own run would tell the agent how its own bug was judged.
      if (memory.conversationId === targetId) continue;
      if (seen.has(memory.content)) continue;
      seen.add(memory.content);
      lessons.push({
        bug: memory.conversationId,
        phase: memory.agentName === "fix" ? "fix" : "reproduce",
        content: memory.content.slice(0, MAX_LESSON_CHARS),
      });
      if (lessons.length === 3) break;
    }
    return lessons;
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
