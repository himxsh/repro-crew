import assert from "node:assert/strict";
import test, { before } from "node:test";
import { checkFix, checkReproduction } from "../src/checks.ts";
import { loadTarget } from "../src/target.ts";
import { prepareBase, sha256 } from "../src/workspace.ts";
import type { Base, Target } from "../src/types.ts";
import {
  acceptedTest,
  FIXTURE,
  GOOD_QUOTE,
  GOOD_TEST,
  installedCopyInstall,
  makeWorkDir,
  patchFor,
  SOURCE_FILE,
  SOURCE_FIXED,
  writeTinyTarget,
} from "./helpers.ts";

// A tiny-lib whose install puts a fixed copy of tiny-lib in the tree's own node_modules,
// the way a library ships its tools in a newer, already fixed version.
const baseWork = makeWorkDir("installed-base");
let target: Target;
let report: string;
let base: Base;

before(async () => {
  target = loadTarget(writeTinyTarget(baseWork, { install: installedCopyInstall(baseWork, SOURCE_FIXED) })).target;
  report = loadTarget(writeTinyTarget(baseWork, { install: installedCopyInstall(baseWork, SOURCE_FIXED) })).report;
  base = await prepareBase(target, baseWork);
});

function proposal(content: string) {
  return { content, quote: GOOD_QUOTE, wrongValue: "false", wrongKind: "value" as const };
}

async function repro(content: string) {
  return checkReproduction({
    target,
    report,
    base,
    proposal: proposal(content),
    changedFiles: [target.testFile],
    workDir: makeWorkDir("installed-repro"),
  });
}

async function fix(patch: string) {
  return checkFix({ target, base, patch, acceptedTest, changedFiles: [SOURCE_FILE], workDir: makeWorkDir("installed-fix") });
}

test("installed copy: a test importing the installed copy by name is refused before it runs", async () => {
  for (const specifier of ["tiny-lib", "tiny-lib/lib/index.js"]) {
    const content = `import { hasTag } from "${specifier}";\n\n${GOOD_TEST.split("\n").slice(2).join("\n")}`;
    const verdict = await repro(content);
    assert.equal(verdict.ok, false, specifier);
    assert.match(verdict.reason, /relative path/, specifier);
    assert.match(verdict.reason, /tiny-lib/, specifier);
  }
});

test("installed copy: a test requiring it or naming a node_modules path is refused", async () => {
  for (const line of [
    'const { hasTag } = require("tiny-lib");',
    "const { hasTag } = require('./node_modules/tiny-lib/index.js');",
    'const { hasTag } = await import("tiny-lib");',
    'const { hasTag } = createRequire(import.meta.url)("tiny-lib");',
    'const name = "tiny-lib";',
    // Stray quotes before the import must not hide it.
    `const re = /'/; const { hasTag } = require('tiny-lib');`,
    '// it\'s ` fine\nconst { hasTag } = require("tiny-lib");',
  ]) {
    const verdict = await repro(`${line}\n${GOOD_TEST}`);
    assert.equal(verdict.ok, false, line);
    assert.match(verdict.reason, /relative path/, line);
  }
});

test("installed copy: a test imported from a relative file of the same name is accepted", async () => {
  const content = `import assert from "node:assert";
import { hasTag } from "../lib/index.js";
import { helper } from "./tiny-lib.js";

describe("repro", () => {
  it("finds a tag that is first", () => {
    assert.equal(helper, "relative");
    assert.strictEqual(hasTag(["a", "b"], "a"), true);
  });
});
`;
  const verdict = await repro(content);
  assert.equal(verdict.ok, true, verdict.reason);
});

test("installed copy: a comment or ordinary text with the name is accepted", async () => {
  const content = `// tiny-lib returns false for the first tag; see tiny-lib's docs.
import assert from "node:assert";
import { hasTag } from "../lib/index.js";

const message = "not a tiny-lib version";

describe("repro", () => {
  it("finds a tag that is first", () => {
    assert.strictEqual(hasTag(["a", "b"], "a"), true, message);
  });
});
`;
  const verdict = await repro(content);
  assert.equal(verdict.ok, true, verdict.reason);
});

test("installed copy: a fix that re-exports the installed copy is refused", async () => {
  for (const source of [
    `export * from "tiny-lib";\n`,
    `export { hasTag } from "tiny-lib/lib/index.js";\n`,
    `export { hasTag } from "./node_modules/tiny-lib/index.js";\n`,
    `module.exports = require("tiny-lib");\n`,
  ]) {
    const verdict = await fix(await patchFor(base, makeWorkDir("installed-author"), { [SOURCE_FILE]: source }));
    assert.equal(verdict.ok, false, source);
    assert.match(verdict.reason, /relative path/, source);
  }
});

test("installed copy: an unchanged line with the name is not blamed on the fix", async () => {
  // lib/index.js already holds the string "tiny-lib", but no line of the patch adds it.
  assert.match((await import("node:fs")).readFileSync(`${FIXTURE}/${SOURCE_FILE}`, "utf8"), /"tiny-lib"/);
  const verdict = await fix(await patchFor(base, makeWorkDir("installed-author"), { [SOURCE_FILE]: SOURCE_FIXED }));
  assert.equal(verdict.ok, true, verdict.reason);
});

test("installed copy: the accepted test is still locked by its hash", async () => {
  const verdict = await checkFix({
    target,
    base,
    patch: await patchFor(base, makeWorkDir("installed-author"), { [SOURCE_FILE]: SOURCE_FIXED }),
    acceptedTest: { content: GOOD_TEST, sha256: sha256("something else") },
    changedFiles: [SOURCE_FILE],
    workDir: makeWorkDir("installed-fix"),
  });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /sha256/);
});
