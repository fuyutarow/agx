# agx-ws — `agx ws`

`tools/agx-ws/` is the sole owner of the run-workspace lifecycle: where a workspace lives, how it
is made ready, when it may be removed. Use `agx ws` or the `agx-ws` bin from the suite distribution. Repository behavior comes from jj and explicit policy.

Template-based agx commands require jj 0.46.0 or newer. The version on PATH is checked before the first template call.

## Lifecycle guarantees

`add` creates the declared path and runs readiness. `rm` refuses unlanded work. Both `rm` and `store`
decide from jj, run records and the filesystem, under a store lock; there is no separate lifecycle ledger.
The fixtures live in `tools/agx-ws/tests/`. The detailed rules below describe the current implementation.

## Layout and naming

For a repo whose backing store is `<parent>/<repo>`:

| Thing                         | Name                             |
| ----------------------------- | -------------------------------- |
| workspace directory           | `<parent>/<repo>.ws/ws_<slug>`   |
| jj workspace name             | `ws_<slug>` (the directory name) |
| agx-worker worker (elsewhere) | `agt_<slug>`                     |

`--repo P` (default: the cwd) may be the main checkout or any workspace of the store; `agx ws` resolves
the backing store from jj's own metadata without invoking jj. Creation slugs are lowercase ASCII words separated by single hyphens. Refresh and removal also accept historical letters, digits, underscores and hyphens, starting with a letter or digit.

agx-ws and agx-worker compose by data and by names, never by a shared ledger: agx routes commands to the
parts, agx-worker consumes a tree through `--cd`, and `agx ws rm` and `store` read `agx worker ls --json`.

## Verbs

```text
agx ws add <slug> [--rev R] [--repo P] [--reuse] [--json]
agx ws refresh <slug> [--repo P]
agx ws landed <slug> <commit> [--repo P]
agx ws rm  <slug> [--repo P]
agx ws store [--apply] [--json] [--judged-only] [--limit N] [--budget-seconds N] [--repo P]
```

- **add** — resolves `--rev` (exactly one commit), updates stale source/backing workspaces with
  `jj workspace update-stale`, runs `jj workspace add --name ws_<slug> [-r R]`, then checks the new
  workspace for staleness and sets `jj sparse set --clear --add .` before trust and each
  readiness command in order inside the new directory, in the foreground. Child stdin is ignored;
  output is streamed, with readiness stdout redirected to stderr for JSON mode. A failing readiness
  command preserves its exit code and attempts to forget and bury the new workspace; a failed rollback
  is reported with the path. If `jj workspace add` fails after registering or creating a partial
  checkout, add forgets and buries it before returning the jj error; dispatch stops before starting
  a worker. A whole-command deadline can interrupt rollback. `--reuse` returns an
  existing registered workspace unchanged; it does not rerun readiness or widen sparse patterns.
- **refresh** — checks the named registered workspace with `jj status` and runs
  `jj workspace update-stale` only when jj reports `working copy is stale`. When the workspace's commit was also
  rewritten elsewhere, jj then shows a version without the changes made in the folder; refresh goes back to the
  version that comes from the commit in which jj recorded the folder. Other failures are
  returned without attempting repair. It does not run readiness, trust mise, or change sparse
  patterns. Repeating refresh on a current workspace succeeds. It requires valid shared
  repository policy, refuses a root `.ws.toml`, needs no readiness declaration or graveyard,
  and uses the same store lock as the other verbs.
- **rm** — judges the workspace, then `jj workspace forget ws_<slug>` and `rip <dir>`. It refuses if
  any change reachable from the workspace's `@` is not reachable from trunk and is non-empty.
  The working copy is snapshotted first, so an uncommitted edit counts. Land or abandon the change
  first; there is no force flag. `--discard-broken` can remove an incomplete checkout with missing
  tracked files after checking the remaining files and untracked content. It saves a patch under
  `$AGX_STATE_DIR/ws-rm/`, or a note with the jj error if the missing objects prevent a complete
  diff. It refuses unsaved real edits it cannot preserve.
