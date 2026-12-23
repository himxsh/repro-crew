import type { Tracer } from "./trace.ts";

export const DEFAULT_BASE_URL = "https://api.superlinked.com/v1";
export const DEFAULT_MODEL = "deepseek-ai/DeepSeek-V4.1-Flash-1017";

/** The run pauses; a missing service or balance is not the agent's fault. */
export class ModelUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelUnavailable";
  }
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ToolDef {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface Reply {
  content: string;
  toolCalls: ToolCall[];
}

export interface Model {
  chat(messages: Message[], tools: ToolDef[]): Promise<Reply>;
  spentUsd(): number;
}

export interface ModelOptions {
  /** Injected fetch, for tests. */
  fetch?: typeof fetch;
  /** A test server standing in for the default URL, so the usage check applies. */
  baseUrl?: string;
  assumeDefaultUrl?: boolean;
  sleep?: (ms: number) => Promise<void>;
}

const MAX_TOKENS = 32000;
const CALL_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_TRIES = 5;
const MAX_WAIT_MS = 60000;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryable(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get("retry-after");
  if (header === null) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.min(MAX_WAIT_MS, Math.max(0, seconds * 1000));
  const date = Date.parse(header);
  if (Number.isNaN(date)) return undefined;
  return Math.min(MAX_WAIT_MS, Math.max(0, date - Date.now()));
}

function creditsToUsd(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const credits = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(credits)) return null;
  return credits * 0.00001;
}

interface Usage {
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  total_tokens?: unknown;
  credits_charged_decimal?: unknown;
  credits_charged?: unknown;
}

interface Completion {
  choices?: Array<{ message?: { content?: unknown; tool_calls?: unknown } }>;
  usage?: Usage;
  model?: unknown;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseReply(body: Completion): Reply {
  const message = body.choices?.[0]?.message;
  if (message === undefined || message === null) throw new Error("the response has no choices[0].message");
  const content = typeof message.content === "string" ? message.content : "";
  const calls: ToolCall[] = [];
  for (const raw of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    const call = raw as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
    const name = call.function?.name;
    if (typeof name !== "string") continue;
    const args = call.function?.arguments;
    calls.push({
      id: typeof call.id === "string" ? call.id : `call_${calls.length}`,
      type: "function",
      function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) },
    });
  }
  return { content, toolCalls: calls };
}

/** An empty variable is not a value: `REPRO_API_KEY=""` must not hide SIE_API_KEY. */
export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === "" ? undefined : value;
}

