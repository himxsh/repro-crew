import { existsSync, readdirSync } from "node:fs";
import { loadState, readResult, runDir, type Result, type RunState } from "./store.ts";
import type { BranchFrom, BranchInfo } from "./types.ts";

export interface BranchSpec {
  parent: string;
  from: BranchFrom;
  model?: string;
  note?: string;
}

export function sameBranch(info: BranchInfo | undefined, spec: BranchSpec): boolean {
  return (
    info !== undefined &&
    info.parent === spec.parent &&
    info.from === spec.from &&
    info.model === spec.model &&
    info.note === spec.note
  );
}

/** A killed or paused branch is resumed, not copied: the same request finds the same folder. */
export function findUnfinishedBranch(runsDir: string, spec: BranchSpec): string | undefined {
  let entries: string[];
  try {
    entries = readdirSync(runsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return undefined;
  }
  for (const name of entries) {
    if (!name.startsWith(`${spec.parent}.b`)) continue;
    const dir = runDir(runsDir, name);
    if (!sameBranch(loadState(dir)?.branch, spec)) continue;
    if (readResult(dir) === undefined) return name;
  }
  return undefined;
}

/** `<id>.b1`, `.b2`, ...: the first name no folder holds, finished or not. */
export function nextBranchName(runsDir: string, parent: string): string {
  for (let n = 1; ; n++) {
    const name = `${parent}.b${n}`;
    if (!existsSync(runDir(runsDir, name))) return name;
  }
}

/** The new state of a branch: the parent's point of departure, nothing of its rejected work. */
export function branchState(
  name: string,
  spec: BranchSpec,
  targetFile: string,
  parentState: RunState,
  parentResult: Result,
  now: Date,
): RunState {
  const stamp = now.toISOString();
  const state: RunState = {
    version: 1,
    id: name,
    targetFile,
    targetHash: parentState.targetHash,
    startedAt: stamp,
    updatedAt: stamp,
    resumed: 0,
    reproduce: [],
    fix: [],
    flags: [],
    changedFiles: [],
    branch: spec,
    lessons: parentState.lessons ?? parentResult.lessons ?? [],
  };
  if (parentState.prepared === true) state.prepared = true;
  if (parentState.triage !== undefined) state.triage = parentState.triage;
  if (spec.from === "fix") {
    state.reproduce = parentState.reproduce;
    state.acceptedTest =
      parentState.acceptedTest ??
      (parentResult.test === undefined ? undefined : { content: parentResult.test.content, sha256: parentResult.test.sha256 });
    state.failure = parentState.failure ?? parentResult.failure;
    state.flags = [...parentState.flags];
  }
  return state;
}
