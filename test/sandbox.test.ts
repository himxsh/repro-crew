import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildProfile, runCommand } from "../src/sandbox.ts";
import { makeWorkDir, PROJECT } from "./helpers.ts";

test("the child environment is built from scratch and holds no parent secrets", async () => {
  process.env.SIE_API_KEY = "sk-parent-secret";
  const cwd = makeWorkDir("env");
  const result = await runCommand(["node", "-e", "console.log(JSON.stringify(process.env))"], { cwd });
  assert.equal(result.stderr, "");
  const env = JSON.parse(result.stdout) as Record<string, string>;
  assert.equal(env.SIE_API_KEY, undefined);
  assert.equal(env.REPRO_ALLOW_UNSANDBOXED, undefined);
  assert.equal(env.NO_COLOR, "1");
  assert.equal(env.CI, "1");
  assert.equal(env.BABEL_DISABLE_CACHE, "1");
  assert.equal(env.PATH?.split(":")[0], path.join(cwd, "node_modules", ".bin"));
  assert.ok(env.TMPDIR);
  assert.notEqual(env.TMPDIR, env.HOME);
  assert.notEqual(env.HOME, process.env.HOME);
  assert.deepEqual(
    Object.keys(env)
      .filter((key) => key !== "__CF_USER_TEXT_ENCODING") // added by macOS itself
      .sort(),
    ["BABEL_DISABLE_CACHE", "CI", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "HOME", "NO_COLOR", "PATH", "TMPDIR"],
  );
});

test("the private temp folder is removed afterwards", async () => {
  const cwd = makeWorkDir("temp");
  const result = await runCommand(["node", "-e", "console.log(process.env.HOME)"], { cwd });
  const home = result.stdout.trim();
  assert.equal(existsSync(home), false);
});

test("the profile denies the network and the user's home, then re-allows the workspace", () => {
  const cwd = makeWorkDir("profile");
  const profile = buildProfile(cwd, "/tmp/repro-temp", []);
  assert.match(profile, /\(deny network\*\)/);
  assert.match(profile, /\(allow network\* \(remote ip "localhost:\*"\)\)/);
  assert.match(profile, /\(allow network\* \(local ip "localhost:\*"\)\)/);
  assert.match(profile, /\(deny file-write\*\)/);
  assert.ok(profile.includes(`(allow file-read* (subpath "${cwd}"))`));
  assert.ok(profile.includes("(allow file-read-metadata)"));
  assert.ok(profile.indexOf("(deny file-read*") < profile.indexOf("(allow file-read-metadata)"));
  assert.match(profile, /\(deny file-write\* \(subpath ".*\/\.git"\)\)/);
  assert.match(profile, /\.git"\)\)\n\(allow file-write\* \(subpath ".*repro-temp/);
});

test("a timeout kills grandchildren too", async () => {
  const cwd = makeWorkDir("timeout");
  const script = `
    const { spawn } = require("node:child_process");
    spawn(process.execPath, ["-e", "setTimeout(() => require('node:fs').writeFileSync('survivor', 'x'), 1200)"], { stdio: "ignore" });
    setInterval(() => {}, 1000);
  `;
  const started = Date.now();
  const result = await runCommand(["node", "-e", script], { cwd, timeoutMs: 400 });
  assert.equal(result.timedOut, true);
  assert.notEqual(result.exitCode, 0);
  assert.ok(Date.now() - started < 5000);
  await new Promise((resolve) => setTimeout(resolve, 2000));
  assert.equal(existsSync(path.join(cwd, "survivor")), false);
});

test("a command that is not found fails cleanly", async () => {
  const cwd = makeWorkDir("missing");
  const result = await runCommand(["definitely-not-a-command"], { cwd });
  // Under the real sandbox, sandbox-exec itself starts and then exits non-zero.
  assert.notEqual(result.exitCode, 0);
  assert.notEqual(result.stderr.trim(), "");
  assert.match(result.stderr, /ENOENT|not found|No such file/i);
});

