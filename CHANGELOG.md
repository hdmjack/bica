# Changelog

Dates are the release date. bica keeps state on the remote that several versions can reach, so
entries note where a change affects what another version sees.

## 0.10.34 — 2026-12-21

### Changed
- **The `.git` copy sends git's own files and nothing else.** It sent all of `.git`, and `.git` is where
  other tools keep things because it is never committed. Reported from a repository whose `.git` was 10 GB:
  `visual-ci` 4.2 GB and `review` 3.9 GB, both tool caches, `lfs` 1.8 GB, and git's objects 156 MB. The first
  run from a new worktree stalled for about forty minutes at 2.9 GB of 10, on one line of output. The copy is
  now a list of what git reads: `HEAD`, `config`, `objects`, `refs`, `packed-refs`, `reftable`, `index` and a
  split index's shared half, `info`, `logs`, `shallow`, `hooks`, `modules`, and the files of a merge, rebase,
  cherry-pick, revert or bisect in progress. Anything else at the top of `.git` is left where it is.
  - **A remote that an earlier version filled is emptied of it.** The copy deletes what it excludes, so the
    first run with this version removes those caches from each remote workspace. Nothing local is touched.
  - **`git: { include: [lfs] }` in bica.yml sends an entry that a command on the remote needs.** One name at
    the top of `.git` each; a path, a pattern or a leading dash is refused.
  - **Another worktree's state no longer travels from the main checkout.** `.git/worktrees/` was copied
    when the run came from the main checkout, each entry pointing at a path the remote does not have.
  - The first copy to a workspace says which entries were left out, once.

### Added
- **A large `.git` copy is announced before it starts.** Ahead of the first copy to a workspace bica measures
  what it will send, with `du`, and above 500 MB says how much, the entries it is made of, and that
  `BICA_GIT_SYNC=0` or `git: { sync: false }` skips it. Once per workspace, and again if that first copy did
  not complete. `BICA_GIT_SYNC_WARN_MB` moves the threshold; `0` turns the notice off.
- **A `.git` copy that takes more than ten seconds reports where it has got to, every ten.**
  `[bica] Copying .git to mini: 1.2GB of about 3.1GB (40s).` The amount is what the remote holds, asked of
  the remote, so a single large pack arriving shows as progress. The copy ran as a blocking call that could
  say nothing until it returned; it now runs alongside a timer. Every copy after the first finishes before
  the first report and prints nothing new.

## 0.10.33 — 2026-12-20

### Fixed
- **The run-queue tests could fail on a busy machine with no fault in the queue.** Caught by CI's
  two-suites-at-once job for 0.10.27: `bica queue` listed one waiting run where the test expected two.
  The tests started a waiting run, slept a fixed 400 or 700 ms, and then read the queue, assuming the
  run had joined it by then. On four cores running two suites, a gate could take longer than that just
  to start, so the read came before the run was in line. Running four suites at once on a laptop
  reproduced it, in this test and in the one that holds a run back at the limit. The queue itself was
  right: a gate writes its entry atomically, under the queue's lock, before it says `Queued`. The tests
  now wait for that line, which the gate prints only once its entry is on disk, so they check the same
  things, exactly as strictly, without guessing how long a busy machine takes.
- **The run-queue tests left shell loops running after they finished.** A test can end with a gate
  still in line. The cleanup killed it by process group, but the gate did not lead one, so it survived,
  and once the test deleted its temp directory it retried the queue's lock forever. Each run of the file
  left about three; a laptop that had run it a few dozen times had over two hundred, forking several
  times a second, and unrelated tests began missing their timeouts. The test now starts each gate in its
  own process group, so the cleanup ends it. Neither change touches bica itself.

## 0.10.32 — 2026-12-20

### Fixed
- **`bica doctor` called a check that had not run a pass.** On a new Linux machine with no Rust on it,
  in a Rust project, it printed `ok  Declared toolchain: cargo, rustup are on PATH`,
  `ok  Remote tooling: node, pnpm, rsync and git are on PATH` and `Ready`. None of the six was installed
  except rsync and git. The tool checks collected the `MISS` lines from the remote's reply and took an
  empty list to mean nothing was missing; a script that stops before asking prints no `MISS` lines either.
  A tool now counts as present only when the reply says so by name. One the reply never mentions is
  reported as `could not be checked`, with the remote's error if it gave one: a problem for a tool the
  repository declares, a warning for the general ones, which is what each would be if it were missing.
- **The Rust plugin's PATH setup ended the script under `sh` when rustup was not installed.** This is
  what stopped the check above. The line was `. "$HOME/.cargo/env" 2>/dev/null || true`, and `.` is a
  special builtin: a non-interactive POSIX shell exits when one fails, whatever follows it. bash and zsh
  carry on, so no run was affected; `sh` and dash stop, silently. The doctor asks its questions under
  `sh`. It is now `if test -f … ; then . … ; fi`, and both this and the check are tested through real
  sh, dash, bash and zsh with a home directory rustup has never touched.

## 0.10.31 — 2026-12-19

### Fixed
- **Every command failed on a remote that has zsh and does not have mise.** `bica run hostname` printed
  `zsh:2: no matches found: /home/dev/.local/share/mise/installs/pnpm/*/` and exited 1, straight after
  `bica doctor` had said "Ready". The script in front of every command loops over mise's install
  directories with a glob. With nothing to match, sh and bash pass the pattern through to a test that
  rejects it; zsh stops the script. Commands run under a login zsh by default, so this was every command
  on such a machine, and a machine with mise never showed it. The loops now sit in a function that lets
  an unmatched glob expand to nothing under zsh, for the length of that function only: the option is
  restored before the command, so a glob of yours that matches nothing behaves as it always did.
  `BICA_LOGIN_SHELL=bash` was the way round it and is no longer needed for this.

## 0.10.30 — 2026-12-19

### Fixed
- **A first run against a machine bica had never used could not succeed.** Found by running the
  documented steps on a new Debian machine: `bica run` exited 94 on every attempt with
  `rsync: [Receiver] mkdir "/home/dev/code/dev/sample-app/.git" failed: No such file or directory`, and
  suggested re-running or `git: sync: false`, neither of which was the cause. The default remote path is
  `~/code/<user>/<repo>`; on a new machine two levels of it are missing; the seed and the `.git` mirror
  are rsync, which creates the last directory of its destination and no more; and an ordinary run left
  creating the workspace to the command step, which comes after both. A pinned run has always made the
  directory first, and anybody whose `~/code/<user>` already existed never saw it. An ordinary run now
  makes the workspace, parents included, before anything is copied into it. `bica start` does the same.
  - **A workspace an ordinary run has just created is installed into, whatever the record says.** The
    command step clears a stale install record when it finds the directory new, and by then it never
    was: something earlier had made it. It is now told, as a pinned run tells it. Deleting a workspace
    on the remote and running again reinstalls.

## 0.10.29 — 2026-12-19

### Added
- **A checkout can name more than one machine, and `bica --host <name>` picks one for a command.**
  `hosts:` in `.bica/local.yml` lists them beside the default `sshHost`; an entry with nothing under it
  is `ssh <name>` at the default host's remote path, and `sshHost`, `remotePath`, `buildDir` and `maxRuns`
  can each be set per machine. `BICA_HOST=<name>` does what the flag does. Running against a second
  machine already worked by exporting `BICA_SSH_HOST`, because the sync, the lease and the install record
  are all kept per machine; what was missing was a name for it, a default, and a refusal when the name is
  wrong.
  - **`--host` is read only before the subcommand.** Every other global is taken from the whole command
    line, and this one cannot be: `bica run pnpm dev --host` must reach the dev server. `bica run --host
    pc …` is refused with the right form.
  - **A name nothing defines is an error that lists the names that exist.** It does not fall back to the
    default machine.
  - **`bica hosts` lists them; `bica hosts add <name>` and `bica hosts remove <name>` edit the file.** No
    prompt, so it works without a terminal. The first host added to a checkout becomes its default.
  - **A named host wins over `BICA_SSH_HOST`.** The variable is often exported for a whole shell; naming
    a machine for one command is the more specific instruction.

### Changed
- **A git worktree with no `.bica/local.yml` runs on its main checkout's host.** It used to have no host
  at all, and said to run `bica init --from-main`. Seen in a repository where 30 of 52 worktrees had no
  `local.yml`: every agent starting in one had to discover that and pass the host by hand. A worktree now
  takes the default host, the named hosts and `maxRuns` from the main checkout, and **not** the remote
  path or `buildDir`, so it still gets a workspace of its own, named after its folder. `bica init
  --from-main` is unchanged, and remains the way to share the main checkout's workspace on purpose.
  `bica doctor` says when the host was inherited. **This changes what an existing worktree does:** one
  that relied on `~/.ssh/config` holding a single host now uses the main checkout's, if that names one.

### Fixed
- **A checkout with no host was told to use a Git server.** With nothing configured, bica looks in
  `~/.ssh/config`. Every `Host` entry counted, including the ones for Git hosting, so a file with two
  machines and two GitHub entries produced `export BICA_SSH_HOST=github-personal`: the first name in the
  alphabet. Entries that log in as `git`, or that lead to github.com, gitlab.com, bitbucket.org,
  codeberg.org, sr.ht or Azure DevOps, are no longer candidates, in the error, the prompt or `bica init`.
  What each entry resolves to is asked of `ssh -G`, so `Include` and `Host *` are honoured. One machine
  beside any number of Git entries is now chosen without asking; with several, the message lists them and
  suggests none.
- **Saving a host chosen at a prompt would have deleted the others.** The settings file is rewritten
  whole, and the writer knew four keys. It writes `hosts:` back.

## 0.10.28 — 2026-12-15

### Changed
- **Development only: lint is oxlint, and the typecheck is TypeScript 7.** ESLint's TypeScript plugin
  will not load under TypeScript 7, so the 20 rules bica used (typescript-eslint's recommended set,
  with `_`-prefixed arguments allowed to go unused) moved to oxlint, converted by `@oxlint/migrate`
  rule for rule. `pnpm lint` and `pnpm typecheck` are unchanged as commands. Nothing an install ships
  is affected.

## 0.10.27 — 2026-12-15

### Changed
- **Dependencies upgraded to their latest releases.** `chalk` 6, `es-toolkit` 1.54, `tsx` 4.23 and
  `yaml` 2.9 are what an install now pulls in; `chalk` 6 needs Node 22, which bica already required.
  For development: vitest 5 (which takes `vite` as a peer, now listed directly at 8.4), eslint 10.17,
  typescript-eslint 8.76 and `@types/node` 26. `pnpm audit` goes from 30 advisories to none; all 30
  were in development tools, none in what an install ships. TypeScript stays on 6.0: typescript-eslint
  8.76 refuses to load under TypeScript 7, its canary included.

## 0.10.26 — 2026-12-15

### Fixed
- **A run from a second checkout was refused over a symlink only the workspace had.** Reported against
  0.10.25 from a git worktree sharing `~/code/float-javascript` with the main checkout: every run exited
  94, "The sync could not settle these paths: .vscode/extensions". The main checkout has an ignored
  symlink there pointing at an absolute local path; the worktree does not. Mutagen's default symlink
  mode refuses absolute targets, lists the link as `problematic` rather than ignored, and will not
  delete it, so 0.10.25's clean-up, which removed only ignored content, left it and refused the run.
  Content Mutagen cannot sync is now removed the same way as content it ignores, when the checkout does
  not have the path.
- **The refusal pointed at a session that no longer existed.** Exit 94 said to run
  `mutagen sync list -l <session>`, but the session ends with the run, so the command found nothing.
  The message now says, for each path, what the remote holds there and why Mutagen would not touch it.

## 0.10.25 — 2026-12-14

### Fixed
- **A directory another checkout had synced into a shared workspace survived the next run's sync.**
  Reported against 0.10.22: two checkouts shared `~/code/float-javascript-4`, and after the one on a
  newer master ran, the other still found `tools/mobile-e2e-accounts/` there. pnpm counted it as a
  workspace package and the frozen-lockfile install failed over a `package.json` the checkout did not
  have. The directory held `node_modules` from the other checkout's install, which the sync is told to
  leave alone, and neither sync removes a directory that holds content it is ignoring. Mutagen kept the
  whole directory, `package.json` included, and recorded a conflict that nothing read; rsync removed
  the `package.json` but kept the directory and its `node_modules`, with a warning and exit 0.
  A live run now reads the session's conflicts after the first flush. A directory whose remote copy is
  nothing but ignored content is removed on the remote and the sync flushed again, and the run says
  which paths it removed. Any other conflict refuses the run with exit 94, naming the paths, rather
  than running against a workspace that is not a copy of the checkout. A pinned push marks its
  excludes perishable (`--filter=-p`), which rsync ignores inside a directory it is deleting, so the
  same directory goes in one pass; `node_modules` of directories the checkout still has are untouched.
  An older version syncing into the same workspace still leaves such a directory behind, and this
  version removes it on its next run.

