export interface SourceRepo {
  repo: string;
  commit: string;
}

export interface SourcePath {
  path: string;
}

export type Source = SourceRepo | SourcePath;

export type Runner = "mocha" | "tap";

export interface Target {
  id: string;
  library: string;
  issue: string;
  /** Report path relative to the target file. */
  report: string;
  source: Source;
  install: string[][];
  setup: string[][];
  runner: Runner;
  /** Path relative to the workspace root. */
  testFile: string;
  runTest: string[];
  runSuite: string[];
  sourcePaths: string[];
  testExample?: string;
  testHint?: string;
}

export interface TestProposal {
  content: string;
  quote: string;
  wrongValue: string;
  wrongKind: "value" | "throws";
}

export interface Failure {
  title: string;
  errorName: string;
  message: string;
  actual?: string;
  expected?: string;
  stack: string;
}

export interface TestRun {
  exitCode: number;
  timedOut: boolean;
  passes: number;
  pending: number;
  failures: Failure[];
  parseError?: string;
  output: string;
}

export interface Verdict {
  ok: boolean;
  reason: string;
  evidence?: unknown;
}

export type BranchFrom = "reproduce" | "fix";

/** A branch redoes a finished run from a saved point with another model or a person's note. */
export interface BranchInfo {
  parent: string;
  from: BranchFrom;
  model?: string;
  note?: string;
}

/** A hint from an earlier run of the same library. */
export interface Lesson {
  bug: string;
  phase: "reproduce" | "fix";
  content: string;
}

export interface Base {
  key: string;
  suitePasses: number;
  /** The frozen tree; kept out of base.json because it depends on workDir. */
  tree: string;
}

export interface Workspace {
  dir: string;
  /** Extra paths read-only commands may need (the shared node_modules). */
  readable: string[];
}

export interface CommandResult {
  exitCode: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}
