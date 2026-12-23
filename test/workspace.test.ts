import assert from "node:assert/strict";
import { cpSync, existsSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadTarget } from "../src/target.ts";
import { applyPatch, changedFiles, commitAll, freshWorkspace, hashPlan, makePatch, prepareBase } from "../src/workspace.ts";
import { FIXTURE, makeWorkDir, writeTinyTarget } from "./helpers.ts";

test("prepareBase reuses a base.json with the same key", async () => {
  const work = makeWorkDir("base-reuse");
  const { target } = loadTarget(writeTinyTarget(work));
  const first = await prepareBase(target, work);
  assert.equal(first.suitePasses, 3);
  assert.equal(first.key, hashPlan(target));
  const second = await prepareBase(target, work);
  assert.deepEqual(second, first);
});

test("prepareBase rebuilds a half-made folder and saves base.json last", async () => {
  const work = makeWorkDir("base-bad");
  const { target } = loadTarget(writeTinyTarget(work));
  writeFileSync(path.join(work, "base.json"), "not json");
  const base = await prepareBase(target, work);
  assert.ok(existsSync(path.join(work, "base", target.id, "tree", "lib/index.js")));
  const meta = JSON.parse(readFileSync(path.join(work, "base", target.id, "base.json"), "utf8"));
  assert.equal(meta.key, base.key);
  assert.equal(meta.suitePasses, 3);
});

test("prepareBase throws when the base suite does not pass", async () => {
  const work = makeWorkDir("base-failing");
  const { target } = loadTarget(writeTinyTarget(work));
  const failing = { ...target, id: "tiny-failing", runSuite: ["mocha", "--reporter", "json", "test/nope.test.js"] };
  await assert.rejects(() => prepareBase(failing, work), /base suite does not pass/);
  assert.equal(existsSync(path.join(work, "base", failing.id, "base.json")), false);
});

test("a fresh workspace has no git history from the base and ignores node_modules", async () => {
  const work = makeWorkDir("ws");
  const { target } = loadTarget(writeTinyTarget(work));
  const base = await prepareBase(target, work);
  const ws = await freshWorkspace(base, path.join(work, "fresh"));
  assert.equal(existsSync(path.join(ws.dir, ".git")), true);
  assert.equal(readFileSync(path.join(ws.dir, ".git/info/exclude"), "utf8"), "/node_modules\n");
  assert.deepEqual(await changedFiles(ws), []);
});

test("copies keep relative symlinks relative instead of pointing into the source", async () => {
  const work = makeWorkDir("links");
  const source = path.join(work, "source");
  cpSync(FIXTURE, source, { recursive: true });
  symlinkSync("lib/index.js", path.join(source, "alias.js"));
  const { target } = loadTarget(writeTinyTarget(work, { source }));
  const base = await prepareBase(target, work);
  assert.equal(readlinkSync(path.join(base.tree, "alias.js")), "lib/index.js");
  const ws = await freshWorkspace(base, path.join(work, "links-ws"));
  assert.equal(readlinkSync(path.join(ws.dir, "alias.js")), "lib/index.js");
});

test("git helpers handle names with spaces, deletions and renames", async () => {
  const work = makeWorkDir("names");
  const { target } = loadTarget(writeTinyTarget(work));
  const base = await prepareBase(target, work);
  const ws = await freshWorkspace(base, path.join(work, "spaces"));

  writeFileSync(path.join(ws.dir, "lib/a b.js"), "export const one = 1;\n");
  writeFileSync(path.join(ws.dir, "lib/deleted.js"), "export const gone = 1;\n");
  await commitAll(ws);

  rmSync(path.join(ws.dir, "lib/deleted.js"));
  renameSync(path.join(ws.dir, "lib/a b.js"), path.join(ws.dir, "lib/c d.js"));
  writeFileSync(path.join(ws.dir, "lib/e f.js"), "export const two = 2;\n");

  const files = await changedFiles(ws);
  assert.deepEqual(files, ["lib/a b.js", "lib/c d.js", "lib/deleted.js", "lib/e f.js"]);

  const patch = await makePatch(ws);
  assert.match(patch, /a\/lib\/a b\.js/);
  assert.match(patch, /lib\/e f\.js/);

  await commitAll(ws);
  const target2 = await freshWorkspace(base, path.join(work, "spaces-apply"));
  writeFileSync(path.join(target2.dir, "lib/a b.js"), "export const one = 1;\n");
  writeFileSync(path.join(target2.dir, "lib/deleted.js"), "export const gone = 1;\n");
  await commitAll(target2);
  await applyPatch(target2, patch);
  assert.equal(existsSync(path.join(target2.dir, "lib/deleted.js")), false);
  assert.equal(readFileSync(path.join(target2.dir, "lib/c d.js"), "utf8"), "export const one = 1;\n");
  assert.equal(readFileSync(path.join(target2.dir, "lib/e f.js"), "utf8"), "export const two = 2;\n");
});

test("makePatch includes new files and applyPatch restores them", async () => {
  const work = makeWorkDir("patch");
  const { target } = loadTarget(writeTinyTarget(work));
  const base = await prepareBase(target, work);
  const ws = await freshWorkspace(base, path.join(work, "patch-src"));
  writeFileSync(path.join(ws.dir, "lib/new.js"), "export const three = 3;\n");
  const patch = await makePatch(ws);
  assert.match(patch, /new file mode/);

  const other = await freshWorkspace(base, path.join(work, "patch-dst"));
  await applyPatch(other, patch);
  assert.equal(readFileSync(path.join(other.dir, "lib/new.js"), "utf8"), "export const three = 3;\n");
  assert.deepEqual(await changedFiles(other), ["lib/new.js"]);
});

test("applyPatch reports a patch it cannot apply", async () => {
  const work = makeWorkDir("patch-bad");
  const { target } = loadTarget(writeTinyTarget(work));
  const base = await prepareBase(target, work);
  const ws = await freshWorkspace(base, path.join(work, "patch-bad-ws"));
  await assert.rejects(() => applyPatch(ws, "this is not a patch\n"), /git apply failed/);
});