## 0.10.24 — 2026-12-12

### Fixed
- **Two runs could both take a lock whose previous holder had died.** Caught by CI on Linux for 0.10.22:
  eight processes raced for a lock left by a dead run, and two of them reported holding it. Clearing a
  dead lock was check-then-delete, two steps with no way to join them in POSIX, so a process that had
  checked the dead lock could delete, a moment later, the live lock another process had just taken in
  its place. Comparing inodes between the two steps made the gap small but did not close it. Before it
  deletes a dead lock, a process now takes an exclusive ticket named after that lock's exact contents,
  and deletes only if the lock still holds those contents. Only one process can hold the ticket, and
  nobody else may delete a lock with those contents, so a live lock is never removed and exactly one
  process takes the vacancy. A ticket left by a process that died mid-reclaim is cleared the same way.
  The lock affected is the local return-flow lock under `.bica/locks/`, which keeps two runs from
  pulling results back into the checkout at once. A run of an older version reclaiming at the same
  instant still uses the old check-then-delete.

## 0.10.23 — 2026-12-11

### Fixed
- **A file that vanished from `.git` during the copy stopped the run on a Mac.** Reported from a worktree
  whose `.git` held a tool's short-lived wait files, created and deleted constantly while many sessions
  ran: `[bica] .git sync rsync exited 23: rsync(52649): error: …/.git/review/asks/waits/43025.json: open
  (2) in …: No such file or directory`, then exit 94 and nothing ran. bica has meant to ignore files that
  vanish from `.git` during the copy, but recognised them only by GNU rsync's exit 24. The rsync macOS
  ships (openrsync) exits 23, as for any partial transfer, so on a Mac the harmless case stopped the
  run, and the one retry met the next vanishing file. A `.git` copy now counts as complete when every
  line openrsync printed is something inside the folder being copied that was no longer there: a file
  it could not open, a folder it could not read, or a link it could not read, each with `No such file
  or directory`. Anything else in the output still stops the run.

## 0.10.22 — 2026-12-09

### Fixed
- **A sync ended part-way through a transfer left its staged files on the remote for good.** Found as
  42 GB in four folders under the remote's `~/.mutagen/staging`, each from an interrupted first sync of
  a large checkout, on a machine with 35 GB free. Mutagen stages files in
  `staging/<identifier>-beta` while it transfers them and keeps the folder when a session is ended
  mid-transfer; bica's cleanup since 0.8.15 removed the session's two cache files and nothing under
  `staging`. It now removes the session's `-alpha` and `-beta` staging folders as well, on both
  machines, wherever it removes the caches: at the end of a run, on `bica stop`, and from the watcher
  that tidies up after a run that was killed. Only the exact folders of a session bica has just ended.
  - Folders left by earlier versions stay. They are safe to delete when `mutagen sync list` shows no
    session with that identifier on any machine that syncs to the remote.

## 0.10.21 — 2026-12-08

### Fixed
- **A run could print its `exit codes:` line and never exit, holding the lease.** Reported against 0.10.20: a
  three-command `bica run` finished all three within 37 seconds, printed its summary, and was still running an
  hour later. Every later run from that checkout was refused with exit 98 because the finished run still held
  the workspace, and `bica cancel --force` signalled the client without ending it. The client was waiting on
  the ssh call behind the report it makes after the summary. The remote end of that call had exited, the
  remote sshd never collected it, so ssh had the end of its output and no exit status, and waited for the
  status: the same remote fault as the one 0.10.11 was for.
  - **The idle limit from 0.10.11 had stopped applying.** It was passed as `ChannelTimeout=session=120`.
    OpenSSH 10.5 gives a command's session the type `session:command`, which `session` does not match, and
    ssh accepted the option without a word. It is now `session*`, which matches both. Measured against a
    session made silent on purpose: with OpenSSH 10.5p1 `session=3` waits for the command, `session*=3`
    closes it after 3 s, on its own connection and on a shared one alike.
  - **The shared connection's socket has a new name again,** so this build never joins one opened by 0.10.20
    or earlier, whose sessions the limit does not reach. A connection with a stuck session never closes,
    because the stuck client keeps it in use, so reusing it would have kept the fault for good.
  - **The report after the summary gives up after 20 seconds** and then says nothing, whatever ssh does. The
    client waits for it without handling signals, so this is also what lets `bica cancel --force` end a run
    caught there.
- A test runs the idle limit against the ssh that is installed, where the existing ones only checked the
  option bica passes. It uses a throwaway sshd on Linux, or the host in `BICA_TEST_SSH_HOST`; macOS's sshd
  will not serve an unprivileged user, so there it needs the host.

## 0.10.20 — 2026-12-07

### Fixed
- **A tunnel that restarted its command could run it in a workspace that no longer held this checkout,
  and then sat listed as running while serving nothing.** Reported against 0.10.17: two detached
  `--restart=on-demand` tunnels lost their link over a weekend. The first client afterwards made each
  restart its command, which exited 1 (`ERR_MODULE_NOT_FOUND` for a source file in one, for a package
  in the other) because another run had since put a different tree and a different install in the
  shared workspace. `bica tunnel --list` showed both with a live pid, every client timed out,
  `--restart` refused because the tunnel was running, and `--stop` removed the record `--restart`
  needs.
  - **A restart syncs the checkout first**, as the first start does, and reinstalls when the workspace
    was last installed from a different lockfile. The install check is made for every package manager
    the repository uses, at the first start too: `bica run` chooses it from the command's first word,
    which for a tunnel is `node` or `env` and matched nothing.
  - **When a run holds the workspace at that moment**, a run from this checkout lets the command start
    without syncing, since the workspace holds this checkout's tree as that run pushed it; a test run
    calling a server that had gone idle is the ordinary case, and waiting for the workspace would be
    waiting for the run that is waiting for the server. A run from another checkout puts the start
    off: the client is refused at once, and it is not counted towards the ten failed starts after
    which a tunnel gives up. Runs record themselves in `.bica/running/` for this.
  - **`bica tunnel --list` says when a tunnel's last start failed**, with the time and the reason,
    until a start next serves. A tunnel that gives up keeps its record, with the reason.
  - **`bica tunnel --restart <socket>` replaces a tunnel that is still running.** It syncs before it
    stops the old one, so a refused sync leaves that one alone.
  - **`bica tunnel --stop` prints the command that starts the tunnel again**, since the record it
    removes was the only place that line was kept.
- **A detached tunnel ignored `--ready-when`.** The flag was not passed to the background process, which
  fell back to probing the socket. The record now keeps `--ready-when` and `--ready-timeout`, so
  `--restart` rebuilds a tunnel with them as well.
- `bica tunnel --detach` reports a command that failed to start as soon as the tunnel records it, with
  the reason, where it used to wait out the whole ready timeout for a tunnel that stays up to retry.

### Changed
- An on-demand restart takes the workspace lease for the length of a sync, a second or two when nothing
  has changed. A `bica run` that starts in that moment is refused (98) as by any other run.

**Affects another version:** a tunnel started by an older bica has no `--ready-when` or `--ready-timeout`
in its record; `--restart` on it uses the defaults, as before.

## 0.10.19 — 2026-12-07

### Fixed
- **An ordinary `bica run` deleted files its own command created, about a second after they were written.**
  A script that wrote `.prof-watch-canary/alive` and then watched it saw it gone after one second, and the
  run exited 0 with no warning; the same script under `--write-back` kept it for two minutes. An edit the
  command made to a tracked file was put back the same way. ESLint `-o` followed by a step that reads the
  output, or any build that writes a file git does not ignore, lost its intermediate files mid-run.
  - **What it was.** A single-command run kept its Mutagen session live for the whole command. The session
    is `one-way-replica`, so anything in the workspace that the local tree lacks is a difference, and it
    removed it. The notice that names what a command wrote lists files newer than a marker, so a file
    that was created and then deleted left nothing to name.
  - **Now.** The session is flushed and then paused before the command starts, and ended when the run is
    over as before. A session that cannot be paused is ended instead; if neither works the run says the
    sync is still live. Measured with Mutagen 0.18.1 between two local folders: live, a new file was gone
    within a second and an appended line was reverted; paused, both were intact after eight seconds.

### Changed
- **An edit made locally while a command runs goes with the next run.** It used to be pushed into the
  workspace mid-command. For a build that was the hazard the pinned path exists to remove, so the notice
  an ordinary run printed about it for compiled projects is gone.
- An ordinary run prints `[bica] workspace <host:path>  run <id>` on stderr, as pinned runs do.

## 0.10.18 — 2026-12-04

### Fixed
- **Generated files the remote made stayed there after the branch stopped having a place for them.** Reported
  twice from acme-web: `bica run pnpm typecheck` failed with `TS2307` inside `ui/src/icons/essentials/`, a
  folder the local tree did not have, and `ls` on the remote listed 362 to 364 `Icon*.tsx` files in it.
  - **What it was.** `generated:` in `bica.yml` names output the remote owns, and bica adds those paths to the
    sync's ignore list so the mirror does not delete them. It never asked git whether the files were still
    ignored. A branch that deleted the `.gitignore` rule, or a worktree on a branch that had moved the icons
    to another package and kept the old declaration (`bica init --from-main` copies it), left the remote's
    files in place for good, and typecheck read them.
  - **What changed.** A `generated:` path is protected only while git, in this checkout, would ignore a file
    there. Asked of git's rules rather than of the disk, so a fresh clone with no generated files yet is still
    protected. A path git does not ignore is left out of the ignore list and the missing-output probe, and
    bica says so on stderr. If git cannot answer, or the pattern has a character class, the declaration is
    kept as before.
  - **Not changed:** files already on the remote are deleted by the next sync, not by this change alone; the
    first run after upgrading cleans them. A declaration that names the new location is still yours to add.
  - **Looked at and not changed:** the same report said the install check did not reinstall for a package the
    worktree's lockfile declared. The remote's `ui/node_modules/@acme/icons` link was created during that
    run, so the install did happen; what it lacked was generated output in the new place, which the old
    declaration did not name. No fix to the install check.

## 0.10.17 — 2026-12-03

### Fixed
- **A typecheck on a shared remote could pass without checking, or fail on a branch that was right.** Reported
  from six agents running `bica run … --also …` from separate worktrees against one remote: errors about exports
  that the branch's own source defined, right after another branch had removed them, and a 24-second typecheck on
  the branch that removed them. Reproduced against the mini with a two-project `tsc -b`.
  - **What it was.** `tsc --build` calls a project up to date when its newest input is older than its output.
    `dist` is ignored by the sync, so it stays on the remote from whichever tree built last, and the pinned push
    (`--also`, `--write-back`, `--detach`) keeps each file's local mtime, so the next branch's source arrives
    *older* than that output. The run exited 0 in a second without checking, or checked a newer file against the
    other branch's declarations. The live session, a plain single `bica run`, was never affected.
  - **What changed.** A pinned push now stamps the files it delivered with the remote's clock whenever
    `sync.ignore.paths` leaves a build-output directory (`dist`, `build`, `out`, `lib`, `.next`, `.turbo`) on the
    remote. That repair already existed, but only for repos with `artifacts:`, a toolchain, a build directory or a
    Rust target. The limit on how many files it will stamp is 20000, up from 2000; above it, it skips, as before.
  - **Passing typechecks before this are weaker than they look** when they ran through `--also` on a remote
    another tree had built. Re-run them.
  - **Not changed:** a file whose size is unchanged and whose only difference is its time is still not stamped,
    so a same-size edit that arrives with a branch switch can be skipped. Write-up in `docs/research.md`.

## 0.10.16 — 2026-12-03

