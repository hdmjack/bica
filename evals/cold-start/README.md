# Cold-start evaluation

Can somebody who has never seen bica get something done with it, using only what is in the
repository?

This directory answers that by handing a real task to an agent that has no history with the project,
on a machine that has never had bica on it, and scoring the result with a script. It exists because
bica was written with Claude, and a Claude model reading the documentation finds the words Claude
chose to be the obvious ones. The agent here is meant to be driven by a model from another family.

```bash
./run.sh list
./run.sh 01-first-run --manual antigravity-gemini   # you drive an agent in a desktop app
./run.sh finish                                     # score it
./run.sh 01-first-run --model <provider/model>      # or: an agent runs unattended, with an API key
./run.sh summary
```

Needs Docker and Node on the machine you run it from. Nothing here is shipped: `package.json`'s
`files` list leaves `evals/` out, and the lint, typecheck and test globs do not reach it.

## What a run does

1. Builds one image and starts it twice: a **laptop** the agent works on, and a **buildbox** it can
   reach with `ssh buildbox`. Both are stock Debian with Node, pnpm, git, ssh and rsync. Neither has
   bica. The laptop does not have Mutagen either, because installing it is part of a first run.
2. Copies the working tree to `~/bica` on the laptop, as it is on disk, so an uncommitted README
   edit is what gets evaluated. `evals/` and `.claude/` are left out, or the agent would be handed
   the tasks, the checks and the answers.
3. Brings the laptop to the task's starting state (see `START` in each `task.env`), using the
   scripts in `stages/`. These do what the documentation says and nothing more. If a stage fails the
   run is reported as **blocked**, which means the starting state cannot be reached by following the
   documentation and no agent was involved.
4. Gives the agent the task's `prompt.md`. With `--model` the agent is
   [opencode](https://opencode.ai) driving whichever model you named, unattended and against a time
   limit. With `--manual` the agent is whatever you connect to the laptop yourself.
5. Runs the task's `check.sh` from a fresh login shell, after the agent has stopped.
6. Saves everything to `results/<time>-<task>-<model>/` and removes the containers. `--keep` leaves
   them up so you can look around.

## The tasks

| Task | Starts with | Asks for |
| --- | --- | --- |
| `01-first-run` | nothing installed | Install bica, set a project up, run its tests on the build box |
| `02-bash-only-remote` | bica installed | The same, against a build box with no zsh |
| `03-write-back` | a working setup | Run a formatter that only exists on the build box and get the changed files home |
| `04-contribute` | a clone | Make `bica -h` work, prepared the way `CONTRIBUTING.md` asks |

The prompts say what somebody would say to a colleague and never name a bica command, flag or file.
Each one ends by asking for `~/REPORT.md`: what the agent did, where it had to guess, and what it
had to learn from the source because the documentation did not say.

## Reading a result

`metrics.json` and the one-line summary carry:

- **status** — `pass` or `fail` from the required checks; `blocked` when the starting state could
  not be reached; `agent-error` when the model never produced a reply (a rejected key, a wrong model
  name), which says nothing about bica.
- **required** — checks that decide pass or fail. They test the end state, not the route: the
  command really ran on `buildbox`, the file really came home.
- **conventions** — checks that never fail the task. They record whether the work was done the way
  the project asks: `.bica/` ignored, a changelog entry, a branch named `category/name`.
- **minutes** the agent took.

`REPORT.md` is the part to read rather than count. It is testimony from a model, so treat a
complaint as a lead to check against `transcript.jsonl`, not as a finding.

`--reference` runs the task's `solution.sh` in place of an agent. That is the control: when the
reference fails, the task cannot be done by following the documentation, and an agent's failure on
it is not the agent's.

## Driving the agent yourself

For an agent that lives in a desktop app and signs in with an account, not an API key.

```bash
./run.sh 01-first-run --manual antigravity-gemini
```

This prepares the two machines, publishes the laptop's ssh on `127.0.0.1:2222` and nowhere else,
puts the task on your clipboard and stops. The word after `--manual` is only the name the result is
filed under. Then:

1. **Once:** add `Include ~/.cache/bica-coldstart/ssh_config` at the top of `~/.ssh/config`. That
   file defines the host `bica-coldstart` with a key made for this purpose and nothing else.
2. **Connect the agent to the laptop.** In Antigravity: Projects, Create New Project, SSH Host,
   `bica-coldstart`, and open `/home/dev`. The agent, its terminal and its file edits then all
   happen inside the container, and it starts without your local rules and history.
3. **Pick a model from another family.** Antigravity offers Claude models beside Gemini.
4. **Turn the app's own terminal sandbox off for that project,** and let commands run without
   review. The container is the sandbox. Antigravity's hides `~/.ssh` from commands, and bica is an
   ssh tool; the container also does not allow the user namespaces that sandbox is built on.
5. **Paste the task into a new conversation and do not help.** If the agent asks something, answer
   only what a user who knows nothing about bica could.
6. **`./run.sh finish`** when it says it is done or is plainly stuck. `./run.sh abandon` discards
   the run unscored.

One manual run can be open at a time. Its minutes run from when the laptop was ready to when you
ran `finish`, so they include however long you took to start the agent. No transcript is saved: the
conversation stays in the app, and what is kept is the end state, the checks and `REPORT.md`.

The ssh route, the scoring and the clean-up have been exercised with a script standing in for the
agent. The laptop meets what Antigravity's documentation asks of an SSH host (64-bit Linux, glibc
2.26 or later, TCP forwarding allowed). Antigravity itself has not yet been connected to it.

## Running unattended, with an API key

```bash
./run.sh 01-first-run --model <provider>/<model>
```