- **store** — ends workspaces without a decision about their content. A workspace whose runs are all over for 24 hours,
  or that no run used and in which nothing changed for 7 days, is a copy: `store` puts every file into its commit (new files too), compares the folder with the commit, forgets the
  workspace and buries the folder. It prints `path <TAB> stored|due|kept <TAB> commit <TAB> how to get it back, or why it stays`.
  `agx ws add <slug> --rev <commit>` creates the folder again. Before a folder goes, `$AGX_STATE_DIR/ws-stored.jsonl`
  gets a line with its workspace, commit and runs. The commit stays a visible head of the repository: `jj util gc` keeps
  it, also after `jj op abandon`; only `jj abandon` drops it. An unjudged run does not keep its folder: judge it from the
  commit, or pass `--judged-only` where people read the folder first. Kept are `[ws].keep`, folders outside `<repo>.ws/`, live runs, runs without a recorded end,
  folders that a process works in, and folders with a file that jj does not take
  (`snapshot.max-new-file-size`, a nested repository) or an ignored file. Only `node_modules`, `__pycache__/*.pyc` and what `[ws].regenerable`
  declares go without being stored. The commit is not on trunk: landing or dropping it
  stays a decision. When the folder is gone already, its record goes and the commit stays; while the directory that held
  the folder is missing too, the record stays, because a disk may not be mounted.

  Plain `jj log` shows every stored commit, since nothing is on top of it. To see only work that a workspace or a bookmark
  holds, set the revset that `jj log` uses (tried with jj 0.48):

  ```toml
  [revsets]
  log = "present(@) | ancestors(trunk()..(working_copies() | bookmarks()), 2) | trunk()"
  ```

  It also leaves out other commits that no workspace and no bookmark holds. This lists them with the stored ones:
  `jj log -r 'heads(all()) ~ working_copies() ~ bookmarks() ~ remote_bookmarks()'`.

- **doctor** — prints one `workspace_summary` JSON line for each L2-registered repository (workspace count, unjudged
  returned runs, age of the oldest) and reports `unjudged-age` when that age exceeds the warning threshold. Exit 1 with a
  finding, 0 without.

To protect a workspace, set `keep = ["ws_<name>"]` under `[ws]` in the repository root
`agx.toml`, for example `keep = ["ws_reference"]`. Machine-local keep entries are unioned
from the matching L2 `[ws]` table. A config in a secondary workspace does not override this.

## rm: what is removed

`rm` removes a registered `<repo>.ws/ws_<slug>` when all of these hold:

1. **Lineage is terminal.** The lineage is every `agx worker ls --json` record whose `workspace` or `cwd` lies
   inside the directory, closed over `continues` in both directions. Every record in it must have
   state `ended` or `orphaned`. Any other state, including a later run that continues an ended
   one, keeps the workspace.
2. **No live pid.** On Linux no process may have its cwd inside the directory (`/proc/*/cwd`); other
   platforms rely on agx state alone.
3. **Run judgment permits removal.** Continuations supersede their parents. Latest leaf runs
   are selected by timestamps; missing/invalid dates retain all leaves. Cycles keep the
   workspace, and so does an unjudged leaf for 24 hours after its end. After that its content
   decides like that of accepted work. A workspace whose runs all ended without acceptance over 24 hours ago,
   the deciding ones judged reject but not all of them, is kept.
4. **No irreplaceable disk content.** `rm` compares the files that Git lists as not ignored with jj's saved
   tracked-file inventory. It excludes `.jj`/`.git` metadata and regenerable paths. Ignored files go with the
   workspace and are named on stderr. An untracked file whose bytes trunk holds, at any path, does not count:
   nothing is lost with it. When every run is judged reject, neither does a file copied to
   `<its-run-directory>/results/<workspace-relative-path>`. Any remaining untracked file keeps the workspace with
   `untracked content: N files (path, ...)`, naming up to five paths. The count includes symlinks and other
   non-directory entries; directory symlinks are never followed. Inventory read errors or timeouts prevent
   removal. The inventory has a 60-second deadline.
5. **Nothing unlanded.** Every non-empty change of the working-copy chain must be on trunk or a remote bookmark,
   or its changed files must equal trunk's with an accepted run or consumed changesets as evidence (or with no run
   record at all). A sparse checkout narrower than `.` keeps the workspace; `rm` never widens sparse patterns.

For a copy-land, run `agx ws landed <slug> <commit> --repo P` after integration. The
command verifies that the single resolved commit is reachable from trunk and records the workspace
path, full change ID, workspace commit, landed commit and time under `$AGX_STATE_DIR/ws-landed`
(the normal agx state directory). It records the operator's assertion; reachability does not prove
the copied content is equivalent. `rm` honors it only while the workspace change and
commit still match and the landed commit remains reachable from trunk. A subsequent edit invalidates
it; unsnapshotted changes, untracked content, live processes and all other safeguards still apply.
The command can be repeated after a new landing.

## Repository policy: `agx.toml`

All workspace commands use the shared configuration reader. L1 comes from the repository
root's committed `agx.toml` at `trunk()`. Its `[ws]` table accepts `ready`, `trunk`, `keep`
and `regenerable`. L2 lives in `$XDG_CONFIG_HOME/agx/repos/<name>.toml` and identifies its
main checkout with `root = "<absolute path>"`; its `[ws]` table may set `ready` and `keep`.
L2 `ready` replaces L1 `ready`; L2 `keep` is unioned with L1 `keep`. `trunk` and
`regenerable` are L1-only. Unknown keys and invalid values fail closed. A secondary
workspace's own `agx.toml` does not override the main checkout's policy.