test("multi-byte characters split across chunks are not corrupted", async () => {
  const cwd = makeWorkDir("utf8");
  // Writes 3 MB of é in odd-sized chunks, so most chunk edges split a character.
  const script = `
    const text = "é".repeat(1500000);
    const bytes = Buffer.from(text, "utf8");
    const chunk = 8193;
    let at = 0;
    const write = () => {
      while (at < bytes.length) {
        const ok = process.stdout.write(bytes.subarray(at, at + chunk));
        at += chunk;
        if (!ok) return process.stdout.once("drain", write);
      }
    };
    write();
  `;
  const result = await runCommand(["node", "-e", script], { cwd });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout.length, 1500000);
  assert.equal(result.stdout, "é".repeat(1500000));
});

test("a background process holding the output open does not cause a timeout", async () => {
  const cwd = makeWorkDir("linger");
  const script = `
    const { spawn } = require("node:child_process");
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "inherit"] });
    process.exit(0);
  `;
  const started = Date.now();
  const result = await runCommand(["node", "-e", script], { cwd, timeoutMs: 20000 });
  assert.equal(result.timedOut, false);
  assert.equal(result.exitCode, 0);
  assert.ok(Date.now() - started < 10000);
});

test("real sandbox: network and project reads are blocked", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const probe = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], {
    stdio: "ignore",
  });
  if (probe.status !== 0) {
    t.skip("sandbox-exec cannot run here");
    return;
  }
  delete process.env.REPRO_ALLOW_UNSANDBOXED;
  const cwd = makeWorkDir("sandbox");
  try {
    // Network access is denied, so the fetch rejects.
    const net = await runCommand(
      ["node", "-e", "fetch('https://example.com').then(() => process.exit(0), () => process.exit(7))"],
      { cwd },
    );
    assert.equal(net.exitCode, 7, net.stderr);

    // Reading the project folder (outside the workspace) is denied.
    const secret = path.join(PROJECT, "package.json");
    const read = await runCommand(["node", "-e", `require('node:fs').readFileSync(${JSON.stringify(secret)})`], { cwd });
    assert.notEqual(read.exitCode, 0);
    assert.match(read.stderr, /EPERM|EACCES|operation not permitted/i);

    // Writing inside the workspace is allowed.
    const write = await runCommand(["node", "-e", "require('node:fs').writeFileSync('ok.txt', 'x')"], { cwd });
    assert.equal(write.exitCode, 0, write.stderr);
  } finally {
    process.env.REPRO_ALLOW_UNSANDBOXED = "1";
  }
});

test("the sandbox profile denies the TrajectDB port after the localhost allows", () => {
  const cwd = makeWorkDir("traject-profile");
  const profile = buildProfile(cwd, "/tmp/repro-temp", [], false, "http://127.0.0.1:4318/path");
  const remote = profile.indexOf('(allow network* (remote ip "localhost:*"))');
  const local = profile.indexOf('(allow network* (local ip "localhost:*"))');
  const deny = profile.indexOf('(deny network* (remote ip "*:4318"))');
  assert.ok(deny > remote && deny > local);
  assert.match(profile, /\(deny network\* \(local ip "\*:4318"\)\)/);
  // A default port comes from the scheme.
  assert.match(buildProfile(cwd, "/tmp/repro-temp", [], false, "https://db.example"), /\(deny network\* \(remote ip "\*:443"\)\)/);
  assert.equal(buildProfile(cwd, "/tmp/repro-temp", [], false, "http://db.example").includes("*:80"), true);
  assert.equal(buildProfile(cwd, "/tmp/repro-temp", [], false, undefined).includes("deny network* (remote ip \"*:"), false);
});

test("the sandboxed environment does not carry TRAJECTDB_URL", async (t) => {
  process.env.TRAJECTDB_URL = "http://127.0.0.1:4318";
  try {
    const cwd = makeWorkDir("traject-env");
    const result = await runCommand(["node", "-e", "console.log(JSON.stringify(process.env))"], { cwd });
    if (result.exitCode !== 0 && !process.env.REPRO_ALLOW_UNSANDBOXED) {
      t.skip("sandbox-exec cannot run here");
      return;
    }
    const env = JSON.parse(result.stdout) as Record<string, string>;
    assert.equal(env.TRAJECTDB_URL, undefined);
  } finally {
    delete process.env.TRAJECTDB_URL;
  }
});