### Added
- **`bica init --from-main` sets up a new git worktree from the main checkout.** `bica.yml` and `.bica/local.yml`
  are gitignored, so every worktree starts without them, and agents running from several worktrees at once each
  had to work out that `bica run` was refusing for want of a file and then pass the host and path by hand.
  - **The errors say so.** A missing `bica.yml` now names the path that is missing, and in a linked worktree whose
    main checkout has one, says where to copy it from. A missing host says the same when the main checkout's
    `local.yml` has one.
  - **`--from-main` copies both files; `--from <checkout>` copies from any checkout.** It never overwrites a file
    that is already there, and says which it copied, which it kept and which the source did not have.
  - **Copying `local.yml` points the worktree at the main checkout's remote path.** That is the shared workspace:
    runs take turns on it under the lease, and each run's push replaces what the other left. The command says so;
    edit `remotePath` for a workspace of its own. Nothing is copied unless asked for, so a worktree still gets its
    own default path (named after its folder) until then.

## 0.10.15 — 2026-12-03

### Fixed
- **A checkout whose folder name starts with a digit can sync.** Found when agents ran `bica run` from git
  worktrees named after their PR numbers (`9927`, `10862`, `8970`): the run failed before it synced anything with
  `invalid synchronization session name (9927-e5b5b2b4): name does not start with Unicode letter`.
  - **What it was.** The sync session is named after the checkout's folder plus a hash of the workspace, and
    Mutagen refuses a name that does not start with a letter. A folder name starting with anything else now gets
    `s-` in front. A name that already starts with a letter is unchanged, so no existing session is renamed.
  - **A sync that cannot start exits 94, not 1.** Nothing was synced and nothing ran, so it is not a verdict on the
    code; 1 read as a failing check to a caller that looked only at the exit code.
  - **Not explained:** the report saw runs from digit-named folders succeed before one failed. Nothing in bica
    treats a first run differently, so those earlier successes are unaccounted for.

## 0.10.14 — 2026-11-29

### Added
- **`BICA_ARTIFACTS=0` leaves one run's `artifacts:` on the remote.** Asked for by a repository whose
  `artifacts:` names a 277 MB debug binary and whose job queue syncs every job through a pinned run: a
  `cargo check` or a test run copied that binary home each time a build had changed it. Nothing per run
  turned it off; `BICA_RETURN_FLOW=0` covers return-flow only.
  - The run says it skipped them (`BICA_ARTIFACTS=0: not bringing home …`), and a pinned run takes no
    snapshot of them before giving the workspace back.
  - Read where the copy happens: for a detached run, by `bica wait`.
  - **Not changed:** the list as parsed, so `bica doctor`, the unprotected-artifact warning before a run
    and the mtime repair (which `artifacts:` turns on) behave as before.

## 0.10.13 — 2026-11-25

### Fixed
- **`bica tunnel` syncs the checkout before it starts its command.** Raised against 0.10.12: a tunnel started
  after an uncommitted local edit ran the parser from the remote's copy, which still had the line the edit had
  fixed, and the server spun at 99% CPU in that loop while every request waited. Both checkouts were at the same
  commit; the remote copy was simply whatever the last `bica run` had sent.
  - **What it was.** A tunnel deliberately synced nothing, on the reasoning that its client names the socket after
    a digest of the server's source, so a stale server would never be found. That guards against an old server,
    not an old tree: the new server was started from the old files under the socket name the edited source asked
    for, so the client found it.
  - **What changed.** Before starting its command a tunnel now makes the same pinned push a `bica run` makes, with
    the torn-tree refusal, `git.sync` and the mtime repair, under the workspace lease, and gives the lease back as
    soon as the push is done. `bica run` still works while a tunnel is up.
  - **A tunnel started while a run holds the workspace is refused with 98,** as a second run is, and nothing is
    started. `--detach` and `--restart <path>` sync in the foreground, where that refusal can be read.
  - **Not changed:** a later `bica run` still syncs over a running tunnel's workspace, and a `--restart=on-exit` or
    `on-demand` restart starts the command again on whatever the workspace holds by then.

## 0.10.12 — 2026-11-23

### Fixed
- **Return-flow no longer tries to delete directories.** Raised against 0.10.11: one `bica run` printed a
  dozen `rsync(…): warning: …/acme-web//./ui/scripts: not empty, cannot delete` lines for tracked
  source directories that existed on both sides, with nothing saying which rsync or which direction.
  - **What it was.** The pull after a run (and the push before it) copied with `--delete` and
    `--prune-empty-dirs`. Pruning drops from the sender's list every directory without a snapshot or log in
    it, which is nearly all of them, so the receiver set out to delete them all. The files inside were
    protected by return-flow's whitelist and survived, which is the warning; **an empty directory had
    nothing to protect it and was removed**, from the checkout on the pull and from the workspace on the
    push. Tracked files were never at risk. The warning was printed on every run but captured, and shown
    only when the rsync failed for some other reason, which is why it looked intermittent.
  - **What changed.** Both transfers now copy without `--delete`. bica then lists both sides and removes,
    by name, only the files that match a pattern and that the other side no longer has, followed by the
    directories that removal left empty. Every other directory stays, including an empty one, and every
    file removed is named in a line saying which transfer removed it and where.
  - **A copy that fails removes nothing,** and its error names the transfer and its direction:
    `return-flow pull (remote → here)` or `return-flow refresh (here → remote)`.
  - **The last obsolete snapshot is now removed.** When the sender had no return-flow files at all, the rsync
    macOS ships skipped deletion entirely, so a snapshot deleted on the remote stayed here.
  - **Receiver-side protect rules were tried and do not work here.** With openrsync, `P */` or `-r */` in
    any position switched off deletion altogether.
  - Costs one extra listing of the remote per push and per pull, under a second on `acme-web`.

## 0.10.11 — 2026-11-23

### Fixed
- **A sync whose remote end has gone no longer waits for ever.** Raised against 0.10.10: seven `bica run`s from
  different worktrees, started within a minute of each other, sat for more than two hours in their `.git` rsync
  at no CPU, printing nothing. The remote half of each had exited and the remote sshd had not collected it. Ten
  finished sessions were still held by the shared connection's sshd twelve hours later, and a new session over
  it was refused. The connection itself was healthy and answered keepalives throughout, which is all
  `ServerAliveInterval` tests, so nothing on either side had a reason to stop. Every shared ssh call and every
  rsync now carries ssh's `ChannelTimeout`: a session that exchanges nothing for 120 seconds is closed and its
  client exits 255. A `.git` sync ended that way is retried once, as any failed one is, and then stops the run
  with the exit that says nothing ran.
  - **Why the remote sshd stopped collecting sessions is not known.** Fourteen sessions at once over one
    connection and twelve concurrent rsyncs of 148 MB both ran clean afterwards: sessions past `MaxSessions`
    are refused and ssh opens its own connection. The fix is for the waiting, not for the cause.
  - **Silence is not proof of death,** so the limit is long. rsync is quiet while the sender walks a large
    tree and while the receiver deletes one. `BICA_SSH_IDLE_SECONDS` changes it and `0` turns it off.
  - **The failure says what may have happened.** ssh prints nothing when it closes a silent session and rsync
    says only `unexpected end of file`, so an exit of 255 from a sync now names the limit and its variable.
  - **rsync's `--timeout` was tried and does not work here.** The rsync macOS ships reports `poll: timeout` and
    then waits for its ssh, which is the process that is stuck.
  - **An ssh without `ChannelTimeout` is left as it was.** bica asks the installed ssh once per run whether it
    takes the option; `IgnoreUnknown` on the command line would have displaced the one in `~/.ssh/config`.
  - **The shared connection's socket has a new name,** so this build never joins one opened by an older
    build, whose sessions have no limit. Both can be open at once; each closes 60 s after its last use.
  - **The heartbeat was exposed to the same wait.** It sends one beat at a time over the shared connection, so
    one beat that never returned would have stopped all later ones, and the remote ends a leased command
    after eleven minutes without a beat. It is covered by the same limit.

## 0.10.10 — 2026-11-19

### Fixed
- **A remote workspace path that is a symbolic link now works.** Raised against 0.10.9: after checkouts were moved
  to another volume, `~/code/NAME` became a link to `/Volumes/.../NAME`, and every plain `bica run` into it ended
  with exit 94. Mutagen will not open a synchronization root that is a link, however the path is written (a
  trailing slash, `/.` and a doubled slash all fail the same way, checked); 0.10.7 reported that error properly,
  and this is the fix for it. bica now asks the remote whether the path is a link and, if it is, uses the
  directory it leads to, saying so in one line. Queued and pinned runs, which never used Mutagen, were not
  affected before and are not now.
  - **The real path names the workspace.** The lease, the install records and the run records follow it. A
    checkout configured with the link and another configured with the real path used to be two workspaces
    that could run into one directory together; they are now one. The cost is one reinstall on the next run
    into each workspace that was reached through a link, since its records were filed under the link.
  - **Only a link at the end of the path is resolved.** A link higher up opens without trouble, and rewriting
    every workspace whose home directory is a link would rename each for nothing.
  - **One extra ssh round trip per command, at most,** remembered for the rest of that command, with a
    10-second limit. If the host cannot be reached the configured path is kept and the failure is reported by
    whatever runs next, as before. `BICA_RESOLVE_REMOTE_LINKS=0` turns the check off.
  - **Not changed:** `.bica/local.yml` still holds what you wrote, and anything outside bica that keys on that
    string, such as a job queue, keeps working with it.

## 0.10.9 — 2026-11-19

### Fixed
- **`bica run --write-back` brings home a snapshot the command rewrote.** Raised against 0.10.8:
  `bica run --write-back pnpm test:run <file> -u` updated two `.snap` files on the remote, exited 0, and copied
  neither home, with no "Copied back" line and no notice that files were written. A run of the same flag minutes
  earlier copied 34 files home. The write-back check leaves out the return-flow patterns (`**/__snapshots__/**`,
  `**/*.snap`, `*.log`) because the return-flow pull carries them, so as not to name a file twice. Pinned runs,
  which `--write-back` implies, do not pull return-flow unless `--return-flow` is passed, so those files were
  left out by the check and carried by nothing. They are now left out only when the pull will run. Without
  `--return-flow` a rewritten snapshot is copied back like any other file the run wrote; with it, the return-flow
  pull still carries it and it is named once.

## 0.10.8 — 2026-11-19

### Fixed
- **A failed pinned sync now quotes rsync's own error lines.** Raised against 0.10.6: a pinned sync exited 23 and
  the message read "217290 earlier characters omitted" followed by a list of files, then "remote command exited
  1". rsync says why it failed on stderr, as it goes, and then lists the files it transferred on stdout. bica
  joined stderr in front of stdout and kept the last 2,000 characters of the whole, so a long file list pushed
  every error line out of the message. The two streams are now quoted separately, a short stretch of the file
  list first and the error stream last and given the room. The reason run 80046 failed was in the part that was
  cut, and is not recoverable from the saved log; the next failure of that kind will show it. This applies to
  every message built from a failed child's output, not only rsync's.

## 0.10.7 — 2026-11-19

### Fixed
- **A sync that cannot open its remote folder now stops and says why, instead of reporting a scan that keeps
  restarting.** Raised against 0.10.6: `bica run true` in a freshly seeded worktree printed "Scanning the tree ...
  the scan has restarted 13 times without sending anything" for five minutes and never ran the command. The scan
  was not restarting and the tree was not large. Mutagen could not open the remote root
  (`unable to open synchronization root: too many levels of symbolic links`, the remote path being a link to
  another volume), retried every five seconds, and reported that error on every poll; bica read the status,
  which alternated between two words, and never read the error. The wait now reads it. The progress line shows it
  at once, and the same error standing for 45 seconds with nothing sent ends the run with exit 94, the error
  quoted, and what to check. An error that clears, as a dropped connection does, is still waited out.
  Not established: why other worktrees, whose remote paths are links of the same kind, sync. The link itself is
  therefore named as the thing to check, not asserted as the cause for every such setup.
- **The "restarted N times" count is now a count of scans that began again.** It was a count of changes in the
  progress numbers, which also move when a phase changes or a counter steps, so it said "restarted" about a
  session that had not scanned anything. A tree scanned once now reports none.
- **The live sync no longer sends `.bica/` to the remote.** It holds the ssh host, the generated project file,
  the lock naming the running session and the live-run marker, and bica rewrites them while the sync is running.
  Pinned runs always left it out; the live session did not. It is added to the ignore list unless the repository
  already ignores it. The remote reads none of it. This was not shown to cause the stall above.

- **A workspace path that is a symbolic link is no longer read as "empty".** Found while reproducing the above:
  the emptiness probe ran `find` on the path without following it, so for a link it listed nothing, successfully,
  and bica printed "Seeded the empty remote workspace in one transfer" and bulk-copied over a workspace that held
  a full tree. This is the 0.10.6 failure again by another route, and every run into a linked path took it.
  The probe now follows the link (`find -H`). Checked on the mini: without it a linked, populated workspace
  lists nothing; with it, the first file.