```toml
schema = 1

[ws]
ready = ["mise trust -q", "bun install --frozen-lockfile"]
trunk = "alpha"                                  # revset that defines "landed"
keep = ["ws_reference"]                          # workspace names or paths to preserve
regenerable = [".cache/", "build/generated"]     # literal file or directory paths
```

The untracked-content inventory of `rm` and `store` always treats real directories named `node_modules` at any
depth as regenerable, and `store` also lets `*.pyc` directly in a `__pycache__` go. `[ws].regenerable` adds literal
repository-relative paths; a trailing slash is optional and a directory entry includes its descendants. No glob
expansion occurs. Absolute paths, empty components, backslashes, `.` and `..` components are rejected.

A repository root that still has `.ws.toml` is refused by each agx-ws command with exit 2 and
one stderr line. The line includes the exact `[ws]` table equivalent for copying into
`agx.toml` and says to delete `.ws.toml`. The file is inspected only to produce this refusal diagnostic;
it is never used as workspace policy.

When `trunk` is absent and jj's `trunk()` resolves to `root()`, agx checks local
bookmarks named `alpha`, `main`, `master` and `trunk`, in that order. Exactly one
candidate is used as trunk, which supports repositories without a remote. The count
is bookmark names, even when several point to the same commit. With zero or multiple
candidates, there is no trunk and `rm` refuses. A conflicted
or root-pointing candidate cannot provide a usable trunk. Explicit settings and
`trunk()` resolving to a real commit take precedence.

## Invariants

- **Derived observations.** Decisions are derived from jj, shared `agx.toml` policy, `agx worker ls --json` and the filesystem. The lock directory `<parent>/<repo>.ws.lock` is removed on release. Foreground
  waiters advertise transient intent in the adjacent `.ws.lock.waiters/` directory, cleaned on
  completion.
- **One lock per backing store**, shared by mutating verbs (`tools/shared` dir-lock; a dead holder's
  lock is taken over). `store` skips busy stores and yields to advertised foreground waiters, so it cannot jump ahead
  of a waiting add. Other commands wait, reporting holder and elapsed
  time every five seconds, then refuse after fifteen minutes; the holder is never killed.
- **Foreground and loud.** Every failure is a `ws: …` line on stderr and a non-zero exit.
- **Bounded subprocesses.** Every workspace subprocess, including jj, has a 900,000 ms deadline and can be killed with SIGKILL. Add also has a whole-command deadline, default 900,000 ms, overridden by positive integer `WS_ADD_TIMEOUT_MS` up to 2147483647. Deadline failures exit 124 and name the step. Read-only probes use `--ignore-working-copy`; Git ref locks are named and refused, never removed.
- **Removal is `rip`, never `rm`.** `add`, `rm` and `store` refuse when the graveyard (`RIP_GRAVEYARD`,
  else `GRAVEYARD`, else `$XDG_DATA_HOME/graveyard`) is on tmpfs/ramfs or its filesystem cannot be read.
  Each removal prints `ws: buried <workspace> at <path>`. How long the checkout stays there is up to whoever empties the
  graveyard, not to agx.
- Preconditions (`jj` and `rip` on PATH, valid slug and config, repo resolves, `agx` works for rm,
  graveyard disk-backed, target absent for add / present and registered for rm) are all checked
  before the first mutation.
  Refresh uses only the applicable subset described above.

State uses non-empty `AGX_STATE_DIR`, otherwise non-empty `XDG_STATE_HOME` plus `/agx`, otherwise
`~/.local/state/agx`. The retired `AGX_DOCTOR_HOME` and `AGX_DOCTOR_WORKSPACE` are refused, and
`doctor` refuses the retired `AGX_DOCTOR_QUIET`; use `--quiet`.

## Interface with agx-worker

`agx ws rm` and `store` need from each `agx worker ls --json` record: `id`, `state`, `workspace`, `cwd`, `continues`, and
optionally `end_commit` (the commit id of the run's working copy when the run ended). Landing is
judged from the current `@` chain even when a historical `end_commit` is present. The agx-worker
scope row for workspaces should read: "agx-worker consumes a tree via `--cd`; creating, readying,
storing and removing trees is `agx ws` (`tools/agx-ws`)".

## Retained design and fixture expectations

The original lifecycle propositions remain useful fixture goals with the implementation limits
stated above: add should either return a ready workspace or report failed rollback; refresh should
repair only staleness; creation should set sparse patterns to exactly `.`; removal should retain
live or continuing lineages and work it is not authorized to discard. Waits for the lock over
five seconds must identify the holder's command, pid, host, start time and elapsed seconds.

Worker results belong in `$AGX_RUN_DIR`, not the workspace.
