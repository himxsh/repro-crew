# Repro Crew

AI fixes are hard to trust, because the AI also decides whether it succeeded.
Repro Crew splits that decision: it turns a bug report into a failing test, checks the fix against that
test, and stops for a person.

It never pushes and never opens pull requests on the original projects. A person applies the patch.

## What it does

- Triages the report and refuses reports that cannot be tested.
- Writes a reproduction test and proves it fails because of the reported wrong value.
- Fixes the source and proves the test and the whole suite pass.
- Stops for a person's approval.
- Survives being killed: every finished step is saved, so a restart continues where it stopped.
- Can be scored against the maintainers' own tests.

## How a run works

```mermaid
flowchart LR
  A[prepare: frozen tree] --> B[triage]
  B -->|not a testable bug| R[refused]
  B --> C[reproduce + check]
  C -->|3 failed tests| R
  C --> D[fix + check]
  D -->|3 failed fixes| H[needs_human]
  D --> F[fixed, approval pending]
  F --> P[person: approve or reject]
```

Three attempts each for reproduce and fix. A new attempt sees every earlier rejection.

## What stops a bad change?

- Failing test first: the test must fail before any fix is written.
- Wrong value must match the report: the failure must show the value the report quotes.
- The test locked by hash: a changed test is refused.
- Only source files may change: the patch may not touch tests, config or anything else.
- Clean copy: the change is checked in a fresh copy of the code.
- Full suite: the whole suite must still pass.
- No shell for agents: they get a few fixed tools, not a shell.
- Sandbox: commands run inside a sandbox.
- A person approves: nothing is used until a person says yes.
- Never pushes: the patch is printed, and you apply it yourself.

## What each check proves, and what it does not

The reproduction check proves that one test fails, three times the same way, with the wrong value
the report shows, and that the only changed file is the test.

It does not prove that the test states the right expectation. A test can assert a wrong value.
It does not prove the quote is the whole story.

The fix check proves that the accepted test passes and that the whole suite passes. It does not prove
the fix is the same as the maintainers' fix.

Because of this, every run records flags, and a person must approve the patch before it is used.

## Known limits

- A model may have seen the public fix in its training data.
- A correct fix is refused when it contradicts one of the library's old tests.
- A report whose wrong value no longer occurs is refused.
- A test or fix that refers to the library's own name or to `node_modules` is refused, but a string built at run time (`require("se" + "mver")`) is out of reach.
- Only mocha and tap are supported.
- The sandbox is macOS only.

## Setup

Node >= 22.18 is enough; TypeScript is run directly.

```sh
npm install
cp .env.example .env    # then fill it in
```

`.env` in the project root is loaded with `process.loadEnvFile`; variables already set win.
An empty variable counts as unset.

## How to run the tests

```sh
npm run typecheck
npm test
```

On macOS the tests use the real sandbox. On other systems, put `REPRO_ALLOW_UNSANDBOXED=1` before `npm test`.

## Switching models

Environment variables:

```sh
export REPRO_API_KEY=...            # or SIE_API_KEY for the default base URL
export REPRO_BASE_URL=...           # default https://api.superlinked.com/v1
export REPRO_MODEL=...              # default deepseek-ai/DeepSeek-V4.1-Flash-1017
export REPRO_BALANCE_FLOOR_USD=10   # the run pauses below this balance
```

The balance is read once, before the first model call.

## A full example

```sh
# Prove that a bench target is usable: four workspaces at the same time.
node src/cli.ts check-bench bench/targets/yargs-367.json

# Start a run. It exits 0 (fixed), 10 (refused), 11 (needs human), 3 (paused) or 2 (error).
node src/cli.ts run bench/targets/yargs-367.json

# After a kill or a pause, run the same command again to resume.
node src/cli.ts run bench/targets/yargs-367.json

# Start over; the old folder is renamed to <id>.<n> and never deleted.
node src/cli.ts run bench/targets/yargs-367.json --fresh

# See every run.
node src/cli.ts status

# See one run: outcome, quote, accepted test, failure before the fix, score, patch, flags, attempts.
node src/cli.ts show yargs-367

# Approve the checked fix; it prints the flags and the git apply command.
node src/cli.ts approve yargs-367

# Or reject it with a reason.
node src/cli.ts reject yargs-367 --reason "the fix special-cases the input"

# Score a fixed run against the maintainers' tests.
node src/cli.ts score yargs-367
```

`--runs-dir` and `--work-dir` change the folders; the defaults are `runs` and `work` in the
project root.

## Exit codes

| code | meaning |
| ---- | ------- |
| 0 | fixed |
| 10 | refused |
| 11 | needs human |
| 3 | paused: the model or the balance is not available, the run stays resumable |
| 2 | any other error: printed, and the run stays resumable |

## Run folder contents

`runs/<id>/`:

- `state.json`: everything needed to resume; every save is a temp file, an fsync and a rename.
- `events.jsonl`: the trace, one JSON record per span.
- `lock`: the process id working on the run; a dead process's lock is taken over.
- `result.json`: the outcome at the end.
- `test.<ext>`: the accepted test.
- `change.patch`: the fix.
- `score.json`: written by `score`.

Saved files can be published. The project folder, the work folder and your home folder are
replaced with `<repro-crew>`, `<work>` and `~`. The test content and the patch are saved as they are,
so their hashes still match.

## How to add a target

Copy `bench/targets/yargs-367.json` and change it: an id, the library and issue, the report path,
the source (`repo` and `commit`, or a local `path`), install and setup commands, the runner, the
test file, the commands to run one test and the whole suite, and the source paths the fix may
touch. The report is a Markdown file next to the target folder.

## Safety

Commands run inside a sandbox on macOS. Elsewhere Repro Crew refuses to run commands unless
`REPRO_ALLOW_UNSANDBOXED=1` is set; then use a container.

The agents can only read the workspace and write the paths they are given.

## Built with

Written by DeepSeek V4.1 Flash on Superlinked SIE. Planned and reviewed with Claude Code.

## Results

TODO