### Not fixed
- A run killed by `timeout` (SIGTERM) leaves its sync session running; the next run clears it ("was not shut down
  cleanly"). Seen while reproducing the above.

## 0.10.6 — 2026-11-18

### Fixed
- **A failed listing of the remote workspace is no longer read as "the workspace is empty".** Raised against
  0.10.5: a run printed "Seeded the empty remote workspace in one transfer" into a workspace that held a full
  checkout and a 204 MB build. The emptiness probe printed `empty=yes` whenever `find` printed nothing, and a
  `find` that failed prints nothing just as an empty directory does. The probe now checks `find`'s exit status
  and answers `empty=unknown` for a failed listing, which skips the bulk copy and leaves the workspace to the
  sync, as the code's own comment had always said it did. The cause of the failed listing in that run is not
  known; the earlier ssh logs the report points at are from 16:30, not from the failed run.
- **A scan that keeps starting over no longer holds `bica run` for ever.** The same run printed "Scanning the
  tree" about a thousand times over 3 h 14 m and sent nothing. Both stall budgets restarted whenever anything in
  the progress changed, and a scan that finishes a pass with different counts and begins another changes it every
  time. The wait now also ends after 30 minutes in which no further file was staged, whatever else changed: exit
  94, naming how many times the scan restarted, with nothing run. The progress line says so while it is happening.

### Not fixed
- The same report's orphaned client kept the workspace lease after being killed. The cause is not found yet.

## 0.10.5 — 2026-11-18

### Added
- **`bica run --reconnect`: stay attached to a long run's output, and keep the command through a dropped
  connection.** Raised against 0.10.0: a connection reset as a seven-minute build finished lost the
  job that was to follow it, because an ordinary run ends its command when its connection goes. With
  the flag the command is started detached, exactly as `--detach` starts it, and bica then shows its
  output; if the connection drops it says so, opens a new one and carries on from the byte it had
  reached, so nothing is lost or shown twice. When the command ends it exits with the command's own
  code, brings `artifacts:` home and gives the workspace back, as `bica wait` does. Opt-in, because the
  rule that a dropped link ends the command is what stops abandoned builds holding the workspace.
  A bica killed outright (`kill -9`) still ends the command through the same watchdog an ordinary
  run has, and Ctrl-C and SIGTERM end it too. If the host stays unreachable for five minutes bica
  stops watching and exits 95, leaving the command running and the workspace leased for `bica logs
  --follow` and `bica wait`. One command; not with `--write-back`, `--return-flow` or `--detach`.
  stdout and stderr arrive as one stream, as for `bica logs`. Exercised against the mini: a run
  whose follower connection was cut mid-run delivered all 40 of its lines once and in order and
  returned its exit code, and a run whose bica was killed with `kill -9` had its command ended and its
  claim cleared within about fifteen seconds. The give-up path is covered by tests only.

### Fixed
- **A lost connection no longer keeps the workspace leased once the remote has confirmed nothing is
  left running.** Raised against 0.10.0: a run whose connection dropped said "nothing of it was still
  running", then in the next line that bica was "ending its remote command in the background" while the
  workspace stayed leased, so the next run was refused (98) for a command that was already gone. The
  lease is still kept when the command's end could not be confirmed (the host did not answer, a command
  was killed by a signal, or only some of several lost commands were confirmed), because there it guards
  something. The lease-kept notice is no longer printed when it is released. Files a lost command wrote
  are still described as possibly partial.

## 0.10.4 — 2026-11-10

### Fixed
- **A run's snapshot no longer copies a whole directory because an artifact links to it.** Raised against
  0.10.3: on the remote, `~/.bica` grew to about 15 GB for a few minutes on a run that brought 4 KB home,
  and the remote's free space dropped under a caller's floor. The snapshot copies an artifact the way the
  pull reads it, following links, so a link inside an artifact (or the artifact itself) to a large
  directory had all of that directory copied every run. The run now sees such a link first, says so,
  copies nothing, and keeps the lease through the copy home as it did before 0.10.3. Links to files are
  still followed and snapshotted. `--write-back` and `--return-flow` snapshots never followed links and
  are unchanged. Not exercised against a real remote.

## 0.10.3 — 2026-11-09

