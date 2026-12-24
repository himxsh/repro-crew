<img src="assets/logo.png" alt="Repro Crew logo" width="120">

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

## Recording runs in TrajectDB

TrajectDB is optional. Set `TRAJECTDB_URL` (for example `http://127.0.0.1:4318`) and `run` and `score`
also send the finished run to it; without the variable nothing changes. The files under `runs/` stay the
source of truth, so the copy can be rebuilt at any time.

- What is sent: one span per event, one `check_reproduce` or `check_fix` span per saved attempt, and the
  scores `repro_checks` and `hidden_tests` (the latter only after `score`). Paths are replaced with
  placeholders like everywhere else; the names of the maintainers' failing tests are never sent.
- `sync [id]` sends one run or every finished run; `gaps` asks for the runs that passed our checks but
  failed the maintainers' tests, and prints the query it used so you can run it yourself.
- A database error during `run` or `score` only prints `TrajectDB: not recorded — ...`; the run and its
  files are unchanged. During `sync` it is an error.
- TrajectDB holds the hidden-test results without a password, so bind it to localhost and keep its data
  under your home folder, which the sandbox cannot read. The sandbox blocks its port only while
  `TRAJECTDB_URL` is set, so keep that set whenever the database is running.

### Branching a finished run

`branch <id> --from reproduce|fix [--model <name>] [--note "<text>"]` redoes a finished run from a saved
point: `reproduce` starts at the reproduction test, `fix` keeps the accepted test and starts at the fix.
Give it another model, a person's note, or both. Without `--model` the branch uses the parent's model, so a
note alone does not change it silently. The branch is a new folder `<id>.b1`, `<id>.b2`, ...;
the parent folder is never changed and its triage is not asked again. A killed or paused branch continues
with the same command. A branch of a branch is refused.

`compare <a> <b>` prints a small table of the two results (outcome, hidden tests, model, cost, fix
attempts, changed files). With `TRAJECTDB_URL` set it records both runs and asks for
`DIFF TRAJECTORIES`, then prints how many steps are the same, changed or only on one side, and the first
step that differs. Without the variable it prints the table and says the diff needs it.

In a branch's trace the parent's spans from before the branch point come first, with `inherited: "true"`
and zero cost, so both traces share their beginning and no cost is counted twice. A branch's events and
cost cover only its own work.

A branch does not count as an independent success: its note or model was chosen after the first result
was known.

### Lessons

When a run is recorded, it also sends what it learned as memories for the same library: each distinct
rejection reason, and, when our checks passed but the independent tests failed, that the fix was
incomplete together with what it changed. Hidden test names, paths and output are never sent. Branches
send no lessons, because a person's note may carry the answer.

Before the first reproduction attempt, a run asks the database for up to three lessons from earlier bugs
of the same library and gives them to the reproduction and fix agents as hints, with a warning that they
may not apply. A target's own memories are dropped, duplicates are dropped, and the answer is saved in
`state.json` before it is used, so a resumed run asks once. `--no-lessons` turns the lookup off.

TrajectDB does not restore code files; Repro Crew's saved state does. Lessons come only from the same
library because the database's similarity score did not separate libraries in our test.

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

# Redo the fix of a finished run with another model and a person's note; the parent folder stays as it is.
node src/cli.ts branch yargs-367 --from fix --model deepseek-ai/DeepSeek-V4.1-Flash-1017 --note "look for related inputs the report does not mention"

# Compare the parent and its branch.
node src/cli.ts compare yargs-367 yargs-367.b1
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

## Results

Five real bugs, run on December 23, 2026 with DeepSeek V4.1 Flash. The agents never saw the maintainers' tests.

| Bug | Outcome | Maintainers' tests | Model cost |
| --- | --- | --- | --- |
| [yargs-parser 367](https://github.com/yargs/yargs-parser/issues/367) | fixed | pass | $0.09 |
| [node-semver 757](https://github.com/npm/node-semver/issues/757) | fixed, after being killed and restarted | pass | $0.45 |
| [validator.js 1870](https://github.com/validatorjs/validator.js/issues/1870) | fixed | pass | $0.02 |
| [validator.js 2383](https://github.com/validatorjs/validator.js/issues/2383) | fixed | **fail** | $0.08 |
| [yargs-parser 193](https://github.com/yargs/yargs-parser/issues/193) | refused | not scored | $0.74 |

So 3 of 4 fixes pass the maintainers' tests.

- **validator.js 2383 is a miss.** Our fix rejects dots, which is all the report asks for. The maintainers
  also banned other characters. Their fix breaks one of the library's older tests, so `check-bench` fails for this bug.
- **yargs-parser 193 was refused on purpose.** The frozen code no longer gives the wrong value in the 2019 report,
  so no test could match it. The bug itself is still there in another form, and Repro Crew does not go looking for it.
- **node-semver 757:** the process was killed during the fix. The restart skipped the finished steps.
- **yargs-parser 193** also hit a model outage. The run paused, and the same command resumed it.
- **An earlier trial, before the last changes,** fixed validator.js 1870 and node-semver 757, and both fixes passed. Both
  yargs-parser runs stopped because triage ran out of steps, which led to a change in that agent. In the trial, the node-semver fix was the same
  as the maintainers' fix. The agent did not open the installed copy that has it, but the model may have seen it in training.
- These fixes became public between April and December 2026. Five bugs are too few for a general success rate.