export function createModel(env: NodeJS.ProcessEnv, tracer: Tracer, options: ModelOptions = {}): Model {
  const given = options.baseUrl !== undefined && options.baseUrl !== "" ? options.baseUrl : undefined;
  const baseUrl = (given ?? envValue(env, "REPRO_BASE_URL") ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  // Only the real default URL gets the balance check; a test server may stand in for it.
  const isDefault = given !== undefined ? options.assumeDefaultUrl === true : baseUrl === DEFAULT_BASE_URL;
  const modelName = envValue(env, "REPRO_MODEL") ?? DEFAULT_MODEL;
  const apiKey = envValue(env, "REPRO_API_KEY") ?? (isDefault ? envValue(env, "SIE_API_KEY") : undefined);
  if (!apiKey) {
    throw new Error(
      isDefault
        ? "No API key: set REPRO_API_KEY (or SIE_API_KEY, which applies to the default base URL)."
        : "No API key: set REPRO_API_KEY.",
    );
  }
  const floor = Number(envValue(env, "REPRO_BALANCE_FLOOR_USD") ?? "10");
  const balanceFloor = Number.isFinite(floor) ? floor : 10;
  const doFetch = options.fetch ?? fetch;
  const pause = options.sleep ?? wait;

  /** The key must never reach an error message, a trace or a log. */
  const redact = (text: string): string => text.split(apiKey).join("<redacted>");
  const unavailable = (message: string): ModelUnavailable => new ModelUnavailable(redact(message));

  let spent = 0;

  async function readBalance(): Promise<number> {
    let lastError = "no attempt was made";
    for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
      if (attempt > 0) await pause(Math.min(MAX_WAIT_MS, 500 * 2 ** attempt));
      let response: Response;
      try {
        response = await doFetch(`${baseUrl}/usage`, {
          headers: { authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        });
      } catch (error) {
        lastError = (error as Error).message;
        continue;
      }
      if (response.status === 503) {
        lastError = "HTTP 503";
        continue;
      }
      if (!response.ok) throw unavailable(`Could not read the balance: HTTP ${response.status}.`);
      let body: { balance_decimal?: unknown; balance?: unknown };
      try {
        body = (await response.json()) as typeof body;
      } catch (error) {
        lastError = (error as Error).message;
        continue;
      }
      const balance = creditsToUsd(body.balance_decimal ?? body.balance);
      if (balance === null) throw unavailable("Could not read the balance: the response has no balance.");
      return balance;
    }
    throw unavailable(`Could not read the balance: ${lastError}`);
  }

  // Read once, before the first call: this API reports the remaining balance,
  // so reading it again would subtract the spend twice.
  let startBalance: number | undefined;

  async function checkBalance(): Promise<void> {
    if (!isDefault) return;
    startBalance ??= await readBalance();
    if (startBalance - spent < balanceFloor) {
      throw unavailable(
        `The balance was $${startBalance.toFixed(2)} and the spend so far is $${spent.toFixed(2)}, below the floor of $${balanceFloor.toFixed(2)}.`,
      );
    }
  }

  async function call(messages: Message[], tools: ToolDef[]): Promise<Completion> {
    const body: Record<string, unknown> = { model: modelName, messages, max_tokens: MAX_TOKENS };
    if (tools.length > 0) body.tools = tools;
    let lastError = "no attempt was made";
    for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
      let response: Response;
      const started = Date.now();
      try {
        response = await doFetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        });
      } catch (error) {
        lastError = (error as Error).message;
        await pause(Math.min(MAX_WAIT_MS, 1000 * 2 ** attempt));
        continue;
      }
      if (response.ok) {
        try {
          const body = (await response.json()) as Completion;
          // A 200 without choices[0].message is as unusable as malformed JSON, so retry it.
          if (body.choices?.[0]?.message === undefined || body.choices?.[0]?.message === null) {
            throw new Error("the response has no choices[0].message");
          }
          return body;
        } catch (error) {
          lastError = `the response is not usable: ${(error as Error).message}`;
          await pause(Math.min(MAX_WAIT_MS, 1000 * 2 ** attempt));
          continue;
        }
      }
      const headerWait = retryAfterMs(response);
      let text = "";
      try {
        text = await response.text();
      } catch {
        text = "";
      }
      if (retryable(response.status)) {
        lastError = `HTTP ${response.status} after ${Date.now() - started}ms`;
        await pause(headerWait ?? Math.min(MAX_WAIT_MS, 1000 * 2 ** attempt));
        continue;
      }
      if (response.status === 401 || response.status === 402 || response.status === 403) {
        throw unavailable(`The model refused the request: HTTP ${response.status}. Check the API key and the balance.`);
      }
      throw unavailable(`The model returned HTTP ${response.status}: ${redact(text).slice(0, 500)}`);
    }
    throw unavailable(`The model is unavailable after ${MAX_TRIES} tries: ${lastError}`);
  }

  return {
    async chat(messages, tools) {
      await checkBalance();
      return tracer.span("model", modelName, { model: modelName }, async (span) => {
        const completion = await call(messages, tools);
        let reply: Reply;
        try {
          reply = parseReply(completion);
        } catch (error) {
          throw unavailable(`The model reply is malformed: ${(error as Error).message}`);
        }
        const usage = completion.usage;
        const cost = creditsToUsd(usage?.credits_charged_decimal ?? usage?.credits_charged);
        if (cost !== null) spent += cost;
        const tokens = {
          prompt: count(usage?.prompt_tokens),
          completion: count(usage?.completion_tokens),
          total: count(usage?.total_tokens),
        };
        span.set({
          model: typeof completion.model === "string" ? completion.model : modelName,
          messages: messages.length,
          promptTokens: tokens.prompt ?? null,
          completionTokens: tokens.completion ?? null,
          totalTokens: tokens.total ?? null,
          costUsd: cost,
        });
        return reply;
      });
    },
    spentUsd() {
      return spent;
    },
  };
}
