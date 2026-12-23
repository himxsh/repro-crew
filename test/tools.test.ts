import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test, { before } from "node:test";
import { loadTarget } from "../src/target.ts";
import { createTools } from "../src/tools.ts";
import { freshWorkspace, prepareBase } from "../src/workspace.ts";
import type { Base, Target, Workspace } from "../src/types.ts";
import { GOOD_TEST, makeWorkDir, writeTinyTarget } from "./helpers.ts";

const baseWork = makeWorkDir("tools-base");
let target: Target;
let base: Base;
let ws: Workspace;

before(async () => {
  target = loadTarget(writeTinyTarget(baseWork)).target;
  base = await prepareBase(target, baseWork);
  ws = await freshWorkspace(base, path.join(baseWork, "ws"));
  // A symlink that leads outside the workspace.
  const outside = path.join(baseWork, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(outside, "secret.txt"), "secret\n");
  symlinkSync(outside, path.join(ws.dir, "escape"), "dir");
  await import("../src/workspace.ts").then((m) => m.commitAll(ws));
});

function toolsFor(_name: string) {
  return createTools({ ws, target });
}

/** A separate workspace, for tests that change files. */
async function freshTools(name: string) {
  const dir = await freshWorkspace(base, path.join(baseWork, `ws-${name}`));
  return createTools({ ws: dir, target });
}

test("list_files lists tracked files with a folder filter", async () => {
  const tools = toolsFor("read");
  const all = await tools.run("list_files", {});
  assert.match(all.content, /lib\/index\.js/);
  const lib = await tools.run("list_files", { dir: "lib" });
  assert.equal(lib.content, "lib/index.js");
});

test("read_file numbers lines and honours offset and limit", async () => {
  const tools = toolsFor("read");
  const read = await tools.run("read_file", { path: "lib/index.js", offset: 2, limit: 2 });
  assert.match(read.content, /^2\t/);
  assert.doesNotMatch(read.content, /^1\t/);
});

test("search finds fixed strings only", async () => {
  const tools = toolsFor("read");
  const found = await tools.run("search", { text: "indexOf(tag) > 0" });
  assert.match(found.content, /lib\/index\.js:11:/);
  const regex = await tools.run("search", { text: "indexOf(tag) . 0" });
  assert.equal(regex.content, "(no matches)");
});

test("paths outside the workspace, .git and node_modules are refused", async () => {
  const tools = toolsFor("read");
  for (const bad of ["../outside/secret.txt", ".git/config", "node_modules/mocha/package.json"]) {
    const result = await tools.run("read_file", { path: bad });
    assert.match(result.content, /^Error: /, bad);
    assert.doesNotMatch(result.content, /secret\n/, bad);
  }
});

test("a symlink that leads outside is refused", async () => {
  const tools = toolsFor("read");
  const result = await tools.run("read_file", { path: "escape/secret.txt" });
  assert.match(result.content, /^Error: /);
  assert.doesNotMatch(result.content, /secret\n/);
  const search = await tools.run("search", { text: "secret", dir: "escape" });
  assert.match(search.content, /^Error: /);
});

test("writes outside the allowed paths are refused", async () => {
  const tools = await freshTools("outside");
  const outside = await tools.run("write_file", { path: "README.md", content: "x" });
  assert.match(outside.content, /^Error: /);
  const escape = await tools.run("write_file", { path: "escape/secret.txt", content: "x" });
  assert.match(escape.content, /^Error: /);
  const test = await tools.run("edit_file", { path: "test/math.test.js", old: "a", new: "b" });
  assert.match(test.content, /^Error: /);
});

test("edit_file needs exactly one occurrence and inserts $& literally", async () => {
  const tools = await freshTools("edit");
  const twice = await tools.run("edit_file", { path: "lib/index.js", old: "export", new: "x" });
  assert.match(twice.content, /more than once/);
  const missing = await tools.run("edit_file", { path: "lib/index.js", old: "no such text", new: "x" });
  assert.match(missing.content, /does not occur/);
  const literal = await tools.run("edit_file", { path: "lib/index.js", old: "indexOf(tag) > 0", new: "$& >= 0" });
  assert.equal(literal.content, "Edited lib/index.js.");
  const read = await tools.run("read_file", { path: "lib/index.js" });
  assert.match(read.content, /\$& >= 0/);
});

test("write_test writes the target test file and run_test reports the failure", async () => {
  const tools = await freshTools("repro");
  const early = await tools.run("submit_reproduction", { quote: "q", wrongValue: "false", wrongKind: "value" });
  assert.match(early.content, /write_test/);
  const write = await tools.run("write_test", { content: GOOD_TEST });
  assert.equal(write.content, `Wrote ${target.testFile}. Run run_test to see it fail.`);
  const run = await tools.run("run_test", {});
  assert.match(run.content, /^failed: 0 passes, 0 pending, 1 failures/);
  assert.match(run.content, /actual: false/);
  assert.match(run.content, /expected: true/);
  assert.ok(run.content.length <= 4000);
  const done = await tools.run("submit_reproduction", { quote: "a long quote here", wrongValue: "false", wrongKind: "value" });
  assert.deepEqual(done.done, { quote: "a long quote here", wrongValue: "false", wrongKind: "value" });
});

test("bad finishing arguments return an error to the model", async () => {
  const tools = toolsFor("fix");
  assert.match((await tools.run("submit_triage", { isBug: "yes" })).content, /^Error: /);
  assert.match((await tools.run("submit_fix", { summary: "" })).content, /^Error: /);
  assert.match((await tools.run("submit_fix", { summary: "ok" })).content, /No file changed/);
  assert.match((await tools.run("no_such_tool", {})).content, /^Unknown tool/);
  assert.match((await tools.run("read_file", "nope")).content, /JSON object/);
});