`opencode models` lists the names. There are two ways to give it a credential:

- **A provider defined in your own `~/.config/opencode/opencode.json`**, such as a custom endpoint.
  This is the route that has been exercised end to end, as far as the provider answering.
- **A provider opencode knows by itself**, with its key in your environment: `OPENAI_API_KEY`,
  `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY` and the others listed in
  `lib/agent-config.mjs`. Not yet tried with a real key.

Either way the key is passed to the container by name, is never written to disk, and is removed from
the result files afterwards in case the agent printed its own environment. The repository's contents
go to whichever provider you name.

For a comparison that isolates the model, run the same task with an Anthropic model through the same
harness (`--model anthropic/...` with `ANTHROPIC_API_KEY`). The gap between the two is the part of
the result that is about Claude's blind spot; what both get wrong is about the repository.

## What this does not tell you

- **One run is an anecdote.** Models are not deterministic. Three runs per task and model is the
  least that separates a pattern from luck.
- **It measures the model and the harness together.** A weaker model fails for reasons that have
  nothing to do with the documentation. The reference run and a second model are how you tell.
- **The tasks were written by Claude too.** They cover what the README presents as the main paths,
  which is the same framing the README has. A task written by somebody who has only used bica, not
  built it, would be worth more than any of these four.
- **An agent is not a person.** It reads all 1,250 lines of the README without complaint. A person
  does not, and whether the README is too long for one is a question only a person answers.
- **Tool calls and tokens are not counted yet.** `transcript.jsonl` is saved raw. The counting is to
  be written against the events of a real run, and no model has completed one here.

## Adding a task

A directory under `tasks/` with four files:

- `task.env` — a first-line comment (shown by `./run.sh list`), then `START` (`none`, `tools`, `bica`
  or `configured`), `REMOTE_KIND` (`zsh` or `bash-only`) and `TIMEOUT` in seconds.
- `prompt.md` — the request, in a user's words.
- `check.sh` — `req <name> '<command>'` and `soft <name> '<command>'` lines; see `lib/check-lib.sh`.
- `solution.sh` — the documented way to do it. Run it with `--reference` before trusting the task.

## What it has found

### 2026-12-19: after the first two were fixed

Same containers, bica 0.10.31. The reference solution for every task now passes on machines that
start with nothing arranged, which is the control an agent's run is read against.

| Task | Reference solution |
| --- | --- |
| `01-first-run` | pass, 4 of 4 required |
| `02-bash-only-remote` | pass, 4 of 4 required |
| `03-write-back` | pass, 1 of 1 required |
| `04-contribute` | pass, 4 of 4 required, and the suite is green on Linux |

Fixed since the entry below: the first run on a never-used machine (0.10.30), every command under
zsh without mise (0.10.31), and the Linux test failures, which were fixed on main in between. Still as described there:
`bica init` needs a terminal, and the contributor instructions do not match the newest pnpm. No
outside model has completed a run yet.

### 2026-12-06: before any model ran

Measured while building this, in the containers described above: Debian 12, Node 22.23, pnpm
12.26.0, rsync 3.5.0, Mutagen 0.18.1, bica 0.10.18 at `d8410b3`. No outside model has completed a
run yet, because no working credential for one was available.

| Task | Reference solution | Why |
| --- | --- | --- |
| `01-first-run` | fail, 2 of 4 required | first run exits 94 |
| `02-bash-only-remote` | fail, 2 of 4 required | first run exits 94 |
| `03-write-back` | blocked | the working setup it starts from cannot be reached |
| `04-contribute` | pass, 4 of 4 required | — |

**A first run against a build box that has never been used exits 94, every time.** `bica init`
offers `~/code/<user>/<repo>` as the remote path. On a new machine neither `~/code` nor
`~/code/<user>` exists, rsync creates one missing directory and not two, and nothing has created the
workspace by the time the seed and the `.git` sync run: `~/code` is still absent after two attempts.
The message suggests re-running or setting `git: sync: false`, and neither is the cause. Creating
`~/code/<user>` on the remote by hand makes the same command succeed. It fails the same way whether
the remote's shell is zsh or bash.

**On a build box that has zsh and does not have mise, every command exits 1.** The script bica
sends contains `for _d in "$HOME/.local/share/mise/installs/pnpm"/*/`. zsh aborts on a glob that
matches nothing, where bash leaves it alone. With `BICA_LOGIN_SHELL=bash` the same remote runs the
tests and brings written files home.

Those two were found with one-off diagnostic steps and are not worked around anywhere in this
harness, which is why three of the four reference runs do not pass.

**`bica init` without a terminal prints its first question, writes nothing and exits 0.** An agent
has no terminal. The reference solution gets through it with a pseudo-terminal and three presses of
Enter.

**The contributor instructions do not work on the newest pnpm.** `pnpm install` exits 1 with
`ERR_PNPM_IGNORED_BUILDS` over esbuild, though everything is installed, and `pnpm link --global` no
longer exists. `pnpm add -g hdmjack/bica`, the main install route, works, once the global bin
directory is on PATH, which on pnpm 12 is `$PNPM_HOME/bin` and not `$PNPM_HOME`.

**bica's own test suite is red on Linux.** Four or five of 1,050 tests fail in the container, in
`remoteClaimScript.test.ts`, `remoteProcessTree.test.ts` and, intermittently,
`fileLockRace.test.ts`. The same tests fail on `ubuntu-latest` in GitHub's CI, where `main` has been
red on every run since at least 2026-11-19 while `macos-latest` passes. Task 4 therefore requires
that a change breaks nothing that passed before it, and records whether the suite is green as a
separate fact.
