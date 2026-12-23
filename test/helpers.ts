import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sha256, freshWorkspace, makePatch } from "../src/workspace.ts";
import type { Base } from "../src/types.ts";

// The shell is already inside a macOS sandbox, so nested sandbox-exec cannot apply.
process.env.REPRO_ALLOW_UNSANDBOXED = process.env.REPRO_ALLOW_UNSANDBOXED ?? "1";

export const PROJECT = path.resolve(import.meta.dirname, "..");
export const FIXTURE = path.join(PROJECT, "test/fixtures/tiny-lib");
export const RUNNER_OUTPUT = path.join(PROJECT, "test/fixtures/runner-output");
export const SOURCE_FILE = "lib/index.js";
export const SOURCE_TEXT = readFileSync(path.join(FIXTURE, SOURCE_FILE), "utf8");
export const SOURCE_FIXED = SOURCE_TEXT.replace("indexOf(tag) > 0", "indexOf(tag) >= 0");

export const GOOD_TEST = `import assert from "node:assert";
import { hasTag } from "../lib/index.js";

describe("repro", () => {
  it("finds a tag that is first", () => {
    assert.strictEqual(hasTag(["a", "b"], "a"), true);
  });
});
`;
export const GOOD_QUOTE = "`hasTag(['a', 'b'], 'a')` returns false, but the tag is in the list.";

export function makeWorkDir(name: string): string {
  const root = path.join(PROJECT, "work");
  mkdirSync(root, { recursive: true });
  return mkdtempSync(path.join(root, `${name}-`));
}

export interface TinyOptions {
  id?: string;
  setup?: string[][];
  source?: string;
  install?: string[][];
}

/** Writes a tiny-lib target file whose install symlinks this project's node_modules. */
export function writeTinyTarget(dir: string, options: TinyOptions = {}): string {
  const target = {
    id: options.id ?? "tiny",
    library: "repro-crew/tiny-lib",
    issue: "https://example.invalid/tiny-lib/issues/1",
    report: path.join(FIXTURE, "report.md"),
    source: { path: options.source ?? FIXTURE },
    install: options.install ?? [["ln", "-s", path.join(PROJECT, "node_modules"), "node_modules"]],
    setup: options.setup ?? [],
    runner: "mocha",
    testFile: "test/repro.test.js",
    runTest: ["mocha", "--reporter", "json", "test/repro.test.js"],
    runSuite: ["mocha", "--reporter", "json", "test/*.test.js"],
    sourcePaths: ["lib/"],
    testExample: "test/math.test.js",
  };
  const file = path.join(dir, `${target.id}.json`);
  writeFileSync(file, JSON.stringify(target, null, 2));
  return file;
}

/**
 * An install that builds a node_modules of its own: a copy of the project's packages for
 * mocha (the sandbox blocks links back into the project), plus a fixed copy of the library under its own name, as libraries do for their tools.
 */
export function installedCopyInstall(dir: string, fixedSource: string): string[][] {
  const stub = path.join(dir, "stub");
  mkdirSync(stub, { recursive: true });
  writeFileSync(path.join(stub, "package.json"), '{ "name": "tiny-lib", "version": "2.0.0", "type": "module" }\n');
  writeFileSync(path.join(stub, "index.js"), fixedSource);
  return [
    ["cp", "-R", path.join(PROJECT, "node_modules"), "node_modules"],
    ["cp", "-R", stub, "node_modules/tiny-lib"],
  ];
}

export function goodProposal(
  overrides: Partial<{ content: string; quote: string; wrongValue: string; wrongKind: "value" | "throws" }> = {},
) {
  return {
    content: GOOD_TEST,
    quote: GOOD_QUOTE,
    wrongValue: "false",
    wrongKind: "value" as const,
    ...overrides,
  };
}

export const acceptedTest = { content: GOOD_TEST, sha256: sha256(GOOD_TEST) };

/** Builds a patch by editing a throwaway copy of the base tree. */
export async function patchFor(base: Base, dir: string, edits: Record<string, string | null>): Promise<string> {
  const ws = await freshWorkspace(base, dir);
  try {
    for (const [file, content] of Object.entries(edits)) {
      const full = path.join(ws.dir, file);
      if (content === null) {
        rmSync(full, { force: true });
        continue;
      }
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    return await makePatch(ws);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
}