### Changed
- **A pinned run gives the workspace lease back before it copies files home.** Raised against 0.10.2:
  a run that brought 4163 preview files home held the lease for the whole copy, and the run chained
  after it was refused twice with 98. Releasing first would have let the next run's sync overwrite the
  files while they were being read, so the run now takes a snapshot of what it is bringing home on the
  remote (one rsync on the remote's own disk, under the lease), releases, copies from the snapshot and
  removes it. Covers `--write-back`, `--return-flow` and `artifacts:`. If the snapshot cannot be taken
  the lease is kept through the copy as before. Live runs and `--detach` runs are unchanged. The
  snapshots live in `~/.bica/stage` on the remote, one directory per run; one left by a run that died is
  removed by the next run that takes a snapshot, a day later. Not exercised against a real remote: the
  script is run under `sh` in the tests, and a run that brings files home should confirm it end to end.

## 0.10.2 — 2026-11-08

### Fixed
- **A "workspace in use" refusal no longer prints the holder's whole command.** Raised against 0.10.0:
  a caller that starts its jobs with the job spec on the command line (about 15 KB for a shot list)
  sent all of it to every run refused while that job held the lease, and a session re-reads its tool
  output on every later call. The refusal, and the holder's description in `bica cancel`, now carry the
  first 120 characters of the command and its size, on one line. The full command is still in the
  claim's sidecar on the remote.

## 0.10.1 — 2026-11-05

### Changed
- **A run ended by SIGTERM or SIGHUP now says what it can about where the signal came from.** Raised
  against 0.10.0: two `bica run pnpm test:ci:changed` runs, started in the background from an agent's
  shell, ended part-way through with "SIGTERM received" and exit 144, no test failing, and nothing to say
  who had sent it. Node does not expose a signal's sender, so bica still cannot name one and does not
  guess. It now prints how long the run had been going, the chain of processes that started it (nearest
  first, bica's own launcher layers left out), whether that parent had already gone, and that exit 143 /
  129 is a stop rather than a test result. The only thing in bica that sends a run SIGTERM is
  `bica cancel --force`, and the message says so. The 144 in the report is the caller's, not bica's: bica
  exits 143.

### Fixed
- **A run killed by SIGTERM or SIGHUP no longer stands down its backstop when the remote cancel did not
  go through.** Raised against 0.10.0: a multi-command run was sent SIGTERM, printed "ending the remote
  command and releasing the workspace" and exited, and for more than eight minutes every later run was
  refused (98) because the remote command and its lease were still there. The run's cancel is one ssh
  round trip, and the signal that stopped the run usually reaches that ssh too, so the cancel failed; the
  background watcher that exists to cancel from its own connection had been disarmed regardless. It is
  now disarmed only once the remote confirms the claim is cleared, gone, or another run's, and the run
  says when it is leaving the job to the watcher. This is inferred from the code and the report; the
  incident's own ssh was not captured, so a real run that still leaves the lease behind should be
  reported with `BICA_DEBUG` output.

## 0.10.0 — 2026-11-03

### Added
- **The remote now limits how many runs execute at once, and the rest wait their turn.** Raised after
  five checkouts ran vitest and eslint on one ten-core mini at a load of fifty: nothing was broken, but
  runs that take seconds alone took ten minutes, and agents whose tool calls time out at ten minutes
  read that as failure. The workspace lease is per directory and cannot see this. The limit is a third of
  the remote's cores (at least one), first come first served, counted per run (the commands of an
  `--also` run share a slot) and across every checkout and machine using the remote. A queued run says
  where it stands, holds its workspace (a busy workspace is still refused with 98 at once) and has its
  files synced already; Ctrl-C, SIGTERM, the heartbeat, `bica cancel` and `--detach` all work on it
  as on a running one, because the wait is in the run's own script. A slot is held while the run's
  process group exists, so a killed run or a reboot gives it back with no cleanup. `bica queue` lists
  who is running and who is waiting. `BICA_MAX_RUNS=<n>` or `maxRuns: <n>` in `.bica/local.yml` sets
  the limit; `0` or `off` removes it. Only the user's command waits: the install and the
  generated-output repair do not take a slot.
  A bica older than this neither waits nor is counted, so the limit holds for the runs that know about
  it. The state is `~/.bica/queue` on the remote, which older versions never read.

## 0.9.5 — 2026-11-03

### Changed
- **bica now says that environment variables set in the shell are not sent to the remote.** Reported
  against 0.9.4: `E2E_PW_DEPLOYMENT=develop-preview bica run ...` never reached the command, the suite
  fell back to a local backend, and the only symptom was `connect ECONNREFUSED 127.0.0.1:8444`. Not
  forwarding is deliberate (copying the environment would carry credentials, `PATH` and `HOME`), and
  `env: [NAME, ...]` in `bica.yml` has always been the way to send a variable, but only the README said
  so. `bica run --help` now does, and a failed run in a project with no `env:` list ends with one line
  naming it. Nothing is forwarded differently. An assignment inside the command
  (`bica run FOO=bar env`) is still run as a program called `FOO=bar` and exits 127.

## 0.9.4 — 2026-11-02

### Fixed
- **A command whose connection drops is now ended on the remote, under the shell it really runs in.**
  Reported against 0.9.3: one command of a six-command `--also` run lost its ssh to a SIGTERM, and its
  `timeout`-wrapped `pnpm test:ci:changed` went on running on the shared mini (twenty processes, load
  27 on 10 cores). 0.9.2's teardown walked the run's descendants and signalled them with
  `kill -TERM $pids`, which `sh` splits into one argument per pid and `zsh`, the login shell bica runs
  commands under, does not: under `zsh` it was one invalid pid, so the watchdog that ends a command
  when its connection closes signalled nothing beyond its own group. 0.9.2's tests and its check on the
  mini ran that code under `sh` (and a single command, whose cleanup goes through `sh` too), which is
  why they passed. The list is now split by a command substitution, and the tests run the watchdog
  and the teardown under both shells. Checked against the mini: a six-line `--also` run with
  `timeout 150 sleep` killed at its ssh left the processes running on 0.9.3 and left nothing here.
- **A dropped connection also ends that command from the client.** The remote watchdog is the first
  line; as a second, bica now asks the remote to end the dropped command's processes over a connection
  of its own (15 s limit), guarded on the run id, and only that command: each command records its
  process group beside the lease in `<claim>.pid.<label>`, so the other `--also` commands are left
  alone. The message then says what happened (ended, nothing left, or could not reach the host and
  `bica cancel` ends it) in place of "unknown whether it is still running". Files named
  `<claim>.pid.*` are removed with the lease; an older bica leaves them for the next claim to
  overwrite, harmlessly.
- **`--write-back` after a lost connection says some files may be partial.** The files come from the
  whole workspace, so a half-written coverage folder from the dropped command arrives with the finished
  commands' output. It cannot be told apart, so the run now says so rather than letting it look like a
  result.

## 0.9.3 — 2026-11-01

### Fixed
- **A signal sent to `bica` now reaches the run.** The `bica` command is a small launcher that starts
  the real CLI as a child process, and it waited for it with a call that blocks the launcher, so a
  SIGTERM sent to `bica` (a local `timeout 900 bica run ...`, an agent tool's cleanup, `kill`) ended the
  launcher alone. The CLI kept running with the remote command and the workspace lease, orphaned, until
  the remote's idle watcher ended it about eleven minutes later. The launcher now passes SIGINT, SIGTERM
  and SIGHUP on to the CLI, whose handlers end the remote command and release the lease, and exits with
  the CLI's status, or 128 plus the signal number if the CLI died of one. Checked against the mini with
  `timeout 150 sleep 7777`: signalling the old launcher left the command and the lease; signalling this
  one printed "SIGTERM received" and left nothing.

## 0.9.2 — 2026-10-31

### Fixed
- **A cancelled run no longer leaves `timeout`-wrapped commands running on the remote.** Every way
  bica ends a remote command (a run killed with SIGTERM, `bica cancel`, a dropped connection, the idle
  heartbeat) signalled the shell's process group. GNU `timeout` moves itself and its child into a group
  of its own unless given `--foreground`, so `bica run timeout 900 ./viewer` reported the command ended
  and left the viewer running, holding the GPU, after the workspace had been released. The same
  applies to anything else that makes its own group (`setsid`, a shell with job control). Teardown now
  also signals the shell's descendants, found by parent pid before anything is signalled, since after
  that nothing links them to the run. Checked against the mini with `timeout` from Homebrew coreutils:
  the installed 0.9.1 left `timeout` and `sleep` running after SIGTERM; this build left nothing, and the
  same held for `bica cancel --force` and for killing the local ssh. Not covered: a child that
  double-forks and detaches from its parent.

## 0.9.1 — 2026-10-31

### Fixed
- **A long run no longer undoes what you did to your `*.log` files while it was going.** The pull at
  the end of a run mirrors the remote's copies of the return-flow files over the local tree, and those
  copies were made when the run began. Logs deleted during a long build came back, and a log created
  during it was removed, with no copy anywhere else (reported: a 1,180-line comparison log, gone). The
  pull now compares the local files with a snapshot taken as they were sent, and leaves alone any that
  were created, deleted or rewritten since; it says which. Files only the run touched on the remote
  still come home as before. Applies to live runs and to `--return-flow` on pinned runs, including
  `--also`.

## 0.9.0 — 2026-10-31

### Fixed
- **Two live runs from one checkout into different workspaces no longer share one sync.** Both wrote
  `.bica/project.yml` and took one lock, so with the first run still going the second was told
  "Remote sync is already running (nothing to start)" and went on to wait for, flush and run against a
  sync that pointed at the first run's workspace. Each workspace now has its own project file
  (`.bica/project-<key>.yml`, with its own lock), its own Mutagen session name (`<name>-<key>`) and its
  own live-run marker (`.bica/live-run-<key>`), where `<key>` is a short hash of `host:path`. The
  marker matters as much as the file: with one per checkout, a dead run's pid could get the live run
  beside it ended as a leftover. Runs into the *same* workspace are still kept apart by the lease.

### Changed
- `bica stop` and `bica monitor` act on the workspace the checkout currently points at, so they need
  the ssh host configured, as `bica start` does. A sync an older bica started is still found:
  `bica stop` falls back to `.bica/project.yml`, and a session without a key in its name is still
  judged by the old `.bica/live-run` marker.
- A sync an older bica left running under the old session name is ended by the next run into the same
  workspace (and by `bica start`, after asking), as any session with another name on the same paths
  is. The old `.bica/project.yml` is left in place and can be deleted.

## 0.8.18 — 2026-10-31

### Fixed
- **`bica run CMD > run.log 2>&1` no longer loses its output.** From inside the checkout, `run.log`
  matches the default return-flow pattern `*.log`, so the pull after the run replaced it with the
  remote's copy, which held only what was there when the run began. rsync writes a temporary file and
  renames it over the original, and the shell went on writing into the old file, which no longer had a
  name. The log held a couple of opening lines, the command's output and `remote command exited` were
  gone, and the exit code was 0. The command had run. A file bica's own stdout or stderr is open on is
  now left out of the pull; every other matching file is replaced as before, and a log outside the
  checkout was never affected.

## 0.8.17 — 2026-10-31

### Changed
- **A run's short ssh calls share one connection.** A no-op `bica run true` opened about seventeen
  ssh connections one after another, the lease probes, the rsyncs, the heartbeat and the artifact
  checks, and each paid a full handshake of 0.3 s to 1.2 s. They now reuse one connection per host
  (`ControlMaster=auto`, kept for 60 s after its last use, in a private folder under `/tmp`), and so do
  the rsyncs, through `RSYNC_RSH`. On the same tree against the same host, the no-op took 3.5 to 6.3 s
  where the previous build took 9.6 to 10.4 s. **The command's own connection is not shared**, nor are
  `bica logs --follow` and `bica tunnel`: bica reads a dropped link from that ssh's own debug output,
  which a client on a shared connection does not print, and the command's remote process lives and dies
  with its connection. `BICA_SSH_SHARE=0` turns sharing off, and an `RSYNC_RSH` you set yourself is
  left alone. A master that dies, or leaves its socket behind, is replaced by the next call.

## 0.8.16 — 2026-10-31

### Fixed
- **A file you edited during a live run is no longer listed as one the command wrote.** The live
  session keeps pushing local edits to the remote while the command runs, so those files were newer
  than the run's marker there, and the notice named them: `This command wrote 4 files on the remote`,
  with advice to `--write-back` what was already at home. A live run now leaves out files whose local
  modification time is after its last flush before the command started, which is when the laptop's own
  edits begin to arrive by push. The command's writes are still named, including ones the session has
  already reverted, and `--write-back` and `--detach` runs, which push once, are unchanged.
- **A finished run no longer says it "left a process running" when the process is its own.** The
  heartbeat watcher that ends an abandoned command sits in the run's process group on purpose. When
  the command returned, bica stopped the watcher but not the `sleep` it was in the middle of, which
  outlived it in that group, and the leftovers check blamed the command: `This run left 1 process
  running on mini: 27690 sleep 15`. The `sleep` is ended with the watcher now.

## 0.8.15 — 2026-10-30

### Fixed
- **Ending a sync now removes its Mutagen cache, on the laptop and on the remote.** Mutagen 0.18.1
  keeps `<identifier>_alpha` on the alpha's machine and `<identifier>_beta` on the beta's, in
  `~/.mutagen/caches`, and does not delete either when a session is terminated. Every `bica run`
  started a session, so every run left a pair: about 1,700 files and 3.5 GB on a laptop in a few
  weeks, and the same on the remote. bica reads the session's identifier before it terminates it,
  and once the terminate has succeeded removes those two files here and, over ssh, on the remote.
  The watcher that ends a killed run's sync does the same. It removes only the two files of a session
  it has just ended, never by age, because the remote's cache folder is shared by every machine that
  syncs into it. `MUTAGEN_DATA_DIRECTORY` is honoured on both ends. Caches left by earlier versions are
  not touched.

## 0.8.14 — 2026-10-28

### Fixed
- **The watchers survive whatever kills bica.** 0.8.12 and 0.8.13 start a watcher per run that ends
  its sync and its remote command if bica dies. They were started detached, which is a new process
  group but still bica's child, and an agent's shell tool or a task runner stopping a job kills the
  whole tree of descendants: the watcher died with the run it was watching. A `pnpm typecheck` ran on
  for fourteen minutes that way, holding its workspace. The watchers are now handed to init as they
  start, so nothing that kills bica's tree reaches them.
- **A command whose laptop has gone away is ended on the remote.** Everything else that ends an
  abandoned command runs on the laptop, so a laptop that sleeps, loses its network or is shut does
  none of it. An attached run now refreshes a heartbeat beside its lease every 30 seconds, and each
  leased command runs with a small watcher on the remote that ends its process group once the
  heartbeat has been quiet for eleven minutes, longer than the run's own connection waits before
  giving up, so a network outage it would have survived does not end it. It stops watching as soon as the lease is no longer that
  run's. Detached runs and `bica tunnel` are not watched, and a bica older than this sends no heartbeat
  and so builds scripts without the watcher.
- **A dropped connection now ends the remote command.** When ssh failed mid-run (exit 95), bica kept
  the workspace leased while the command ran to its end with nobody reading it, and disarmed the
  watcher on its way out. It now leaves the watcher armed, so the command is cancelled from a fresh
  connection once bica has exited. If the host cannot be reached at all, the lease is kept as before.

## 0.8.13 — 2026-10-28

### Fixed
- **A run killed outright no longer leaves its command running on the remote.** Ctrl-C and SIGTERM
  already ended the remote command, and `kill -9` could not: the ssh outlived bica, the command ran to
  its end with nobody reading, and the workspace stayed leased the whole time, so other runs met 98.
  Each run now starts a small detached watcher on its own pid. If the run dies without disarming it,
  the watcher sends the same cancel `bica cancel` does, guarded by the run's id so a workspace another
  run has taken since is left alone. A detached run (`--detach`) gets none, since its command is meant
  to outlive the launcher.

## 0.8.12 — 2026-10-28

### Fixed
- **A sync no longer outlives a run that was killed.** A live run ends its Mutagen session in its exit
  hook, and `kill -9`, an out-of-memory kill or a closed terminal skip that hook. The session then went
  on mirroring the checkout into the remote until somebody ran bica from that checkout again: one kept
  watching for twenty minutes after its run died, recreating a workspace folder while it was being
  deleted. Each live run now starts a small detached watcher on its own pid. When the run is gone, the
  watcher ends that run's sessions, keyed on the project id Mutagen makes afresh for every start, so
  a later run from the same checkout is never touched. Any `bica run` or `bica start` also ends
  sessions, from any checkout and into any workspace, whose recorded run is dead.

## 0.8.11 — 2026-10-27

### Fixed
- **Two spellings of one remote folder are one workspace again.** The lease, the install records and
  the run records are named after the remote path as written, so `~/code/x` and
  `/Users/me/code/x` were two workspaces to bica while being one directory on the remote. The second
  spelling usually comes from `BICA_REMOTE_PATH=~/code/x`, which the local shell expands before bica
  sees it. A worktree running that way and the main checkout, whose `.bica/local.yml` kept the `~`,
  each took their own lease and ran in the one directory at once. The worktree's `--write-back` run
  then copied 32 of the other branch's files home over its own. A path under the local home is now
  read as `~/…`, so both take the same lease and the second run is refused with 98.

  **Affects other versions:** a run on an older bica still names the lease after the expanded
  spelling, so it does not see a lease taken by this one. Update every checkout's bica together.

## 0.8.10 — 2026-10-27

### Added
- **`generated.inputs`: rerun the generator when what it is made from changes.** The generated-output
  check only asked whether anything matching `generated.paths` existed, so a set made from last
  week's inputs passed. Master added two icon SVGs without a lockfile change; the remote kept its old
  `Icon*.tsx`, and typecheck failed with TS2307 on the two components nobody generated. List the
  inputs and bica records on the remote what it last generated from, and reruns `generated.command`
  when the local files differ. The first run after adding them regenerates once.

### Fixed
- **The generated-output check runs after an install too.** It used to be skipped whenever the run
  installed, on the assumption that `postinstall` regenerated everything. Whether it did is what the
  check is for.

## 0.8.9 — 2026-10-27

### Fixed
- **A workspace recreated on the remote installs its dependencies again.** The record of what a
  workspace installed lives outside it, in `~/.bica/installs`, so a workspace removed between runs
  left the record behind. A pinned run creates the directory before syncing, which meant the install
  step never saw it as new and never cleared that record: it believed the old install, skipped
  `pnpm install`, and every command failed with `command not found`, reported as an ordinary exit 1.
  The record is now cleared whenever a run creates the workspace, and is only believed while the
  workspace's `node_modules` actually exists, whatever removed it.
- **Several `pnpm` commands no longer print "Multiple package manager plugins match".** One plugin
  matching three commands was counted as three plugins.

## 0.8.8 — 2026-10-25

### Fixed
- **A sync that was not shut down cleanly no longer stops every later run with 94.** Mutagen marks
  a project as running in `.bica/project.yml.lock` and refuses to start it again while the file is
  there, whether or not its sessions are. A run that died without its exit hook left the file, the
  next run ended the leftover session but not the file, and bica took Mutagen's refusal to mean the
  sync was already up: it printed "Remote sync is already running", waited a minute for a session
  that did not exist, and stopped with 94 and advice to check the network and the disk. When the
  project's sessions are gone bica now clears the file and starts the sync.
- **Another checkout's sync into the same workspace is dealt with before a run, not under it.**
  Checkouts that share a remote workspace are kept apart by the lease, but a Mutagen session is
  outside the lease: one left behind by another checkout went on mirroring that checkout's tree into
  the workspace while the next run used it. A `bica run` now records its pid in `.bica/live-run`
  while its sync is up. Before a run or a `bica start`, another checkout's session whose run has
  ended is stopped, and said so. One started with `bica start`, or by a run that is still going, is
  somebody's live sync and is not bica's to end: the run is refused with **98**, with the two ways
  out -- `bica stop` in that checkout, or a `remotePath` of this checkout's own. Sessions from a bica
  older than this carry no marker and are treated as deliberate.

## 0.8.7 — 2026-10-23

### Changed
- **`*.tsbuildinfo` is ignored by default when `dist` is.** bica has warned about the pair since
  0.8.1, and the warning did not get the line written: acme-web's checkouts printed it before
  every run while a typecheck reported names that exist in no tree, because `dist` belonged to
  whichever checkout sharing the workspace built last and the record of it came from the caller's
  laptop. A bica.yml that ignores `dist` and does not mention tsbuildinfo now gets `"*.tsbuildinfo"`
  added, as a Rust repository gets `target`. A config that mentions it, either way, is left alone.
  `bica doctor` suggests writing it into bica.yml, for teammates on older versions.

  An existing workspace still holds the copies earlier runs sent, and an ignored file is no longer
  deleted by the sync; remove them once (see the README's "Sync ignores and TypeScript `dist/`").

## 0.8.6 — 2026-10-23

### Fixed
- **A `.git` sync that did not complete stops the run.** It was best-effort, so a failed copy
  printed a warning and the commands ran anyway, against a repository with missing refs. From a
  worktree a failed first pass also skipped the overlay of the worktree's own state, so
  `test:run:changed` and `lint:changed` failed on `unknown revision 'origin/master...HEAD'` and
  were reported as ordinary exit 1s. The run now stops before anything runs, with **94**.
- **git's transient files are no longer copied.** Another git process in the same repository
  creates and removes `index.lock` many times a second, and one that vanished mid-copy failed the
  sync with rsync exit 23. `*.lock` and git's temporary pack files are excluded, stale locks an
  earlier sync left on the remote are deleted, a file that vanished (rsync 24) counts as a complete
  copy, and any other failure is retried once before the run is stopped.

## 0.8.5 — 2026-10-23

### Fixed
- **The `--also` watchdog no longer kills healthy commands on a loaded remote.** 0.8.2 gave each
  command a watchdog that reads the connection's pipe and ends the command when it closes. The
  command shared that pipe as its stdin, and so shared its flags, and Node sets `O_NONBLOCK` on a
  pipe it reads. When `pnpm` or `vitest` got there before the watchdog's `cat` reached its `read`,
  `cat` failed with `Resource temporarily unavailable` and the watchdog killed the command. At load
  37 that ordering is likely, and a test run died four seconds in having printed nothing. The
  command now gets `/dev/null` for stdin, and the watchdog retries a failed read instead of taking
  any failure as the connection ending.
- **A command killed by a signal on the remote is reported as such, under 95.** ssh logs
  `Exit status -1` when no status comes back, and bica read any `Exit status` line as the command
  answering for itself, so a killed command surfaced as a silent `=255` that looked like a verdict.
  It now says the command was killed and has no exit code of its own. 95 now covers both ways a
  result can fail to come back: a dropped connection, and a command killed on the remote.

## 0.8.4 — 2026-10-22

### Fixed
- **A lease from before the remote's last restart is void.** A hard reboot of the remote left seven
  leases whose runs had died with it. They were judged by their remote process numbers, which a
  reboot hands out again from the bottom: one named groups 798–801 while the rebooted remote was at
  539 and climbing, so the first long-lived process to draw one of those numbers would have wedged
  that workspace at 98 indefinitely, and `bica cancel` would have signalled it. The remote now
  reports its boot time alongside its clock, and a lease stamped more than 30 seconds before it is
  broken by the next run and cleared by `bica cancel` without a signal. Applies to leases written by
  earlier versions too, since it reads the start stamp they already carry.

## 0.8.3 — 2026-10-22

### Fixed
- **A build whose artifacts did not come home no longer exits 0.** A copy that died on
  `rsync: unexpected end of file` was reported in a dimmed line and the run exited 0, with the
  local binary still at its old timestamp; the caller launched it and reported a change that was
  not in it. A run whose command passed now exits **93** when any `artifacts:` entry could not be
  brought home, the failure is a warning that names the local copy as stale, and `bica wait`
  answers the same way for a detached run. A failing command keeps its own code, and an artifact
  the remote has not got is still not a failure.
- **`bica --help` lists every exit code that is not a verdict on the code**, not only 96 to 98.

## 0.8.2 — 2026-10-22

### Fixed
- **A dropped connection no longer leaves its command running on the remote.** Each command of an
  `--also` run now has the watchdog `bica tunnel` already used: when its connection closes, the
  remote ends that command and everything it started. It had been left out on the reasoning that
  test suites print constantly and so die of `SIGPIPE` on their own. Not all of them print — a
  typecheck is silent until it finishes — and a dropped run left 25 processes behind, one of them
  holding the port the next run's Storybook tests needed. The watchdog now signals the command's
  whole process group rather than the one pid it started, which for a `pnpm` script was `pnpm`
  itself, with the node processes doing the work underneath it.
- **The watchdog works under `sh` and `bash`.** It read stdin from a background job, which POSIX
  shells hand `/dev/null` when job control is off, so it saw the connection end at once and killed
  a healthy command. zsh does not redirect it, and the remote shell defaults to zsh, which is why
  it went unnoticed; with `BICA_LOGIN_SHELL=bash` every tunnel would have been ended as it started.
- **A run whose connection dropped keeps the workspace leased.** It used to give it back on the
  way out, while the remote commands were still running, so the next run synced into a live
  workspace and `bica cancel` found no holder to end. The lease now stays, and is judged as any
  orphan's is: refused with 98 and named for `bica cancel` while anything of the run is still
  running, and taken by the next run once nothing is. This is the backstop for a link that dies
  without the remote noticing, where the watchdog has nothing to wake it.

## 0.8.1 — 2026-10-21

### Added
- **bica says when `sync.ignore.paths` splits a build across two machines.** An incremental build
  keeps two things that only mean anything together: the output, and the record of what produced it.
  Ignoring `dist` while carrying `*.tsbuildinfo` separates them — the remote gets this machine's
  record of what was built, next to output built by whatever ran there last. TypeScript reads the
  record, believes the output is current, and compiles against another tree's declarations, so a
  typecheck reports errors on exports that are plainly present in the source beside it.

  Reported twice, diagnosed first as a broken sync and then as preserved timestamps, which
  measurement disproved: on the reported workspace the source was five hours *newer* than the stale
  declaration. Nothing about it looks like configuration from the inside, so bica now names it, with
  the one-line fix, before the run.

### Fixed
- **A busy-workspace refusal no longer hands back a command bica would refuse.** The claim recorded
  a parallel run by joining its commands with ` -- `, and 0.7.0 stopped accepting that as a
  separator. The refusal quotes that line while telling the reader to wait or re-run. It joins with
  `--also` now.

## 0.8.0 — 2026-10-21

### Changed
- **`git.sync` is on by default.** `.git` is mirrored to the remote with a one-shot
  `rsync -az --delete` before each run, so `--changed`, `--since`, `turbo --filter=...[ref]` and
  `:changed` scripts resolve the same refs they do locally. It was opt-in on the reasoning that
  `.git` is a lot of bytes nobody asked for. Measured, it is not — a repository's history is a few
  large packfiles, so rsync has almost nothing to walk:

  | | `.git` | working tree |
  |---|---|---|
  | files | 1,953 | 181,755 |
  | first sync | 21s | 101s scanning, then the transfer |
  | every run after | 0.4s, zero bytes | — |

  Against that 0.4s, every checkout had to find the setting by watching a `:changed` script fail
  inside its own tooling, several lines into a stack trace. It was reported twice, once as a defect
  in the sync.

  `git: sync: false`, or `BICA_GIT_SYNC=0`, turns it off for a repository whose history really is
  too large to mirror. The one cost worth knowing: `git gc` or an auto-repack rewrites the
  packfiles, so the run after one pays the first-sync price again.

  Verified against a checkout with no `git:` block at all: `bica run pnpm test:run:changed`
  resolved its base ref and ran the impacted suites, where before it exited 1 from git.

### Unchanged
- **`--` still refuses in the old two-command shape.** 0.7.0 said that refusal would go in the next
  release. The transition was meant to give notes and standing instructions time to catch up, not
  to last a fixed number of versions, and it has been a day. It stays for now.

## 0.7.4 — 2026-10-21

### Fixed
- **The note about a missing remote `.git` is said before the run, and every line of it is marked as
  bica's.** The note existed and named the exact setting, and an agent with it on screen still
  diagnosed the stack trace above it and reported the sync as broken. Two reasons, both fixable.

  It only ever appeared *after* the command, and a `:changed` script fails inside its own tooling —
  so by the time bica got a word in, the reader was at the bottom of a forty-line Node trace, where
  one more line is one more line. It is now said before the command runs as well, where no such
  noise exists yet, and where it predicts rather than explains. That prediction is sound: with
  `git.sync` off there is no repository in the workspace at all, so a command that resolves a ref
  cannot do it there.

  And only the note's first line carried `[bica]`. The line that actually says what to change —
  `git:` / `sync: true` — rendered as bare text at the bottom of the failing command's output,
  indistinguishable from the program's own. Every line is prefixed now.

  Unchanged: a run whose commands resolve no refs says nothing, and neither does one with
  `git.sync` already on.

## 0.7.3 — 2026-10-21

### Fixed
- **A large tree is no longer declared stalled while it is being scanned.** `bica run` gives up when
  the sync stops making progress, measured rather than timed — except that scanning publishes no
  number that moves. The status stays `scanning` and the file counts stay null for the whole phase,
  so the progress fingerprint is byte-identical from one poll to the next however hard Mutagen is
  working. A tree past about a minute of scanning therefore hit the 60-second stall budget and
  exited 94 with nothing run, on a healthy remote.

  Measured on an llvm-project checkout of 181,755 files at local load 17: the scan took **101
  seconds**, publishing `null` for every field until the moment it finished. `bica run true` failed
  three times in a row.

  A phase with nothing to publish now gets its own budget of 600 seconds — still a ceiling, so a
  scan that has genuinely wedged ends rather than waiting to be noticed — while staging keeps the
  60 seconds that its climbing file and byte counts justify. The waiting line now carries the
  elapsed time, because four identical sentences read as a hang. The refusal no longer tells you to
  check the remote: scanning reads local disk and sends nothing, so the remote is the one part that
  is certainly not at fault.

  Not a regression in 0.7.2. Nothing between 0.6.4 and 0.7.2 touched the sync path; what changed
  between the reporter's working runs and their failures was the machine's load.

## 0.7.2 — 2026-10-21

### Fixed
- **A detached run that was already finished is collected by the launcher, and its output says one
  thing.** 0.7.1 stopped calling such a run a failed start, but left three lines disagreeing about
  it: "It finished within a second of starting, with exit 1", then "Started detached … to watch",
  then "remote command exited 0". The last is the line a reader — or a script grepping for it —
  takes as the result, and it was reporting the launcher rather than the command.

  There is nothing to watch and nothing to come back for, so bica now finishes the run where it
  stands: the artifacts come home, the lease is given back, and the record is marked with the exit
  code. `bica run --detach false` prints the run id, reports `remote command exited 1`, and exits 1.
  A later `bica wait <id>` answers 1 from the record without troubling a workspace that has moved
  on. A run still going is untouched — it still says "Started detached", and `bica wait` is still
  what ends it.

## 0.7.1 — 2026-10-20

### Fixed
- **A detached run that finishes within a second is no longer reported as a failed start.** bica
  waits one second after launching to see whether the command can start at all, and treated "not
  running any more" as "never ran" — so `bica run --detach true` printed `remote command exited 1`
  and no run id, and so did `ninja` on a tree with nothing to do. The failing exit code sat above a
  log saying the command had succeeded, which reads exactly like a broken build.

  The run id now reaches stdout as it does for any other detached run, so
  `id=$(bica run --detach …) && bica wait "$id"` works on an up-to-date tree, and the remote reports
  the command's real exit status rather than only the fact that it had finished. The launcher still
  exits 0 to mean *started*, which is what it means for every detached run; `bica wait` is what
  gives you the command's own code, and returns immediately for a run already over.

## 0.7.0 — 2026-10-20

### Changed
- **Parallel commands are separated by `--also`; `--` belongs to the program.** `--` is how every
  runner in common use is told that the rest of the line is for the program it runs, and bica read
  those as two commands — running the first without the arguments it had been given, and the
  remainder as a program of its own. Reported from a cargo workspace where
  `bica run cargo run --release -p worldgen-preview -- 1 1024` ran cargo with no program arguments,
  ran `1 1024` as a command, and the binary's defaults happened to be `1` and `1024`, so the output
  looked right. The previous guard made it worse for cargo in particular: it refused
  `cargo run -p x -- --help` and advised dropping the `--`, which passes `--help` to cargo instead
  of to the binary.

  ```bash
  bica run pnpm lint --also pnpm typecheck --also pnpm test:run   # three at once
  bica run cargo run -p x -- 1 1024                               # arguments reach the binary
  bica run pnpm test -- --coverage                                # so does this
  ```

  **For this release only**, a `--` whose next word names a program is refused rather than
  reinterpreted, and the message gives both forms. A line written for the old meaning would
  otherwise become one long command and fail somewhere that says nothing about the separator having
  changed. The refusal is deliberately narrow: it needs the word after `--` to name a known runner
  or to repeat the program the line began with, so `-- 1 1024` and `-- --coverage` pass through
  today. It goes away in the next release.

## 0.6.5 — 2026-10-19

### Fixed
- **`bica tunnel --detach` detaches again.** It had started the tunnel in the foreground instead,
  since 0.4.0. The CLI lifts a few flags out of the whole command line before it chooses a
  subcommand — `bica run --detach` needs its flag read from after the subcommand — and `--detach`
  joined that set when detached runs shipped. The token was therefore removed before `tunnel` could
  read it, and `tunnel` saw a plain foreground request.

  The symptom was hard to read, because every visible sign pointed somewhere else. The command never
  returned, so anything after it in the same shell never ran. Its log stayed empty, because a
  foreground tunnel writes to the terminal — and a terminal behind `| tail` shows nothing until the
  process ends, which it never did. `tunnel --list` reported the tunnel up and ready, because a
  foreground tunnel writes the same record a detached one does. The natural reading was that a
  previous tunnel's state was being reused; nothing of the sort was happening.

  Affects `--detach` on `tunnel` only. `bica run --detach` was always correct.
- **Corrected what bica says about timestamps on the live path.** It warned that the live session
  copies your local timestamps, so a file edited during a build could arrive older than an object
  built from the previous copy. That is not what happens: mutagen propagates content rather than
  mtimes, and a file it delivers carries the remote's own clock. Measured against a real remote — a
  local file stamped 1 January 2025 arrives stamped with the time of the transfer, as does a newly
  created one. The claim sent people to the slower pinned path to avoid a hazard that only the
  pinned path has, since `rsync -a` is what preserves mtimes. The warning now names the hazard the
  live session really does carry: it goes on pushing while the command runs, so an edit made
  mid-build can land behind a build that has already read the files around it.

- **`bica logs` can find a run that `bica wait` has already reported on.** `wait` deleted the run's
  local record when it finished — and that record is the only thing naming the host the log is on,
  so the `bica logs <id>` that `wait` recommends in the same breath answered "No detached run
  called that". The log was never gone; it is still in `~/.bica/runs` on the remote. Finished
  records are now kept and marked, listed by `bica runs` with their exit code, and dropped after
  seven days. The same applied to a run whose workspace changed hands, where the message explicitly
  promised the output was still there.
- **A detached run that dies in its first second gets a record at all.** The launcher says `bica
  logs <id>` has its output, which was true of the log and false of bica's ability to find it: the
  record was written only for a run that was still going. That is the case where the output matters
  most, because the command failed before anyone could watch it.

- **A tunnel stops the server still holding the remote socket before it starts a new one.** It had
  only unlinked the path. A server whose ssh session died — a laptop dropping off the network, where
  the remote's sshd may never learn the client is gone — kept running and kept the socket open, so
  the next start left it listening on a name that no longer existed: reachable by nobody, holding
  its memory, invisible to `tunnel --list`. Three had accumulated on one machine, the oldest two
  days old. The holder is now terminated, given time to let go, and killed if it does not. Scoped to
  processes holding that exact path, which the `rm` was about to make unreachable in any case. A
  remote without `lsof` falls back to the unlink alone.

- **`bica tunnel --stop` and `--list` no longer need a `bica.yml`.** Both read `~/.bica/tunnels`
  and nothing else, but every `tunnel` invocation was treated as one that starts a tunnel, so both
  were refused outside a configured repository — and `--stop` is reached for precisely when
  something has gone wrong, from whichever directory the caller happens to be in. Starting a
  tunnel, and reviving a recorded one with `--restart <path>`, still require one.

## 0.6.4 — 2026-10-19

### Fixed
- **A large pinned sync no longer fails as a transfer error.** rsync's itemised listing is one line
  per file considered, so mirroring a large tree runs to megabytes — 11 MB for an LLVM checkout.
  Node kills a subprocess whose output passes 1 MiB, and rsync's signal handler exits 20, which bica
  reported as a failed transfer that had in fact completed. Output is now read in full, and an
  overflow is named as a bug in bica rather than a failure of the transfer.

## 0.6.3 — 2026-10-19

### Fixed
- **`bica doctor` asks git whether `.bica/` is ignored** instead of reading `.gitignore` itself, so
  an entry in `.git/info/exclude`, a parent directory's `.gitignore` or `core.excludesFile` now
  counts. It had been reporting a repository as unconfigured when the exclusion was real but
  written somewhere it did not look.

## 0.6.2 — 2026-10-19

### Fixed
- **`bica wait` survives a probe that could not run.** An unreachable host made it report the run as
  gone and discard the record. It now says the host is unreachable, keeps polling, and leaves the
  record alone, so a laptop that loses wifi mid-build does not lose the build.
- **Files the sync delivers are stamped, so a build cannot skip an edit made during a run.** A file
  edited while a run was out could land on the remote older than the object built from its previous
  contents, and the next build would skip it. Only content changes are stamped; a file whose
  timestamp alone differs is left alone, because stamping those defeats rsync's own quick check and
  makes every later run re-transfer them.

## 0.6.1 — 2026-10-19

### Fixed
- **The note about remote git history no longer appears under an ordinary test failure.** It was
  printed after any failing run, where it is advice about a situation that is usually not the one
  the caller is in. It now appears only when the command actually reads git history and the remote
  turns out not to have it.

## 0.6.0 — 2026-10-17

Requests 5 and 6: the Rust-specific gaps, and a shared remote build tree.

### Added
- **`target/` is ignored by default for a Rust repository.** It is gitignored, so the local checkout
  usually has none, and the mirror deleted it between runs — every build a clean build. A repository
  that already mentions `target` is left exactly as written.
- **Submodules reach the remote when `git.sync` is on.** The sync ignores `.git` at every level, so a
  submodule's own `.git` — a one-line file naming a path in the parent's `.git/modules` — never
  travelled, while the modules directory it points at did, since that lives inside the parent `.git`.
  The remote held all the data with nothing addressing it, and `git submodule status` reported every
  submodule uninitialised, which is exactly what rustc's bootstrap reads. Verified both ways against
  a real submodule: `-<sha> vendor/inner` without the pointer, ` <sha> vendor/inner (heads/main)`
  with it.
- **`bica doctor` checks a pinned toolchain the remote cannot fetch.** rustup installs what
  `rust-toolchain.toml` names, which holds for a channel or a version and not for `rustup toolchain
  link blackfin build/host/stage1` — that exists only where it was run. The check says how to link it
  on the remote.
- **`buildDir:` in `.bica/local.yml`**, exported to every remote command as `$BICA_BUILD_DIR`, so
  sibling worktrees can share one remote build tree without a wrapper script. Per-machine, because it
  is a fact about this machine's layout and not about the repository.

### Notes
- The cargo plugin's install preflight is `cargo fetch --locked`, which fills the registry cache and
  does not touch the rustup sysroot, so it does not fight `-Zbuild-std`.

## 0.5.0 — 2026-10-17

Request 4: commands that are not a package manager.

### Added
- **`toolchain:`** — tools the remote must have, checked by `bica doctor` with the same PATH a run
  uses. A missing `ninja` was exit 127 forty minutes into a build, under a command that read as
  having failed; it is now one line before anything starts.
- **`env:`** — local environment variables forwarded to every remote command, by name. ssh forwards
  nothing by default, so a `RUSTFLAGS` set for the occasion was absent on the other side and the
  build used different settings with nothing to say so. Never wholesale: copying the environment
  would carry credentials, `PATH` and `HOME` into a remote login shell. A declared variable that is
  unset locally stays unset remotely rather than becoming empty — the two mean different things to
  cargo and cmake alike — and variables describing this machine are refused with a line saying why.
- **`bica doctor` states whether an install preflight applies.** It matches the first word of the
  command, so a script entry point such as `./x build` gets none. That was already true and was only
  discoverable by noticing it had not happened.

## 0.4.0 — 2026-10-17

Request 3 of the large-compiled-projects set: runs that outlast the caller.

### Added
- **`bica run --detach`**, with `bica runs`, `bica logs <id> [--follow]` and `bica wait <id>`. An
  agent's tool call times out after ten minutes and bica ends a remote command when its connection
  goes, so a 50-minute `ninja` could not be started from one at all. A detached run executes on the
  remote under `nohup` with its output in a file there, and the launcher returns as soon as the
  command is confirmed running — which also means a dropped link no longer costs an hour of
  compilation. `wait` blocks, exits with the command's own code, brings artifacts home and gives the
  workspace back. The tree is pushed once and left alone: a live session would go on mirroring local
  edits into a workspace being compiled.
- The lease is held for the whole detached run, so a second `bica run` meets 98 rather than syncing
  over a build. `wait` releases it. Start another run in that workspace first and it will break the
  finished run's lease, taking the recorded exit code with it; `wait` then says so rather than
  reporting a stranger's result.

### Fixed
- An artifact the build has not produced is reported as nothing to bring home yet, rather than as an
  rsync error. `rsync(350): warning: receiver has empty file list: exiting` appeared under ordinary
  runs whose build simply had not got that far.

### Notes
- The detached shell is started with job control on. This is load-bearing rather than hygiene: the
  lease's liveness oracle asks whether the recorded pid is a *process group*, which is right for an
  attached run because ssh makes the remote shell a group leader. A backgrounded job in a
  non-interactive shell does not get its own group and macOS has no `setsid`, so without it the
  detached shell stayed in the launching ssh's group — which dies with the launcher. The next run
  then read the lease as stale, broke it, and synced over a live build. Measured on the remote: pgid
  96707 for a job whose own pid was 96708, against pgid 96712 == pid 96712 with job control on.

## 0.3.0 — 2026-10-17

Large compiled projects: the first two items of the LLVM/rustc feature request.

### Added
- **`artifacts:`** — named outputs copied home from a tree the sync leaves alone. A build directory
  must be in `sync.ignore.paths` to survive, and that is exactly what puts it out of return-flow's
  reach, so the binaries worth having were in the one place return-flow may not look. Each entry is a
  path rather than a pattern, symlinks are followed (so `build/bin/clang` arrives as the binary, not
  as a link to a path this machine has not got), only what changed is transferred, and a trailing
  slash takes a whole tree for rustc's `build/host/stage1/`. Reported like `--write-back`, and pulled
  on pinned runs without `--return-flow`. An artifact the mirror would delete is named before the run
  rather than silently arriving as nothing. Replaces a wrapper that `cp -L`'d binaries into a
  whitelisted directory so return-flow would carry them.
- **A bulk `rsync` seed for an empty remote workspace**, before Mutagen starts. Mutagen stages a
  180,000-file tree one file at a time; rsync does it in one pass. Only when the workspace is empty,
  which is the whole safety argument — nothing can be lost where there is nothing — and always
  honouring `sync.ignore.paths`, so it cannot push a local `node_modules` over the remote's or create
  a `build/` the remote owns. A failed seed is not fatal.

### Fixed
- Both features were written against GNU rsync and corrected against the one macOS actually ships.
  openrsync rejects `--info=`, answering with its usage text, which made the seed fail with a
  truncated "source ... directory"; it ignores the `/./` marker that `--relative` uses, so artifacts
  landed under a recreated copy of the remote's absolute path; and its `--itemize-changes` writes
  nine flag characters where GNU writes eleven, so reading the name at a fixed column took three
  characters off the front of every one. All three were found by running it, not by the tests.
- The workspace-emptiness probe quoted a `~/code/…` path whole, which made `~` a literal directory
  name, so every run thought the workspace was empty and re-seeded it. The `~`-aware shell quoting
  now lives in `runRemote.ts` and is shared with the stale-`.git` probe, which had the same bug.

## 0.2.9 — 2026-10-17

### Fixed
- **A run no longer starts against a tree that is still being copied.** bica waited sixty seconds for
  the first sync, said "continuing anyway", and ran the command regardless. On a repository whose
  first transfer takes longer than that — a shallow llvm-project, 180,633 files and 2.8GB — the
  command ran in a directory that was still empty: `ls` exited 1, a script exited 127, and both read
  as the command failing rather than as nothing having been copied. The session was then torn down,
  so the next attempt began again, hit the same minute, and failed the same way; no single-command
  run could ever succeed on that repository.
- No fixed budget is right here, because it scales with the tree and the link, so the wait is now
  about whether the sync is *moving*. Mutagen publishes how many files and bytes it has staged, and
  bica waits as long as that climbs, giving up only after a minute in which nothing changed at all —
  the stall the old timeout was reaching for, measured rather than guessed. Scanning counts as
  progress too: a very large tree scans for minutes before sending a byte.
- **A stalled sync exits 94 and runs nothing.** With 95, 96, 97 and 98: not a verdict on the code.
  The message says how far the copy got and that a second attempt sends only what is missing.

### Added
- **Progress while the first sync runs** (`Copying to the remote: 41,200/180,633 files (3.1GB)`),
  every ten seconds, on stderr and not suppressed when stdout is captured. An hour of silence is
  indistinguishable from a hang, which is what the sixty-second give-up was really about.

## 0.2.8 — 2026-10-17

### Fixed
- **A tunnel notices when its socket path stops leading to it.** A unix socket is a path, and a path
  is not owned: anything may unlink it and bind its own. When that happened the listener kept its
  socket and its descriptor and went on believing it was serving, while every client got
  `ECONNREFUSED` and `--list` still showed the tunnel up. One tunnel sat like that for two days — the
  process healthy, the last log line from an unrelated outage the day before, and the symptom
  reported, reasonably, as "it never retried after the host came back". It never retried because no
  request ever reached it. A tunnel now checks every thirty seconds that the path still names its own
  listener: a path replaced by a socket nothing serves is taken back, and a path something else is
  genuinely serving is left alone, with the tunnel standing down rather than fighting for it.
- **A forward that could not bind no longer blames the OpenSSH version.** bica printed "Stream-local
  forwarding needs OpenSSH 6.7 or later on both ends" whatever the cause — one line below ssh's own
  `connect to host 192.0.2.10 port 22: Operation timed out`, for two machines that had been
  forwarding that socket for two days. The message now quotes ssh and names the version only when ssh
  actually reported that unix-socket forwarding is unsupported, or when it said nothing at all.

## 0.2.7 — 2026-10-13

### Fixed
- **A `.git` left behind on the remote is no longer trusted in silence.** The sync ignores `.git`
  rather than deleting it, so one run with `git.sync` on leaves a repository in the remote workspace
  for good; later runs copy files in around it and leave its refs where that run left them. `git.sync`
  off was meant to mean "no repository there", and the existing hint is written for that — the command
  fails with git's own "not a repository" and bica says which switch to flip. A stale repository
  resolves every ref instead, so nothing fails: one run diffed a branch against an `origin/master` four
  days old, reported `Linting 405 changed file(s)` for a branch that changes 15, and exhausted node's
  heap on the rest, which read as the remote machine being short of memory. Its sibling
  `test:run:changed` would have reported a pass over the wrong tests.
- bica now asks the remote whether it has a repository when `git.sync` is off and the command resolves
  refs, and warns **before** the command runs — naming the branch that repository is on and its newest
  remote-tracking ref with that ref's date. Before the command, because the damaging case is the one
  that succeeds, and a warning printed after a run that passed is a warning nobody reads. The probe is
  one ssh round-trip and only happens on those runs.

## 0.2.6 — 2026-10-10

### Fixed
- **A tunnel whose link dies no longer leaves its clients in silence.** A dropped forward took ten
  and a half minutes to notice, during which a request in flight got neither an answer nor an error.
  Two changes: a forward now gives up after about a minute of unanswered keepalives rather than ten
  (`BICA_TUNNEL_DEAD_AFTER` raises it for a slower link), and when a forward dies bica ends the
  requests it was carrying, so a waiting client sees its connection close — an error it can report —
  instead of waiting on an socket whose other end is gone.
- The ten-minute figure was inherited from `bica run`, where it is right: a quiet stretch in the
  middle of a compile is ordinary. A forward carries requests someone is waiting on, and
  re-establishing one costs about a second, so the cheap mistake there is giving up too early.
- The unanswered-request warning is now said once per silent spell rather than once per tunnel. A
  detached tunnel runs for days, and one warning on its first morning used to buy silence for every
  incident after it. It also names both causes now, since a dead link is one of them.

## 0.2.5 — 2026-10-10

### Fixed
- **A dropped connection is no longer reported as a failing command.** ssh exits 255 both when the
  remote command does and when ssh gives up on the link, and it wrote its explanation into the same
  stream the command was using -- so a run that lost its connection mid-suite reported
  `pnpm-test-run=255` beside `pnpm-typecheck=0`, which reads as a test suite that failed oddly. bica
  now gives ssh its own verbose log (`ssh -v -E`), so ssh's account is separable from the command's,
  and reports a drop as **exit 95** with a line saying the result is unknown. 95 joins 96/97/98:
  none of them is a verdict on your code.
- The answer rests on two lines in that log rather than on the wording of the error, which turned
  out not to separate the cases: `Authenticated to …` means a session existed, and `Exit status N`
  means the command's own code came back. A drop is the first without the second. Matching ssh's
  error text was tried first and failed against a real severed link, whose message
  (`Connection closed by UNKNOWN port 65535`) is also what a refused handshake prints.
- A connection that was never established is still reported as 96, because the answer differs: fix
  your ssh, rather than re-run.
- Anything else ssh says on a failed run is now printed rather than lost to the new log file --
  except when the command reported its own exit code, where ssh has nothing to add.

## 0.2.4 — 2026-10-10

### Added
- **`bica tunnel --ready-when=<regex>`** — wait for the remote command to print a line matching the
  pattern before calling the tunnel up. For anything that binds its socket before it can answer, a
  model load being the usual reason: the kernel queues connections either way, so no probe can tell
  that server apart from a working one, and the server's own announcement is the only exact answer.
- Without that flag, bica says when a request goes twenty seconds without a reply, and names the flag.
  It is the proxy, so it sees the bytes; what it could not do was infer this from outside.

## 0.2.3 — 2026-10-09

### Fixed
- **A tunnel announced `Tunnel up` over a socket nothing was listening on.** Readiness was "the remote
  socket file exists", which is equally true of a server that died leaving the file behind — so after
  an on-demand restart bica reported a healthy tunnel and every request went unanswered. It now also
  asks the forward whether a connection is accepted, reading ssh's own `open failed` as the answer.
  A server that binds and then takes minutes to *accept* is still indistinguishable from a working
  one -- a listening socket queues connections in the kernel whether or not the application has got
  to them -- so that case has to be fixed in the server.

### Added
- Every `[bica]` line in a tunnel log carries the time. A report of the above had to say "the log has
  no timestamps, so I can't tell how long the restart took".

## 0.2.2 — 2026-10-09

### Added
- `bica init` now ignores `*.tsbuildinfo` alongside `dist`, and `bica doctor` warns when a config has
  one without the other. A composite build's record of what it produced has to come from the same
  side as the output itself; sent alone, it makes the remote skip rebuilds and typecheck against a
  stale `dist`, producing errors that exist on no machine.
- A run now says when it left processes running on the remote, and when the remote is labouring.
  `bica doctor` reports the load any time. Reported, never acted on: a command may background a
  server deliberately, and the gap was that nothing noticed when one misbehaved.

### Fixed
- **`bica tunnel --detach` returned before the tunnel could serve anything.** It waited for the child
  to write its record, which happens when the local socket is bound — before the remote command has
  started. With a server that takes ten seconds to load, `--detach` returned in under a second with
  the socket present and nothing behind it, and the next client failed. It now waits for the same
  moment the foreground form calls `Tunnel up`, and gives up early if the child dies rather than
  sitting out the whole budget.

## 0.2.1 — 2026-10-08

### Added
- A guard test that fails if any test file names a directory under the system temp rather than asking
  for a fresh one, and a CI job that runs the suite twice at once. Between them they catch fixtures
  shared between processes — the guard names the line, the job proves the property.

### Fixed
- **`git.sync` did nothing in a `git worktree`.** There `.git` is a one-line file naming a path inside
  the main clone, so the copy carried a path the remote does not have and every history-reading
  command failed with `not a git repository` — while git sync reported success. bica now copies the
  shared repository and the worktree's own state as one flattened repository on the remote.
- With `git.sync` on, a failing history command said nothing at all, leaving whoever had followed the
  previous hint with a bare `fatal: not a git repository`. It now says what bica copied.
- **Mutagen's progress no longer lands on stdout.** `Creating session…` and `Connecting to agent…`
  were passed through to bica's stdout, so `$(bica run git rev-parse HEAD)` captured the narration
  along with the value. Everything bica says about its own progress is on stderr; stdout carries the
  command and the exit-codes summary.
- A test that failed about once in three full-suite runs and never on its own: `workingTreeOid` seeds
  a throwaway index from the real one for speed, so `git add -A` uses git's size-and-timestamp quick
  check, and a same-length edit landing in the same second could be called unchanged. The test now
  advances the timestamp deliberately. Nothing a user does depends on that window — whether a local
  file moved while a run was out is decided by comparing content, not timestamps.
- An ordinary clone was briefly misdetected as a worktree on macOS, where `/tmp` and `$HOME` reach
  their contents through symlinks and git answers the two "where is the git dir" questions in
  different spellings. Paths are compared canonically.

## 0.2.0 — 2026-10-07

### Added
- **`bica doctor`** — checks Node, ssh, rsync and Mutagen here; the configuration; whether the host
  answers; the remote's login shell and toolchain, using the same PATH a run uses; and whether
  OpenSSH there is new enough for `bica tunnel`. Every check is independent, so a machine with three
  things wrong reports three. Exits non-zero when something would stop a run.
- `bica init` now ends by running those checks, so setup finishes with a verdict rather than a
  prompt.

### Changed
- **A run of several commands at once is coordinated here, not by a script sent to the remote.** Each
  command gets its own ssh connection into the one workspace, and its output is prefixed with the
  command's label and streamed as it arrives. **The `===== label =====` blocks are gone**; anything
  parsing them needs updating. The `[bica] exit codes: …` summary line is unchanged and still on
  stdout.
- The lease now records one remote process group per command, and treats a run as alive while any of
  them is. An older bica reads the first group only, and would judge such a run stale once that one
  command had finished — one more reason not to mix versions against one remote path.

### Fixed
- **Every run used to begin with a wall of `KEY=value` lines.** ssh joins its arguments with spaces
  and the remote's own login shell parses the result, so `zsh -lc <script>` ran `zsh -lc export` —
  taking only the first word — and then executed the rest of the script in the outer shell. The bare
  `export` listed every exported variable. bica's own help attributed this to the user's `.zprofile`;
  it was bica. The script is now passed as one quoted word, which also means the PATH preamble runs
  in the shell it was written for, and a missing login shell fails outright instead of running
  everything but its first line.

## 0.1.0 — 2026-10-06

First version intended for anyone other than its author.

### Added
- `bica tunnel`: run a long-lived process on the remote and forward its Unix socket to a local path,
  with `--restart=never|on-exit|on-demand`, `--detach`, `--list`, `--stop` and `--restart <socket>`.
- `bica --version`.
- `git.sync`, and a line naming it when a run fails on a command that reads git history.

### Changed
- **The install record moved to the remote** (`~/.bica/installs`). It describes one remote
  `node_modules`, which several checkouts can share, so keeping it per checkout meant one checkout
  could not see that another had reinstalled. Upgrading costs one reinstall per workspace; older
  versions keep their own local record and will disagree.
- **The default remote path now includes your username** (`~/code/<user>/<repo>`). Teammates sharing a
  remote login previously all defaulted to one workspace and overwrote each other. Existing configs
  with an explicit `remotePath` are untouched.
- Probes run under `sh` rather than the configured login shell, so a remote without `zsh` works.
- Tunnel readiness is POSIX `test -S` and no longer needs `python3` on the remote.

### Fixed
- A failed ssh connection reported itself as "the workspace is in use" with exit 98, telling the user
  to wait for a run that did not exist. It now exits 96 and quotes ssh.
- A missing login shell did not fail: ssh handed the script to the remote's own shell, which ran most
  of it without the PATH setup. It is now checked before the run.
- `bica tunnel --list` could signal unrelated processes, because the orphaned-ssh sweep matched
  command lines against the user-chosen remote socket path.
- Replies larger than one socket buffer were truncated at 16,384 bytes.
- `remotePath` is refused when it names a home or root directory, which the first sync would mirror
  into with deletions.
- An `sshHost` beginning with `-` is refused; ssh would read it as an option.
