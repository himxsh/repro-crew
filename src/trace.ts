import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { redactPaths } from "./paths.ts";

export type SpanKind = "step" | "agent" | "model" | "tool" | "check";

export type Attrs = Record<string, unknown>;

export interface Span {
  set(attrs: Attrs): void;
}

export interface Tracer {
  span<T>(kind: SpanKind, name: string, attrs: Attrs, fn: (span: Span) => Promise<T> | T): Promise<T>;
}

export interface TraceRecord {
  id: string;
  parentId: string | null;
  kind: SpanKind;
  name: string;
  startedAt: string;
  ms: number;
  ok: boolean;
  error?: string;
  attrs: Attrs;
}

/** A process killed while writing leaves no final newline; add one, or the next record is glued on. */
function repairTail(file: string): void {
  try {
    const text = readFileSync(file, "utf8");
    if (text !== "" && !text.endsWith("\n")) appendFileSync(file, "\n");
  } catch {
    // no file yet, or unreadable: the first append creates it
  }
}

/** One JSON line per span; parents come from the async context, so nested work nests. */
export function createTracer(file: string): Tracer {
  mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  repairTail(file);
  const current = new AsyncLocalStorage<string>();
  return {
    async span(kind, name, attrs, fn) {
      const id = randomUUID();
      const parentId = current.getStore() ?? null;
      const startedAt = new Date().toISOString();
      const start = Date.now();
      const merged: Attrs = { ...attrs };
      const span: Span = {
        set(more) {
          Object.assign(merged, more);
        },
      };
      const write = (ok: boolean, error?: unknown) => {
        const record: TraceRecord = { id, parentId, kind, name, startedAt, ms: Date.now() - start, ok, attrs: merged };
        if (!ok) record.error = error instanceof Error ? error.message : String(error);
        try {
          // The trace is published too, so the home path and the folders never reach it.
          appendFileSync(file, `${redactPaths(JSON.stringify(record))}\n`);
        } catch {
          // tracing must never break a run
        }
      };
      try {
        const result = await current.run(id, () => fn(span));
        write(true);
        return result;
      } catch (error) {
        write(false, error);
        throw error;
      }
    },
  };
}

function modelSpans(file: string): TraceRecord[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const spans: TraceRecord[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let entry: TraceRecord;
    try {
      entry = JSON.parse(line) as TraceRecord;
    } catch {
      continue;
    }
    if (entry.kind === "model") spans.push(entry);
  }
  return spans;
}

/** Sum of the costs of the model spans; a cut-off last line is not a record. */
export function totalCost(file: string): number {
  let total = 0;
  for (const span of modelSpans(file)) {
    const cost = span.attrs?.costUsd;
    if (typeof cost === "number" && Number.isFinite(cost)) total += cost;
  }
  return total;
}

/** Sum of what the model spans report they used. */
export function totalTokens(file: string): { prompt: number; completion: number; total: number } {
  const sum = { prompt: 0, completion: 0, total: 0 };
  for (const span of modelSpans(file)) {
    for (const [key, attr] of [["prompt", "promptTokens"], ["completion", "completionTokens"], ["total", "totalTokens"]] as const) {
      const value = span.attrs?.[attr];
      if (typeof value === "number" && Number.isFinite(value)) sum[key] += value;
    }
  }
  return sum;
}
