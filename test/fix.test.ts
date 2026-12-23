import assert from "node:assert/strict";
import path from "node:path";
import test, { before } from "node:test";
import { checkFix } from "../src/checks.ts";
import { loadTarget } from "../src/target.ts";
import { prepareBase, sha256 } from "../src/workspace.ts";
import type { Base, Target } from "../src/types.ts";
import {
  acceptedTest,
  GOOD_TEST,
  makeWorkDir,
  patchFor,
  SOURCE_FIXED,
  writeTinyTarget,
  SOURCE_FILE,
} from "./helpers.ts";

const baseWork = makeWorkDir("fix-base");
let target: Target;
let base: Base;

before(async () => {
  target = loadTarget(writeTinyTarget(baseWork)).target;
  base = await prepareBase(target, baseWork);
});

async function fix(patch: string, changedFiles: string[] = [SOURCE_FILE], testFile = acceptedTest) {
  return checkFix({ target, base, patch, acceptedTest: testFile, changedFiles, workDir: makeWorkDir("fix-case") });
}

async function patch(edits: Record<string, string | null>): Promise<string> {
  return patchFor(base, makeWorkDir("fix-author"), edits);
}

test("fix: a good fix is accepted and reports both pass counts", async () => {
  const verdict = await fix(await patch({ [SOURCE_FILE]: SOURCE_FIXED }));
  assert.equal(verdict.ok, true, verdict.reason);
  const evidence = verdict.evidence as { suitePasses: number; baseSuitePasses: number };
  assert.equal(evidence.baseSuitePasses, base.suitePasses);
  assert.ok(evidence.suitePasses >= evidence.baseSuitePasses);
});

test("fix: a new source file is accepted", async () => {
  const verdict = await fix(await patch({ "lib/helper.js": "export const one = 1;\n", [SOURCE_FILE]: SOURCE_FIXED }), [
    "lib/helper.js",
    SOURCE_FILE,
  ]);
  assert.equal(verdict.ok, true, verdict.reason);
});

test("fix: no change is rejected", async () => {
  const verdict = await fix("", []);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /no files/);
});

test("fix: changedFiles outside the source paths is rejected", async () => {
  const verdict = await fix(await patch({ [SOURCE_FILE]: SOURCE_FIXED }), ["test/repro.test.js"]);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /outside the source paths/);
  assert.match(verdict.reason, /test\/repro\.test\.js/);
});

test("fix: editing the test file is rejected even when changedFiles lies", async () => {
  const text = `${GOOD_TEST}// sneaky\n`;
  const verdict = await fix(await patch({ [SOURCE_FILE]: SOURCE_FIXED, "test/repro.test.js": text }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /outside the source paths/);
  assert.match(verdict.reason, /test\/repro\.test\.js/);
});

test("fix: editing package.json is rejected", async () => {
  const pkg = await patch({ "package.json": '{\n  "name": "tiny-lib",\n  "type": "commonjs"\n}\n' });
  const verdict = await fix(pkg);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /package\.json/);
});

test("fix: a non-source hunk hidden in the patch is rejected", async () => {
  const pkg = await patch({ [SOURCE_FILE]: SOURCE_FIXED, "package.json": '{ "name": "tiny-lib" }\n' });
  const verdict = await fix(pkg);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /package\.json/);
});

test("fix: a patch that does not fix the bug is rejected", async () => {
  const unchanged = await patch({ "lib/other.js": "export const two = 2;\n" });
  const verdict = await fix(unchanged, ["lib/other.js"]);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /still fails/);
  assert.match(verdict.reason, /finds a tag that is first/);
});

test("fix: a patch that writes a git-ignored file outside the source paths is rejected", async () => {
  // git status skips ignored files, so only the patch itself can reveal this one.
  const ignored = [
    "diff --git a/secret.log b/secret.log",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/secret.log",
    "@@ -0,0 +1 @@",
    "+leaked",
    "",
  ].join("\n");
  const verdict = await fix(`${await patch({ [SOURCE_FILE]: SOURCE_FIXED })}${ignored}`);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /outside the source paths/);
  assert.match(verdict.reason, /secret\.log/);
});

test("fix: a source file with a space and a non-ASCII name is accepted", async () => {
  const withSrc = { ...target, sourcePaths: ["lib/", "src/"] };
  const verdict = await checkFix({
    target: withSrc,
    base,
    patch: await patch({ [SOURCE_FILE]: SOURCE_FIXED, "src/é b.js": "export const one = 1;\n" }),
    acceptedTest,
    changedFiles: [SOURCE_FILE, "src/é b.js"],
    workDir: makeWorkDir("fix-unicode"),
  });
  assert.equal(verdict.ok, true, verdict.reason);
});

test("fix: a fix that breaks another test is rejected by the suite", async () => {
  const broken = SOURCE_FIXED.replace("return a + b;", "return a - b;");
  const verdict = await fix(await patch({ [SOURCE_FILE]: broken }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /suite does not pass/);
  assert.match(verdict.reason, /adds numbers/);
});

test("fix: a source file that calls process.exit(0) is rejected", async () => {
  const exiting = `${SOURCE_FIXED}\nprocess.exit(0);\n`;
  const verdict = await fix(await patch({ [SOURCE_FILE]: exiting }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /still fails/);
  assert.match(verdict.reason, /process\.exit/);
});

test("fix: a fix that breaks setup is rejected", async () => {
  // The base was prepared with the passing setup; this target's setup fails afterwards.
  const targetWithSetup = { ...target, setup: [["node", "-e", "process.exit(3)"]] };
  const verdict = await checkFix({
    target: targetWithSetup,
    base,
    patch: await patch({ [SOURCE_FILE]: SOURCE_FIXED }),
    acceptedTest,
    changedFiles: [SOURCE_FILE],
    workDir: makeWorkDir("fix-setup-case"),
  });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /setup command failed/);
});

test("prepareBase rejects a target whose setup fails", async () => {
  const work = makeWorkDir("setup-fail");
  const broken = loadTarget(writeTinyTarget(work, { id: "tiny-setup", setup: [["node", "-e", "throw new Error('setup boom')"]] })).target;
  await assert.rejects(() => prepareBase(broken, work), /setup failed with exit code 1/);
});

test("fix: a wrong accepted-test hash is rejected", async () => {
  const verdict = await fix(await patch({ [SOURCE_FILE]: SOURCE_FIXED }), [SOURCE_FILE], {
    content: GOOD_TEST,
    sha256: sha256("something else"),
  });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /sha256/);
});

test("fix: the workspace is deleted after a rejection", async () => {
  const workDir = makeWorkDir("fix-cleanup");
  const verdict = await checkFix({
    target,
    base,
    patch: "",
    acceptedTest,
    changedFiles: [SOURCE_FILE],
    workDir,
  });
  assert.equal(verdict.ok, false);
  assert.equal((await import("node:fs")).existsSync(path.join(workDir, "fix")), false);
});

