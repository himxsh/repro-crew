import assert from "node:assert/strict";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadTarget } from "../src/target.ts";
import { changedFiles, commitAll, freshWorkspace, makePatch, patchFiles, prepareBase } from "../src/workspace.ts";
import { makeWorkDir, writeTinyTarget } from "./helpers.ts";

async function tiny() {
  const work = makeWorkDir("patch-files");
  const { target } = loadTarget(writeTinyTarget(work));
  const base = await prepareBase(target, work);
  return { base, ws: await freshWorkspace(base, path.join(work, "ws")) };
}

test("patchFiles reads headers, new files, deletions and renames", async () => {
  const { ws } = await tiny();
  writeFileSync(path.join(ws.dir, "lib/a b.js"), "export const one = 1;\n");
  writeFileSync(path.join(ws.dir, "lib/gone.js"), "export const gone = 1;\n");
  await commitAll(ws);
  renameSync(path.join(ws.dir, "lib/a b.js"), path.join(ws.dir, "lib/old.js"));
  rmSync(path.join(ws.dir, "lib/gone.js"));
  writeFileSync(path.join(ws.dir, "lib/new.js"), "export const two = 2;\n");
  assert.deepEqual(await patchFiles(ws, await makePatch(ws)), ["lib/a b.js", "lib/gone.js", "lib/new.js", "lib/old.js"]);
});

test("patchFiles ignores prose that looks like a header", async () => {
  const { ws } = await tiny();
  assert.deepEqual(await patchFiles(ws, "--- src/x.js\n+++ src/x.js\n"), []);
});

test("patchFiles reports both names of a rename and a non-ASCII source file", async () => {
  const { ws } = await tiny();
  writeFileSync(path.join(ws.dir, "lib/a b.js"), "export const one = 1;\n");
  await commitAll(ws);
  renameSync(path.join(ws.dir, "lib/a b.js"), path.join(ws.dir, "lib/c d.js"));
  mkdirSync(path.join(ws.dir, "src"), { recursive: true });
  writeFileSync(path.join(ws.dir, "src/é b.js"), "export const two = 2;\n");
  assert.deepEqual(await patchFiles(ws, await makePatch(ws)), ["lib/a b.js", "lib/c d.js", "src/é b.js"]);
});

test("patchFiles sees a git-ignored file that changedFiles cannot", async () => {
  const { ws } = await tiny();
  writeFileSync(path.join(ws.dir, ".gitignore"), "secret.log\n");
  await commitAll(ws);
  const patch = [
    "diff --git a/secret.log b/secret.log",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/secret.log",
    "@@ -0,0 +1 @@",
    "+leaked",
    "",
  ].join("\n");
  assert.deepEqual(await changedFiles(ws), []);
  assert.deepEqual(await patchFiles(ws, patch), ["secret.log"]);
});
