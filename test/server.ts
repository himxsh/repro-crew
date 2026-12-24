import { createServer } from "node:http";

export interface Call {
  name: string;
  args?: unknown;
  /** Raw arguments, so a test can send broken JSON. */
  raw?: string;
}

export type Scripted = { content?: string; calls?: Call[] } | { status: number } | { hang: true };

export interface ModelServer {
  url: string;
  requests: { model: string; messages: { role: string; content: string | null; tool_calls?: { function: { name: string; arguments: string } }[] }[] }[];
  push(...script: Scripted[]): void;
  waitForRequests(n: number, timeoutMs?: number): Promise<void>;
  waitForHang(n: number, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

function toCompletion(reply: Scripted): { status: number; body: unknown } {
  if ("status" in reply) return { status: reply.status, body: { error: "nope" } };
  if ("hang" in reply) return { status: 500, body: {} };
  return {
    status: 200,
    body: {
      model: "scripted",
      choices: [
        {
          message: {
            content: reply.content === undefined || reply.content === "" ? null : reply.content,
            tool_calls: (reply.calls ?? []).map((call, i) => ({
              id: `call_${i}`,
              type: "function",
              function: {
                name: call.name,
                arguments: call.raw ?? JSON.stringify(call.args ?? {}),
              },
            })),
          },
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, credits_charged_decimal: "1000" },
    },
  };
}

async function until(what: string, ready: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!ready()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A local server that plays back scripted replies, so the real model client is used. */
export async function startModelServer(script: Scripted[] = []): Promise<ModelServer> {
  const queue = [...script];
  const requests: ModelServer["requests"] = [];
  let hung = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if ((req.url ?? "").endsWith("/usage")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ balance_decimal: 2_000_000 }));
        return;
      }
      requests.push(JSON.parse(body) as ModelServer["requests"][number]);
      const next = queue.shift() ?? { status: 500 };
      if ("hang" in next) {
        hung++;
        return; // the caller kills the client; nothing is ever written
      }
      const reply = toCompletion(next);
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    requests,
    push(...more) {
      queue.push(...more);
    },
    waitForRequests(n, timeoutMs = 60000) {
      return until(`${n} requests`, () => requests.length >= n, timeoutMs);
    },
    waitForHang(n, timeoutMs = 60000) {
      return until(`${n} hanging requests`, () => hung >= n, timeoutMs);
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
