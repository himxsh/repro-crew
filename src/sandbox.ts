import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { envValue } from "./model.ts";
import type { CommandResult } from "./types.ts";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const CAPTURE_LIMIT = 50 * 1024 * 1024;

export interface RunOptions {
  cwd: string;
  timeoutMs?: number;
  readable?: string[];
  network?: boolean;
  /** Trusted git commands must be able to write .git; the agent's commands must not. */
  allowGit?: boolean;
  /** Directory to remove after the run (private temp). */
  tempDir?: string;
}

function sandboxAvailable(): boolean {
  if (process.platform !== "darwin" || !existsSync(SANDBOX_EXEC)) return false;
  // sandbox-exec exists on macOS, but not every sandbox lets it nest; probe once.
  const probe = spawnSync(SANDBOX_EXEC, ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "ignore" });
  return probe.status === 0;
}

// Cached so the probe runs once per process.
let available: boolean | undefined;
export function sandboxWorks(): boolean {
  if (available === undefined) available = sandboxAvailable();
  return available;
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function quote(p: string): string {
  return `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** The port to deny; a default port follows the scheme, and a bad URL denies nothing. */
function trajectDbPort(url: string | undefined): number | undefined {
  if (url === undefined) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.port !== "") return Number(parsed.port);
    return parsed.protocol === "https:" ? 443 : parsed.protocol === "http:" ? 80 : undefined;
  } catch {
    return undefined;
  }
}

function nodeInstallRoot(): string {
  // /nvm/.../bin/node -> the nvm install root, which may sit inside the home folder.
  return path.dirname(path.dirname(realOrSelf(process.execPath)));
}

export function buildProfile(
  cwd: string,
  tempDir: string,
  readable: string[],
  allowGit = false,
  trajectDbUrl: string | undefined = envValue(process.env, "TRAJECTDB_URL"),
): string {
  const home = realOrSelf(os.homedir());
  const project = realOrSelf(path.resolve(import.meta.dirname, ".."));
  const readPaths = new Set<string>([realOrSelf(cwd), realOrSelf(tempDir), nodeInstallRoot()]);
  for (const r of readable) readPaths.add(realOrSelf(r));

  // The last matching rule wins, so allow rules come after the broad denials.
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(allow network* (remote ip \"localhost:*\"))",
    "(allow network* (local ip \"localhost:*\"))",
    "(deny file-write*)",
    `(allow file-write* (subpath ${quote(realOrSelf(cwd))}))`,
  ];
  // TrajectDB holds the hidden-test results without a password, so sandboxed code must
  // not reach it; this deny comes after the localhost allows, so it wins.
  const dbPort = trajectDbPort(trajectDbUrl);
  if (dbPort !== undefined) {
    lines.push(`(deny network* (remote ip "*:${dbPort}"))`, `(deny network* (local ip "*:${dbPort}"))`);
  }
  // Only Repro Crew's own git commands may touch the history the checks compare against.
  if (!allowGit) lines.push(`(deny file-write* (subpath ${quote(path.join(realOrSelf(cwd), ".git"))}))`);
  lines.push(
    `(allow file-write* (subpath ${quote(realOrSelf(tempDir))}))`,
    "(allow file-write* (subpath \"/dev\"))",
    `(deny file-read* (subpath ${quote(home)}))`,
    `(deny file-read* (subpath ${quote(project)}))`,
    "(allow file-read-metadata)",
  );
  for (const p of readPaths) lines.push(`(allow file-read* (subpath ${quote(p)}))`);
  return lines.join("\n");
}

export async function runCommand(cmd: string[], options: RunOptions): Promise<CommandResult> {
  const { cwd } = options;
  const timeoutMs = options.timeoutMs ?? 120000;
  const tempDir = realOrSelf(options.tempDir ?? mkdtempSync(path.join(os.tmpdir(), "repro-crew-")));
  const home = path.join(tempDir, "home");
  const tmp = path.join(tempDir, "tmp");
  for (const dir of [tempDir, home, tmp]) mkdirSync(dir, { recursive: true });
  const readable = options.readable ?? [];

  const env: NodeJS.ProcessEnv = {
    PATH: [path.join(cwd, "node_modules", ".bin"), path.dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    HOME: home,
    TMPDIR: tmp,
    NO_COLOR: "1",
    CI: "1",
    BABEL_DISABLE_CACHE: "1",
    // The user's git config and hooks must never be read; identity is set per command.
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };

  const sandboxed = !options.network;
  if (sandboxed && !sandboxWorks()) {
    if (process.env.REPRO_ALLOW_UNSANDBOXED !== "1") {
      throw new Error(
        "sandbox-exec is not available; refusing to run commands unsandboxed (set REPRO_ALLOW_UNSANDBOXED=1 to override)",
      );
    }
  }

  const [file, ...args] =
    sandboxed && sandboxWorks()
      ? [SANDBOX_EXEC, "-p", buildProfile(cwd, tempDir, readable, options.allowGit === true), "--", ...cmd]
      : cmd;
  if (!file) throw new Error("empty command");

  let stdout = "";
  let stderr = "";
  let capped = false;
  let timedOut = false;
  let killed = false;

  const child = spawn(file, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });

  const killGroup = () => {
    if (killed) return;
    killed = true;
    try {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  };

  // Each stream is capped on its own at 50 MB; past that the run is killed.
  // Chunks are collected as Buffers and decoded once, so a multi-byte character split
  // across two chunks is not corrupted.
  const collector = () => {
    const chunks: Buffer[] = [];
    let captured = 0;
    const take = (chunk: Buffer) => {
      if (captured >= CAPTURE_LIMIT) {
        capped = true;
        killGroup();
        return;
      }
      const room = CAPTURE_LIMIT - captured;
      const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
      captured += slice.length;
      chunks.push(slice);
      if (chunk.length > room) {
        capped = true;
        killGroup();
      }
    };
    return { take, text: () => Buffer.concat(chunks).toString("utf8") };
  };
  const out = collector();
  const err = collector();
  child.stdout.on("data", out.take);
  child.stderr.on("data", err.take);

  const timer = setTimeout(() => {
    timedOut = true;
    killGroup();
  }, timeoutMs);
  timer.unref?.();

  const exitCode = await new Promise<number>((resolve) => {
    let code: number | undefined;
    child.on("error", (error) => {
      err.take(Buffer.from(error.message + "\n"));
      resolve(-1);
    });
    // A background process may hold the output open after the command exits; kill the
    // group on exit so the wait for "close" cannot hang until the timeout.
    child.on("exit", (status, signal) => {
      code = status ?? (signal ? -1 : 0);
      killGroup();
    });
    child.on("close", () => {
      resolve(code ?? -1);
    });
  });
  clearTimeout(timer);
  // The leader may be gone while descendants linger; kill the group regardless.
  killGroup();
  if (options.tempDir === undefined) {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }

  const result: CommandResult = {
    exitCode: timedOut || capped ? (timedOut ? 124 : 125) : exitCode,
    timedOut,
    stdout: out.text(),
    stderr: err.text(),
  };
  return result;
}
