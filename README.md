<p align="center">
  <img src="assets/logo.png" alt="Repro Crew logo" width="120">
</p>

<h1 align="center">Repro Crew</h1>

<p align="center">Turns a bug report into a failing test, then into a fix you can check.</p>

AI fixes are hard to trust when the AI also decides whether it succeeded. Repro Crew splits that decision.
Agents write a test and a fix, separate checks accept or refuse them, and you have the final say.

It never pushes code or opens pull requests. You get a patch and apply it yourself.

## How it works

```mermaid
flowchart LR
  A(["Bug report"]) --> B["Is it testable?"]:::step
  B -->|no| R["Refused"]:::stop
  B -->|yes| C["Write a test that fails"]:::step
  C -->|3 tries failed| R
  C --> D["Fix the source"]:::step
  D -->|3 tries failed| H["Needs a person"]:::stop
  D --> F["You approve or reject"]:::person
  classDef step fill:#dbeafe,stroke:#1d4ed8,color:#0f172a
  classDef person fill:#dcfce7,stroke:#15803d,color:#0f172a
  classDef stop fill:#fee2e2,stroke:#b91c1c,color:#0f172a
```

With the optional [run history](#run-history) turned on, finished runs also help with later ones:

```mermaid
flowchart LR
  A["Finished run"]:::step -->|"1. Record"| DB[("TrajectDB")]:::history
  DB -->|"2. Query"| G["Find fixes that passed the checks but failed the maintainers' tests"]:::stop
  G -->|"3. Branch"| B["Try again from a saved step and compare the runs"]:::step
  DB -->|"4. Remember"| N["Give lessons to the next bug in the same library"]:::step
  classDef step fill:#dbeafe,stroke:#1d4ed8,color:#0f172a
  classDef stop fill:#fee2e2,stroke:#b91c1c,color:#0f172a
  classDef history fill:#fef3c7,stroke:#b45309,color:#0f172a
```

Each run has three steps:

1. **Reproduce.** An agent writes a test. It counts only if it fails with the wrong value from the bug report.
2. **Fix.** An agent changes the source. The new test and the whole test suite must pass in a clean copy.
3. **Review.** You see the test, the patch and any warnings, then approve or reject.

The fix cannot change the test, and it can only touch the source folders you allow. Agents have no shell,
and the tests they write run in a sandbox without internet access.

## Quick start

You need macOS, Node 22.18 or later, and an API key.

```sh
git clone https://github.com/himxsh/repro-crew.git
cd repro-crew
npm install
cp .env.example .env    # then add your key
```

`SIE_API_KEY` is a [Superlinked](https://superlinked.com) key. To use another provider, see [Settings](#settings).

Try it on one of the included bugs:

```sh
node src/cli.ts run bench/targets/validator-1870.json
node src/cli.ts show validator-1870
node src/cli.ts approve validator-1870
```

`approve` prints the `git apply` command for the patch. If a run is interrupted, run the same command again
and it continues where it stopped.

## Use it on your own bug

Repro Crew works with JavaScript and TypeScript projects that use mocha or tap.

1. Save the bug report as a Markdown file. Include the wrong value people see, because the test has to show it.
2. Copy [`bench/targets/yargs-367.json`](bench/targets/yargs-367.json) and change these fields:

| Field | What to put there |
| --- | --- |
| `id` | A short name: lowercase letters, numbers and hyphens |
| `library`, `issue` | The project name and a link to the issue |
| `report` | The path to your bug report, relative to this file |
| `source` | `repo` and `commit`, or a local `path` |
| `install`, `setup` | The commands that install and build the project |
| `runner` | `mocha` or `tap` |
| `testFile` | Where to put the new test |
| `runTest`, `runSuite` | The commands that run the new test and the whole suite |
| `sourcePaths` | The files or folders the fix may change |
| `testExample`, `testHint` | Optional: an existing test to copy the style from, and a tip for writing tests |

3. Run it with `node src/cli.ts run <your-file>.json`.

Install commands run outside the sandbox with internet access, so only use projects you trust.

## Commands

Run each one as `node src/cli.ts <command>`.

| Command | What it does |
| --- | --- |
| `run <target.json>` | Start or continue a run. `--fresh` starts over and keeps the old run |
| `status` | List all runs |
| `show <id>` | Show the test, the patch, the warnings and the cost |
| `approve <id>` | Approve the fix and print how to apply it |
| `reject <id> --reason "..."` | Reject the fix |
| `branch <id> --from reproduce\|fix` | Try again from a saved step with `--model <name>`, `--note "..."` or both |
| `compare <a> <b>` | Show two runs side by side |
| `score <id>` | Test a fix for an included bug against the maintainers' own tests |

`run` exits with 0 when fixed, 10 when refused, 11 when it needs a person, 3 when paused because the model is
unavailable or your balance is low, and 2 for any other error.

## Settings

Set these in `.env` or in your shell.

| Variable | Default | What it does |
| --- | --- | --- |
| `SIE_API_KEY` | | Key for the default provider |
| `REPRO_API_KEY` | | Key for any provider; needed if you change the URL |
| `REPRO_BASE_URL` | `https://api.superlinked.com/v1` | An OpenAI-compatible API |
| `REPRO_MODEL` | `deepseek-ai/DeepSeek-V4.1-Flash-1017` | The model; it must support tool calls |
| `REPRO_BALANCE_FLOOR_USD` | `10` | Pause when a Superlinked balance is below this amount |
| `TRAJECTDB_URL` | | Turns on run history |

## Run history

Repro Crew can record runs in a local TrajectDB. To turn it on, set `TRAJECTDB_URL`, for example to
`http://127.0.0.1:4318`. This gives you:

- **Lessons:** agents see up to three lessons from earlier bugs in the same library. Turn this off with `run --no-lessons`.
- **Step-by-step comparison:** `compare` also shows the first step where two runs differ.
- **Missed bugs:** `gaps` lists fixes that passed Repro Crew's checks but failed the maintainers' tests.
- **Earlier runs:** `sync` adds runs you made before turning this on.

Keep the database on localhost with its data in your home folder, and keep `TRAJECTDB_URL` set while it is
running. This stops the tests agents write from reading earlier results.

## Results

Five real bugs, run with DeepSeek V4.1 Flash. The agents never saw the maintainers' tests.

| Bug | Outcome | Maintainers' tests | Model cost |
| --- | --- | --- | --- |
| [yargs-parser 367](https://github.com/yargs/yargs-parser/issues/367) | fixed | pass | $0.09 |
| [node-semver 757](https://github.com/npm/node-semver/issues/757) | fixed | pass | $0.45 |
| [validator.js 1870](https://github.com/validatorjs/validator.js/issues/1870) | fixed | pass | $0.02 |
| [validator.js 2383](https://github.com/validatorjs/validator.js/issues/2383) | fixed | **fail** | $0.08 |
| [yargs-parser 193](https://github.com/yargs/yargs-parser/issues/193) | refused | not scored | $0.74 |

Three of the four fixes pass the maintainers' tests. The validator.js 2383 fix does what the report asks, but the
maintainers also banned other characters. yargs-parser 193 was refused because the code no longer gives the
wrong value in the report.

Five bugs are too few for a general success rate, and the model may have seen the public fixes in training.

## Development

```sh
npm run typecheck
npm test
```
