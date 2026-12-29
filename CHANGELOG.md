# Changelog

## 11.15.0 — 2026-12-30

- agx ws rm puts every file of the workspace into its commit, names that commit, and removes the folder. Unlanded changes no longer stop it: agx ws add <slug> --rev <commit> brings the files back. A folder whose .jj is damaged or missing becomes a commit too. A live or unjudged run, a working process, [ws].keep and a file that jj does not take still keep the workspace. agx ws landed and rm --discard-broken are gone, since nothing asks them any more.

## 11.14.0 — 2026-12-27

- agx status counts the unjudged runs of the repository that the folder belongs to. It said 0 everywhere, because it took the repository from a file of agx ws gc that it could not parse. Nothing writes the facts behind workspaces and judgments.land any more: they are null and 0.
- `agx ws store` is the command that stores finished workspaces; `agx ws gc` exits 2 and names it, and `agx ws doctor` reports the run summaries and unjudged-age.

## 11.13.2 — 2026-12-26

- `agx ws store` and `agx ws gc` no longer keep a folder for the ignored `*.pyc` files in `__pycache__`, at any depth: Python writes them again. Any other ignored file in `__pycache__`, and an ignored `.pyc` elsewhere, still keeps the folder.
- agx no longer refuses to start a worker, or to read its configuration, because another jj command wrote to the repository at the same moment. jj then has two operation heads until the next command joins them, which a read-only command may not do; agx reads again for up to ten seconds.
- `agx ws store` no longer keeps a folder for files that `.gitignore` names although the repository tracks them. They are in the workspace's commit like any other file, and the comparison before the folder goes covers them.
- An `agx ws` command that is stopped just as it starts to wait for the lock leaves no waiter record behind.

## 11.13.1 — 2026-12-25

- `agx ws store` keeps workspaces whose folder is outside `<repo>.ws/`, as `agx ws gc` does. agx makes none there, so somebody put them in their place. 11.13.0 would have stored one when its runs were over for 24 hours or, without a run, when nothing changed in it for 7 days. It also leaves a folder alone that is no longer that workspace, for example another repository in its place; 11.13.0 kept the folder but could record its files in that other repository.

## 11.13.0 — 2026-12-25

- `agx ws store` takes the workspaces that only `agx ws gc` handled. One that no run used is stored when nothing changed in it for 7 days; an edit that jj had not seen keeps it. When the folder of a workspace is gone, its record goes and its commit stays, unless the directory that held the folder is missing too. The README shows how to leave stored commits out of `jj log`.

## 11.12.1 — 2026-12-24

- `agx ws refresh` and `agx ws store` keep the files of a stale workspace in its folder however its commit was rewritten elsewhere. 11.12.0 did so after a rebase of that commit alone: when the parent was rewritten too it refused and left the folder without the files, and when the commit had been abandoned the files left the folder and the command succeeded. The files were in jj in each case. The folder now goes to the version that comes from the commit that jj recorded it in; a refusal also leaves the folder there.

## 11.12.0 — 2026-12-24

- A run that was stopped during its verification could list the interrupted command twice, as `interrupted` and as `killed`; it is listed once. `agx ws gc` and `agx ws store` take at least one workspace in each run: in a repository where listing the workspaces alone used up the time budget, no run ever got to the first one.
- `agx ws refresh` could take files out of a stale workspace and still succeed: when the workspace's commit had also been rewritten elsewhere, for example rebased, jj recorded the folder in one version of the change and showed the other. The files were in jj but no longer in the folder. The folder now stays at the version that holds its files, and both versions are named; when no version holds all of them, the command refuses. `agx ws store` accepts stale workspaces and brings them up to date in the same way.
- `agx ws store --apply` takes much less time in a repository with many workspaces. For each workspace it read the list of all workspaces and every run record again and hashed all files in its own thread: 17 seconds each among 570 workspaces. It now reads them once for a batch of up to 16 and lets Git hash the files of eight workspaces at a time. The run records and the working processes are read once more right before the folders go, and when jj refuses to forget a batch, each workspace goes by itself. `agx ws gc` and `agx ws doctor` compare files the same faster way.

## 11.11.1 — 2026-12-24

- `agx ws store` started one jj process for each file to compare a folder with its commit, which took over ten minutes for a workspace of 14,000 files. It now reads the object ids of the commit once and hashes the files on disk against them, as `agx ws gc` does; every file is still compared, also one that the commit did not change. A workspace that contains a symlink can be stored: the old comparison took every symlink for a difference and kept the folder. So can one whose only changes are new files, which was kept as if jj had refused them.

## 11.11.0 — 2026-12-24

- `agx ws store --apply` ends the workspaces whose runs have all been over for 24 hours: it puts every file into the workspace's commit, compares the two, removes the folder and prints the commit. `agx ws add <slug> --rev <commit>` brings the folder back. A file that jj does not take, such as one above `snapshot.max-new-file-size`, keeps the folder and is named, and so does an ignored file, unless it is in `node_modules` or declared in `[ws].regenerable`. Without `--apply` it reports. `agx ws gc` follows the same rule for ignored files: it removed them with the workspace before, and now keeps the workspace and names them with their sizes. `agx ws rm` still takes them along and names them.

## 11.10.0 — 2026-12-24

- `agx worker run` ends with outcome `timeout` when the ticket's time box runs out just before the worker starts. It crashed with an `AbortError` and left the run without an end.
- `agx ws gc` collects the workspace of a run that nobody judged once 24 hours have passed since its end and nothing in it can be lost: no change outside trunk, no edit that jj has not recorded, no untracked file. Until now such a workspace stayed for ever. `agx ws rm` follows the same rule. To continue such a run later, create the workspace again with `agx ws add`.
- `agx status` marks findings as stale when the run records or the workspace verdicts changed after the collection began. It compared times, and the time was taken when the collection ended, so a change during a collection of up to a minute counted as covered. The fallback to `doctor.json`, which nothing has written since 1.4.0, is gone.
- A repository or workspace that is reached through a symlink works like any other. `agx worker` refused a ticket in its proper home there, listed no runs for `--workspace`, and let a second run start in a workspace that a run already held. `agx status` did not recognize the repository.
- `agx ws gc` no longer keeps a workspace for an untracked file whose content is on trunk under any path. It compares the content, not the name, so results that were landed under another path let their workspace go. One file that trunk does not hold still keeps the workspace and is named.

## 11.9.3 — 2026-12-24

- `agx status` decides whether its run facts are current by the part of the log they were made from, not by the times of two files. On a machine whose clock steps back, as WSL2's does, it could call an outdated snapshot `current`, or a current one `stale`.

## 11.9.2 — 2026-12-23

- `agx ws rm`, `agx ws gc` and a failed `agx ws add` print `ws: buried <workspace> at <path>` on stderr for every checkout they move to the graveyard. It is stored there under another name, so nothing led back to it.
- `agx ws gc --all` no longer fails for a repository that only the history names when it and its workspaces are both gone; its status is `gone`. A registered repository that is missing, and one whose workspaces are still there, stay `unreachable` and fail.

## 11.9.1 — 2026-12-23

- `agx ws gc` and `agx ws rm` keep a workspace that holds another git repository. They skipped such a directory while they looked for untracked files, so a workspace whose only unsaved content was in it counted as removable. The search is also shorter: one untracked file settles the question, where before every directory was walked and every tracked file read.

## 11.9.0 — 2026-12-23

- A worker result or a run receipt larger than 64 KB arrives whole. The Claude worker and `agx worker run` ended their process before a pipe had taken the rest, so the JSON was cut and the report counted as malformed.
- `agx ws gc` no longer fails for a workspace whose directory is gone. Its jj record is removed when it holds nothing unlanded, which now includes an empty working copy on top of trunk; otherwise the row is `keep` instead of `broken`, and names the commit and how to take it up or drop it. The question is one jj query per repository instead of a lock and several queries per record: a repository with 99 such records took 205 seconds in every run and takes 2.

## 11.8.3 — 2026-12-23

- On macOS, `agx worker check` reports a stale git ref lock that no process holds. It took every such lock for held, because it compared the signal of a finished `lsof` with the wrong empty value. Linux was not affected.

## 11.8.2 — 2026-12-23

- In a repository without a remote, `agx ws add --json` reports the commit the workspace starts from (`@-`) as its base. It reported the current change (`@`).

## 11.8.1 — 2026-12-23

- With jj 0.48, `agx ws add` in a repository without a remote started the workspace from the closest immutable commit, often the empty root, so its files were missing. It starts from the parent of the current change again, as with earlier jj versions.

## 11.8.0 — 2026-12-23

- `agx ticket` stops a `jj` that does not answer after 60 seconds and reports the failed read, instead of waiting for ever.
- `agx worker check --json` lists the message of each refusal alone. Some violations had the internal class name in front of them (`Error: …`).
- The `sonnet-*` and `opus-*` roster rows start Claude Sonnet 5.6 and Claude Opus 5.6, at the same prices as before ($2/$10 and $4/$20 per million tokens in/out). The haiku, sonnet and opus rows now all carry a Terminal-Bench score and a time per task for every effort, read on one day, so routing no longer leaves out the efforts that had no score: `sonnet-low` (46.0) meets the cross-module bar of 40, and `opus-low`, `opus-high`, `opus-xhigh` and `opus-max` are eligible above the zero bar for the first time. The time per task follows version 5.1 of the Artificial Analysis index, whose tasks are longer; a row whose time exceeds 60% of a ticket's `timeout_s` is still not offered, so at 600 seconds `haiku-high` is no longer offered.

## 11.7.0 — 2026-12-08

- `agx ws gc` judges a workspace with no run record like any other: whether a worker run started in it no longer decides whether it may be removed. Unlanded changes, unsnapshotted edits, untracked content, live processes, `[ws].keep` and the 30-minute creation grace still keep a workspace. `--include-unrecorded` is accepted and has no effect, and `agx ws doctor` no longer prints it. In a repository with hundreds of workspaces gc reached only about ten of them per run: the commit graph listed every file of every workspace tree (about two minutes at 758 workspaces), and the inventory read and hashed each tracked file one at a time. The graph now carries no file lists; each tree is read with `jj file list` only for the workspaces that need it, and the tracked-file comparison runs in a bounded pool.

## 11.6.0 — 2026-11-29

- A repository can let its `workspace-write` workers commit and write named directories: `[worker] write_vcs_store = true` in the committed `agx.toml` makes the workspace's own VCS stores (the main checkout's `.jj/repo` and the `.git` it exports to, or a git worktree's gitdir and common dir) writable on both routes, and `[worker] writable = ["~/.cache/<repo>"]` adds directories. With the store declared, dispatch no longer warns `capability=external-vcs-store-write` or refuses a committing verify command under `workspace-write`; without it, the warning names the key. The store inspection now also finds the git directory a jj store exports to. `agx worker config` lists both keys; the machine-local file rejects them.

## 11.5.0 — 2026-11-26

- A repository can set the default sandbox of its worker runs: `[worker] sandbox = "none"` (or `read-only`, `workspace-write`) in the committed `agx.toml`. The order is `--sandbox`, then the ticket, then the continued run, then `agx.toml`, then `workspace-write`; a ticket that names a sandbox keeps it. Dispatch and run output show the value with the source `agx.toml`, and `agx worker config` lists `worker.sandbox`. The machine-local `repos/<name>.toml` rejects the key.

## 11.4.0 — 2026-11-26

- A routing return (split, uncheckable or contradiction) now refuses the run only when it leads the next most probable answer by at least 0.15; a return with a smaller lead is set aside, the most probable work class routes the ticket, one stderr line names the return and the class used, and the routing audit records set_aside_return and set_aside_margin
- A route refusal from run now prints recorded true or false beside its id and report_path, and judge on an unrecorded refusal id explains that the run was refused before a worker started instead of reporting an unknown run id
- A workspace-write worker can delete files with `rip`. The graveyard it inherited is outside the sandbox, so every deletion failed with "Failed to bury file". `run` now points `GRAVEYARD` and `RIP_GRAVEYARD` at `$AGX_RUN_DIR/graveyard` for such a worker and its verification; the deleted files stay there with the run.
- A Claude worker that stops at the turn limit before writing its final message is now reported as that. The report used to say "the final message is JSON of the wrong shape", because agx read its own receipt as the worker's message. The manager-written report now names the turn limit, the number of turns and the setting (`claude_run.max_turns`), and lists the changed paths and verification results.
- agx worker stats --usage jev now reports captured calls whose time is later than now under ahead_of_clock, with their call count and known tokens, instead of dropping them silently; when there are any, the complete totals are null and one stderr line gives the count, and captured_at is counted from the window end on the monotonic clock so a wall clock that moves back cannot put it earlier
- A ticket with writes = [] no longer loses a roster row each time a run succeeds in under two minutes: a zero-change run counts as an early quit only when the ticket declares writes. The time-box refusal now names timeout_s, the rows removed at earlier stages and the fix
- agx worker stats --routing now counts routing events whose time is later than now under ahead_of_clock_events and prints one stderr line with the count, instead of leaving them out of the interval without a word
- The routing audit no longer writes class_margin, which 11.3.0 added beside the existing top_margin with the same value; the close-call line is unchanged and top_margin remains the recorded difference between the two most probable answers

## 11.3.0 — 2026-11-22

- A Claude worker's interim RETURN is recorded as a progress checkpoint, as a Codex worker's always was; the Claude wrapper recorded it only when AGX_LAST_MESSAGE_FILE was set, and nothing set it. That variable is removed
- A writes entry refused for a missing parent directory names the exact anchored glob (bundles/** for bundles/x/** when only the root exists) or committing a file in the missing directory to keep the entry narrow; the former advice read as the root ** and widened the scope
- agx worker check without --cd warns when a writes parent exists only in the current tree and not at trunk, where agx worker dispatch starts its workspace and refuses the ticket; the same ticket used to pass check silently and fail at dispatch
- Dispatch bounds every inspection command it runs (check, the run listing and repository reads) by the one DISPATCH_COMMAND_TIMEOUT_MS, as the contract states. Check, listing and repository reads each had a fixed 60 s bound of their own that the variable did not change, and their timeout messages named bounds no one could set
- The worker contract and the implementation name the same agx variables, and a test now fails when they diverge: the contract gains the variables the code already used and drops AGX_DISPATCH_WAIT_MS and AGX_TMP_ROOT, which nothing read. Removed because nothing set, read or tested them: the stall observer with AGX_WORKER_ACTIVITY_FILE and AGX_TEST_PROCESS_TREE_CPU, and AGX_DISPATCHER_VENDOR
- Tickets can declare min_class = "mechanical" | "localized" | "cross_module", a floor on the routed work class: the class Jev chooses is raised to it and never lowered, the routing audit and one stderr line show Jev's class, the declared floor and the adopted class, and routing refuses instead of substituting a lower row when no roster row meets the floor
- When a ticket declares no min_class and the two most probable routing answers differ by less than 0.15, routing prints one stderr line naming both answers and the min_class field; the row and exit code are unchanged, and the routing audit records the difference as class_margin

## 11.2.3 — 2026-11-20

- A missing TYPESAFE_API_KEY names which fnox miss it was (not installed, no config file, config without the key, or fnox's own error) and the routing refusal ends with the command that stores the key, never its value
- Dispatch waits for agx ws add's own whole-command deadline (WS_ADD_TIMEOUT_MS, default 900 s, plus 30 s) instead of killing it at the 60 s inspection bound, which left a slow checkout on a large working copy half-made and unreported
- Only workspace changes within the ticket's writes count toward ok, as the contract states; changes elsewhere, such as a lint cache written by verification, are listed in workspace_changes.outside_writes and no longer turn a run that changed nothing into ok
- Run temp directories move to XDG_STATE_HOME/agx/tmp/<first 16 letters and digits of the run id>: the former runs/<id>/tmp path pushed Claude's Linux sandbox bridge socket past the unix socket limit, so every sandboxed Bash command failed; a sandboxed Claude worker whose TMPDIR is still too long is refused before it starts

## 11.2.2 — 2026-11-19

- agx worker dispatch resolves a ticket kept in a registered repository's external tickets directory to that repository; two matching registrations, or none, are refused naming the examined repos/*.toml files

## 11.2.1 — 2026-11-15

- Reap marked processes whenever agx worker stop observes an ended run

## 11.2.0 — 2026-11-14

- Reap marked processes when a run ends and report survivors.

## 11.1.2 — 2026-11-14

- Honor valid landed records when guarding accepted workspace removal

## 11.1.1 — 2026-11-14

- Send every Jev classification request through one routing brief with the ticket's outcome, writes, verify and refuted_by, so agx worker check no longer hides a ticket's verify command

## 11.1.0 — 2026-11-14

- Record verified copy-landed workspaces for safe removal and garbage collection.

## 11.0.1 — 2026-11-13

- Clean up failed checkouts and safely remove incomplete workspaces.

## 11.0.0 — 2026-11-13

- Require explicit routing policy and split Claude API and session routes.

## 10.5.2 — 2026-11-13

- Recognize the Claude CLI result text "Credit balance is too low" (with or without "is") as credit exhaustion, so the claude-credits-unavailable marker is written and the run moves to another row.

## 10.5.1 — 2026-11-10

- Jev classification request: each class criterion states only its own condition, published_task_metrics and task_size are removed, and the task text carries the ticket's writes and verify

## 10.5.0 — 2026-11-10

- A Claude API credit failure no longer moves worker load onto the Claude subscription: the run ends the attempt as capacity (credits_unavailable) and continues on the next eligible row, claude rows stay out of routing while the 24 h marker is fresh, and policy key claude_run.on_credits_unavailable = "subscription" restores the in-process subscription retry

## 10.4.2 — 2026-11-10

- Skip legacy usage journals outside the stats window and count, warn about and skip unparseable legacy lines instead of failing the Jev usage aggregate.

## 10.4.1 — 2026-11-10

- Print agx worker config human output with one line per layer in the header and (not set) for unset values; --json is unchanged.

## 10.4.0 — 2026-11-10

- Add `agx worker config [--repo <path>] [--json]`, a read-only view of the effective repository (L1/L2), routing and Claude credential configuration with each value's source.

## 10.3.0 — 2026-11-10

- Remove the retired route.no_egress key: a policy naming it is rejected with a delete-the-key error, and roster --json always shows the effective allowed routes in auto.routes (default claude and codex)

## 10.2.2 — 2026-11-10

- Record the Claude credential and its source in the attempt start record before spawning, so a run that ends by timeout without a receipt still shows them

## 10.2.1 — 2026-11-10

- A policy that names one vendor in route.on_window_exhausted now keeps the shipped default for the other (codex continue, claude stop); roster --json policy.keys reports route.on_window_exhausted.codex and .claude separately.

## 10.2.0 — 2026-11-10

- Make the user routing policy additive over shipped defaults: every key is optional, a missing default-path agx.toml routes on defaults, route.no_egress is retired and ignored, and roster --json adds a policy field naming the source and each key's origin

## 10.1.0 — 2026-11-10

- Resolve Claude API keys from fnox and record the credential used.

## 10.0.4 — 2026-11-10

- Keep one unreadable jj commit row from aborting workspace gc: only workspaces whose decision reads that commit are reported broken with its reason; the rest are classified and collected.

## 10.0.3 — 2026-11-08

- Report a retired configuration once in worker preflight instead of also reporting an unreadable dispatch roster

## 10.0.2 — 2026-11-08

- Keep workspace gc dry runs from writing classification order state.

## 10.0.1 — 2026-11-08

- Remove unused worker exports and message sender

## 10.0.0 — 2026-11-08

- Allow status with retired state configuration present.
- Allow ticket commands with retired state configuration present.
- Remove --import-legacy and --include-legacy flags.
- Remove startup refusal for retired state configuration and agx-next.
- Retire obsolete doctor state migration refusals.

## 9.0.0 — 2026-11-08

- Remove agx ws adopt and the gc --legacy flag.

## 8.0.1 — 2026-11-08

- Keep the zero- and multi-candidate trunk diagnostic (naming the missing [ws].trunk setting) in gc dry-run reasons

## 8.0.0 — 2026-11-08

- Remove ws harvest and preserve ended-run results before garbage collection.

## 7.0.0 — 2026-11-08

- Remove the unused agx change command and its pre-push hook.
- Remove the unused agx worker classify command.

## 6.0.1 — 2026-11-08

- Vendor capacity whose reroute finds no usable row now ends as outcome capacity with exit 75, keeping the refusal reason on stderr and in the report; a reroute that finds a row is unchanged.

## 6.0.0 — 2026-11-08

- Bare gc now only reports; removing calls must add --apply.
- Bare gc now only reports; removing calls must add --apply.

## 5.10.0 — 2026-11-08

- Accept explicit reclaim mode flags.
- Add shared reclaim mode flags and JSON output.
- Add shared reclaim mode flags and JSON output.

## 5.9.0 — 2026-11-08

- Accept --repo as the repository path flag while retaining --cwd.

## 5.8.1 — 2026-11-08

- Unify state directory resolution across agx tools.
- Use shared state directory resolution for tickets.
- Use shared state directory resolution for workspaces.
- Use unified state directory resolution for status.

## 5.8.0 — 2026-11-08

- Document the state-root allowlist and doctor finding.
- Report unknown state-root entries in doctor.

## 5.7.1 — 2026-11-08

- Correct the change command help description.
- Describe worker commands and hide internal flags from help.

## 5.7.0 — 2026-11-08

- Automatically reclaim expired judged run files after a pin decision

## 5.6.0 — 2026-11-08

- Rotate routing journals by UTC day while retaining legacy history.

## 5.5.0 — 2026-11-08

- Require an explicit pin decision and report graveyard moves and recovery.

## 5.4.1 — 2026-11-08

- Share the uv cache with Python workers

## 5.4.0 — 2026-11-08

- Bound worker run directories and add explicit reclaim.

## 5.3.0 — 2026-11-08

- Ensure repeated workspace GC runs advance through deferred candidates and report oversized jj operation stores.

## 5.2.0 — 2026-11-07

- Make model picks deterministic and credit-aware

## 5.1.0 — 2026-11-07

- Use Claude API credits before falling back to subscription

## 5.0.0 — 2026-11-06

- Remove agx msg (and the agx-msg and xmsg commands): messaging between sessions belongs to Reason Network (send_message and list_team inside a session, reason-network send from a shell). agx msg now exits 2 naming the replacement.

## 4.1.0 — 2026-11-06

- Remove Session (the MCP session class) and the address and status parsers; lookupAddress and the send result parser remain
- Send each run-end notice with one reason-network send CLI call as the terminal sender, with the agent variables removed; no agx-owned Reason Network session, rename or MCP process, so notices of runs ending together cannot replace each other

## 4.0.0 — 2026-11-06

- agx msg send goes through Reason Network again: --from and --to take only <vendor>:<full UUID>; --exact, wait, list and status --relay are removed. Measured on 2026-11-06: idle and busy Codex TUIs and idle Claude sessions receive.
- Run-end notices and Codex worker ACKs go through Reason Network; the notice is sent from agx-manager (registered before the rename) and its receipt names the rename outcome.

## 3.0.0 — 2026-11-06

- Roll back agx msg to the 1.23.2 transport (codex queue and the Claude relay): Reason Network cannot reach Codex sessions that never called one of its tools.
- Roll back the run-end notice and the worker ACK line to agx msg; Reason Network cannot reach passive Codex dispatchers.

## 2.0.1 — 2026-11-06

- Remove obsolete native inventory and recipient selection code

## 2.0.0 — 2026-11-06

- Replace model relays with Reason Network message delivery.

## 1.23.4 — 2026-11-06

- Resolve Codex completion ACK addresses through Reason Network.
- Stage reason-transport when building the suite launcher.

## 1.23.3 — 2026-11-06

- Register MCP sessions under the reason agent.
- Send run-end notices through Reason Network.

## 1.23.2 — 2026-11-06

- Resolve live Reason Network addresses by vendor session ID.

## 1.23.1 — 2026-11-06

- Report invalid caller arguments as usage errors.

## 1.23.0 — 2026-11-06

- Add a private Reason Network MCP transport library

## 1.22.107 — 2026-11-05

- Report Jev return classes with their meanings and probabilities.

## 1.22.106 — 2026-11-05

- Require an explicit sender for agx msg send.

## 1.22.105 — 2026-11-05

- Report interrupted verification and preserve stopped-run results.

## 1.22.104 — 2026-11-05

- Keep worker and verify command lookup on the suite version that started the run.

## 1.22.103 — 2026-11-05

- Reject writes entries whose literal prefix parent does not exist in the worker tree.

## 1.22.102 — 2026-11-05

- Refuse read-only runs whose verification references AGX_RUN_DIR and correct their result instructions.

## 1.22.101 — 2026-11-05

- Enforce repository-declared ticket checks before worker launch.

## 1.22.100 — 2026-11-05

- Require verification for read-only tickets.

## 1.22.99 — 2026-11-05

- Refuse missing absolute external read paths during preflight.

## 1.22.98 — 2026-11-04

- Respect the configured routing brief limit and declare truncation to Jev.

## 1.22.97 — 2026-11-04

- Make route refusals visible in run reports and dispatcher output.

## 1.22.96 — 2026-11-04

- Stop offering missing_input as a routing return.

## 1.22.95 — 2026-11-04

- Keep workspaces until their changes land on the remote trunk.

## 1.22.94 — 2026-11-04

- Use the manager end notice for Claude worker completion.

## 1.22.93 — 2026-11-04

- Keep live run temporary directories under state and report lost environments.

## 1.22.92 — 2026-11-04

- Routing never substitutes a row: when Jev cannot route (request failure, HTTP error, invalid or missing answer, invalid class, no candidate in the time box) the dispatch is refused before any effect with a 'route refused: <failed step>' first line and a recorded refusal. [route] default is removed from user and repository policy and rejected when set.

## 1.22.91 — 2026-11-04

- Allow more time for workspace removal inventory and explain incomplete checks.

## 1.22.90 — 2026-11-04

- worker ls and check read the published fold snapshot (records.snapshot.json, identified by log inode, folded length and the hash of its last record) plus the appended tail instead of re-folding the whole log; check no longer replays every record for its overlap warning: on the real state dir ls --json user CPU 3.7 s to 1.7 s and check 3.9 s to 1.0 s, output byte-identical to a full fold

## 1.22.89 — 2026-11-04

- Allow route.default to be omitted during the fallback transition.

## 1.22.88 — 2026-11-04

- route tests pin the Jev fixture key, isolate mise config, and expect the claude-priced localized selection; the 60 s default timeout covers loaded hosts

## 1.22.87 — 2026-11-03

- ls, check and every record-log reader skip routing audits and judged evidence and read the log in bounded chunks; started records carry decision_id instead of a copied pick_audit, lifecycle rows reference the decision, and judged evidence is capped inline with the full text in a file

## 1.22.86 — 2026-11-03

- Every verify round's logs are named verify-round-K-NN.log, and the end notice, the ended record (new verify_round field) and agx worker ls name the round of the reported verify exits and how earlier rounds ended, so a pass in a feedback round no longer reads like a first-round pass.

## 1.22.85 — 2026-11-03

- A finished run process now exits once its ended record is written: it no longer waits for a log-replay publication under the current-runs lock (held by other writers and judges), so its workspace lock and unit end with the run; judge's lock failure names the publication lock file and its holder

## 1.22.84 — 2026-11-03

- agx ws add creates a workspace when the local trunk is ahead of its remote-tracking bookmark; diverged trunk refuses with both commits and the repair, absent and conflicted keep their own messages

## 1.22.83 — 2026-11-03

- end-notice process ends by its deadline (hard timer, sender process group killed, pipes drained with a bound) and runs in its own transient unit, so a pending notice no longer keeps the run's unit active or blocks --continue

## 1.22.82 — 2026-11-03

- claude-route briefs name the Bash command patterns the workspace's Claude settings deny, read from the project and user settings files; no line when none deny Bash

## 1.22.81 — 2026-11-03

- A run whose worker ends without a final message (timeout, kill, empty output) now gets a manager-written report (source: manager) with the changed paths, last progress, last interim result and verify results instead of only an empty-message error

## 1.22.80 — 2026-11-03

- claude workspace-write workers may Read any path, like codex workspace-write workers, while the writable roots stay unchanged

## 1.22.79 — 2026-11-03

- agx worker dispatch exits as soon as its receipt is written: it no longer schedules a run-publication for its dispatching record, so it no longer waits after the receipt on a full log replay and a publication lock held by other dispatches (the run's own started record publishes the snapshot)

## 1.22.78 — 2026-11-03

- Verify-feedback resume prompts carry the same final JSON report instruction as the first brief

## 1.22.77 — 2026-11-03

- The run-end notice waits up to 120 s for the relay to accept (was 1.2 s, which recorded every Claude-route notice as deadline); the notice stays detached from the run's end.

## 1.22.76 — 2026-11-03

- claude workspace-write workers get the same network egress as codex: sandbox network allowance and WebFetch/WebSearch

## 1.22.75 — 2026-11-03

- claude catalog rows carry AA's published time per task so fresh routing can select them

## 1.22.74 — 2026-11-03

- claude-route briefs name the dispatch-bound session name for the completion ACK (or say it is unknown and ask for the final report), so SendMessage can resolve it

## 1.22.73 — 2026-11-03

- A refused dispatch prints the refusal reason on its first stderr line; WARN lines follow once each, store-path variants merged

## 1.22.72 — 2026-11-03

- A live run's publication no longer holds the current-runs lock while it rewrites the per-workspace files, so judge and dispatch get the lock within moments instead of waiting out 30 s

## 1.22.71 — 2026-11-03

- agx-worker の自己 spawn(終了通知・dispatch・実行中)をすべて stableSelfCommand 経由にし、Homebrew の versioned Cellar パスを使わない

## 1.22.70 — 2026-11-03

- A claude-route run removes the empty read-only sandbox placeholder files it leaves in the workspace (protected names only, absent before the run) and records them as sandbox_stubs_removed

## 1.22.69 — 2026-11-03

- The run end notice now carries the full run id, the exit code and the read command, and the manager sends it as an explicit agx-manager sender so it is relayed to claude: dispatchers instead of refused as Claude-to-Claude; tests cover ok, verify-failed, timeout, stopped, no-dispatcher and failed-send notices.

## 1.22.68 — 2026-11-03

- claude-route runs parse the receipt's result (or structured_output) as the worker's report instead of the receipt envelope, so a valid report no longer ends malformed

## 1.22.67 — 2026-11-03

- A dispatched run that exits before it records started now ends launch-failed with its cause and stderr instead of being read later as lost / owner-gone

## 1.22.66 — 2026-11-03

- dispatch tests no longer fail on a loaded host: dispatch children get a 30 s budget instead of bun's 5 s default, the unresolvable-ACK test stubs claude instead of calling the host registry, and the unknown-run-prefix expectation matches resolveRunId's count-only message

## 1.22.65 — 2026-11-03

- In-run worker spawns (first launch, verify-feedback resume, reroute) resolve a Homebrew Cellar path to the opt link so a run survives an agx upgrade; each spawn's executable is recorded in spawn-NN.json

## 1.22.64 — 2026-11-03

- claude-route briefs tell the worker to send the completion ACK with SendMessage, since agx msg refuses claude-to-claude; codex-route briefs are unchanged
- the claude-to-claude refusal tells the sender to send the same message with SendMessage

## 1.22.63 — 2026-11-03

- Claude workspace-write workers can write the run temp directory, /tmp, and the same shared cache roots as codex, so tests that create temporary directories run under the claude route.

## 1.22.62 — 2026-11-03

- A repository agx.toml [route] (allow, default) overrides the user policy routes for that repository; the user-global default is checked against the effective allow
- A repository agx.toml [route] (allow, default) overrides the user policy routes for that repository; invalid keys in the repository agx.toml are rejected before any effect

## 1.22.61 — 2026-11-02

- Resume the worker with failed verification feedback within the same run.

## 1.22.60 — 2026-11-02

- Respect ticket and sandbox restrictions in worker verification instructions.

## 1.22.59 — 2026-11-01

- Preserve killed verify results after unit OOM and identify SIGKILL in verify logs.

## 1.22.58 — 2026-10-31

- Allow workspace-write workers to use Julia depot caches.

## 1.22.57 — 2026-10-31

- Keep readonly configuration reads working after the running executable is removed.

## 1.22.56 — 2026-10-31

- Revert re-entry through /proc/self/exe; 1.22.55 put /proc/self/exe into the systemd-run argv and every worker dispatch ended lost

## 1.22.55 — 2026-10-31

- Keep self-spawned commands running across Linux executable upgrades.

## 1.22.54 — 2026-10-31

- Keep GC running when workspace inventory reads fail or classification throws.

## 1.22.53 — 2026-10-31

- Avoid loading full Codex thread history when steering an active turn.
- Report timed-out workspace inventories as unknown instead of broken.

## 1.22.52 — 2026-10-31

- Avoid assembling the mise environment twice per dispatch.

## 1.22.51 — 2026-10-31

- Add atomic validation and batched judgment recording with judge --from.

## 1.22.50 — 2026-10-31

- Bound run ID diagnostics for unknown and ambiguous selectors.

## 1.22.49 — 2026-10-31

- Deliver to idle Codex threads without loading their full turn history and diagnose oversized active turn listings.

## 1.22.48 — 2026-10-31

- Explain the capabilities form and unsupported keys when ticket validation fails.

## 1.22.47 — 2026-10-30

- Bound Claude relay waits and report progress while waiting.

## 1.22.46 — 2026-10-30

- Allow ticket effort floors and show the selected dispatch row.

## 1.22.45 — 2026-10-30

- Speed up the idle land workspace GC contract test.

## 1.22.44 — 2026-10-30

- Keep gc --all dry runs read-only while preserving repository ordering.
- Report malformed workspace list records with their raw text.

## 1.22.43 — 2026-10-30

- Remove foreground lock waiter records on SIGTERM and SIGINT.

## 1.22.42 — 2026-10-30

- Keep GC removal counts aligned with synchronous removal lines.

## 1.22.41 — 2026-10-30

- Isolate subprocess test environments from inherited agent sessions.

## 1.22.40 — 2026-10-30

- Bound workspace GC with cooperative repository and run budgets and rotate repositories by last start.

## 1.22.39 — 2026-10-30

- Accept Claude host inventory entries without status when binding ACK targets.

## 1.22.38 — 2026-10-30

- Forward termination signals to dispatched commands and preserve their exit status.
- Journal workspace removals and summarize interrupted garbage collection.

## 1.22.37 — 2026-10-30

- Name workspace garbage collection reason counts and explain failure exits.

## 1.22.36 — 2026-10-30

- Reduce workspace inventory ignore filtering to one Git listing.

## 1.22.35 — 2026-10-30

- Wait for unit startup before returning dispatch receipts and use a stable Homebrew executable path.

## 1.22.34 — 2026-10-30

- Expose workspace accumulation in doctor output.
- Report workspace gc and doctor accumulation counts.

## 1.22.33 — 2026-10-30

- Defer Claude UUID resolution to the relay when sender inventory is unavailable.

## 1.22.32 — 2026-10-30

- Make workspace removal share GC safety checks and ignore regenerable content.

## 1.22.31 — 2026-10-30

- Preserve relative symlink targets in broken workspace patches.

## 1.22.30 — 2026-10-30

- Keep liveness probes outside the current-runs publication lock.

## 1.22.29 — 2026-10-30

- Document the discard-broken patch location and landed rule in rm help.

## 1.22.28 — 2026-10-30

- Save a patch before discarding broken workspaces and refuse unlanded revisions.

## 1.22.27 — 2026-10-30

- Report opt-in GC step timings on stderr; bound untracked inventory time per repository and report partial coverage when the budget is exhausted.

## 1.22.26 — 2026-10-30

- Report per-repository gc --all progress on stderr.

## 1.22.25 — 2026-10-30

- Require acceptance or a consumed release note before treating copied workspace content as landed

## 1.22.24 — 2026-10-30

- Preserve workspaces on removal refusal and finish missing-directory removals.

## 1.22.23 — 2026-10-29

- Enforce a frozen test timeout ratchet.

## 1.22.22 — 2026-10-29

- Preserve current workspace GC contracts and lock-scope verification

## 1.22.21 — 2026-10-29

- Serialize doctor refreshes and return fresh results to concurrent callers.

## 1.22.20 — 2026-10-29

- Accept --session on durable dispatch and forward its dispatcher identity to run

## 1.22.19 — 2026-10-29

- Allow dispatch to continue when its ACK target cannot be resolved.

## 1.22.18 — 2026-10-29

- Report unknown commands with a help hint.

## 1.22.17 — 2026-10-29

- Accept JSON values in worker check results.

## 1.22.16 — 2026-10-29

- Require jj 0.46.0 before running templates to avoid per-repository failures.

## 1.22.15 — 2026-10-29

- Bound UUID-prefix discovery by the send deadline
- Bound UUID-prefix discovery by the send deadline
- Fix wait fixture to expose native reply turns
- Make discovery deadline test deterministic

## 1.22.14 — 2026-10-29

- Use the repository-pinned TypeScript compiler for library declarations

## 1.22.13 — 2026-10-29

- Restore roster TICKET output to the documented selected-row JSON shape.

## 1.22.12 — 2026-10-29

- Compare tracked symlinks by their targets when checking workspaces.

## 1.22.11 — 2026-10-29

- Refuse Claude-to-Claude messages and direct callers to native SendMessage.

## 1.22.10 — 2026-10-29

- Fix agx TypeScript lint errors in forwarded exit handling

## 1.22.9 — 2026-10-29

- Accept verified read-only no-change runs without an override.

## 1.22.8 — 2026-10-29

- Correct routing statistics for class-then-code selections.

## 1.22.7 — 2026-10-29

- Route unnamed return answers to the fallback instead of refusing dispatch.

## 1.22.6 — 2026-10-29

- Wait for publication locks using the judge bound and report lock errors accurately.

## 1.22.5 — 2026-10-29

- Deliver to idle Codex threads when turn listing is unavailable.

## 1.22.4 — 2026-10-29

- Stop judge-lock test holders when their parent exits.

## 1.22.3 — 2026-10-29

- Bind dispatch-resolved Claude ACK targets for sandboxed sends
- Pass dispatch-bound ACK targets into sandboxed worker runs

## 1.22.2 — 2026-10-29

- Route continuations away from rows whose published duration exceeds the ticket time box.

## 1.22.1 — 2026-10-29

- Route workers by ticket requirement class and published TB4 score

## 1.22.0 — 2026-10-28

- Classify worker completion and guard incomplete acceptance

## 1.21.8 — 2026-10-28

- Record Jev refusal reasons as dispatch refusals

## 1.21.7 — 2026-10-28

- Make worker stop outcomes match recorded run state

## 1.21.6 — 2026-10-28

- Continue runs when their roster row is retired, preserving the workspace and recording both rows.

## 1.21.5 — 2026-10-28

- Re-land bounded run-end notice with legacy record decoding

## 1.21.4 — 2026-10-28

- Remove benchmark per-task costs from Jev routing while retaining duration eligibility.

## 1.21.3 — 2026-10-28

- Offer the shortest eligible routing rows and audit the relaxed duration budget when no published duration fits.
- Route efforts by published per-task cost and duration; exclude choices exceeding the ticket time box.

## 1.21.2 — 2026-10-28

- Refuse VCS-mutating verification outside sandbox write roots

## 1.21.1 — 2026-10-28

- Refresh Terra roster to GPT-6.1 Terra
- Resolve bare worker ticket names from the declared repository home

## 1.21.0 — 2026-10-28

- Use an untracked default-workspace agx.toml when trunk has none and report its source

## 1.20.8 — 2026-10-28

- Workspace creation reports its policy revision and readiness commands.

## 1.20.7 — 2026-10-28

- Forget missing land workspace registrations without classifying them as broken

## 1.20.6 — 2026-10-28

- Accept declared workspace config keys and make config refusals precise

## 1.20.5 — 2026-10-28

- Add workspace cleanup use-case acceptance tests.

## 1.20.4 — 2026-10-27

- Workspace outcomes compare all files and report changed paths.

## 1.20.3 — 2026-10-27

- Revert the bounded run-end notice; 1.20.2 refused every run record written before it and stopped all dispatch

## 1.20.2 — 2026-10-27

- Record end notice outcomes after the worker run exits
- Support exact backend-qualified sends without discovery

## 1.20.1 — 2026-10-27

- Persist vendor sessions before worker runs end

## 1.20.0 — 2026-10-27

- Collect workspaces whose changes are already present on trunk

## 1.19.1 — 2026-10-27

- Normalize TOML integer values before config validation

## 1.19.0 — 2026-10-27

- Use agx.toml for workspace policy and refuse .ws.toml

## 1.18.3 — 2026-10-27

- Dispatch inspection honors its configured timeout.

## 1.18.2 — 2026-10-27

- Inject judge lock timing for deterministic tests

## 1.18.1 — 2026-10-27

- Revert the isolated worker store; ws add took 307 s in firedancer and left unregistered .jj directories

## 1.18.0 — 2026-10-27

- Create isolated JJ stores for sandboxed workers
- Publish isolated worker commits on acceptance

## 1.17.5 — 2026-10-27

- Add test-only timing seams for agx-ws integration tests

## 1.17.4 — 2026-10-27

- Remove release archives from other versions before building

## 1.17.3 — 2026-10-27

- Keep complete ordered stdout and stderr in verify logs

## 1.17.2 — 2026-10-27

- Refuse unchanged continuations after two lineage timeouts before dispatch effects

## 1.17.1 — 2026-10-27

- Reroute vendor capacity within one worker run

## 1.17.0 — 2026-10-27

- Make workspace cleanup constant cost

## 1.16.2 — 2026-10-27

- Judge waits for the current-runs publication lock before recording judgments

## 1.16.1 — 2026-10-27

- Use alpha@origin as workspace add trunk and warn on divergent local copies

## 1.16.0 — 2026-10-27

- Reserve alpha pushes for agx change land with a pre-push hook

## 1.15.0 — 2026-10-27

- Fetch remote trunk before creating workspaces and report the selected base.
- Notify dispatchers when worker runs end

## 1.14.9 — 2026-10-27

- Preserve unknown check exit statuses in readable worker reports

## 1.14.8 — 2026-10-27

- Refuse unchanged tickets after a timed-out run before continuation effects.

## 1.14.7 — 2026-10-27

- Record dispatch runs before launch and preserve launch failures
- Use one shared compiled binary for suite commands

## 1.14.6 — 2026-10-27

- Make subscription usage tests deterministic across fixed clocks and temporary homes.

## 1.14.5 — 2026-10-27

- Report invalid local workspace metadata with a broken verdict
- Retry registered workspace revision when local @ cannot be resolved
- Safely remove broken workspaces only when trunk files match

## 1.14.4 — 2026-10-27

- Show fixed-workload Artificial Analysis cost in Jev routing criteria.

## 1.14.3 — 2026-10-27

- Include continuation judgment notes and ticket diffs in worker prompts

## 1.14.2 — 2026-10-26

- Deliver Codex messages through the app-server immediately when possible
- Isolate test config and dispatcher environment
- Read roster prices from the canonical model catalog

## 1.14.1 — 2026-10-26

- Revert the release machine step rewrite; it unlinked agx and failed, leaving no agx on PATH

## 1.14.0 — 2026-10-26

- Classify remote-reachable workspace changes as pushed and allow their removal

## 1.13.14 — 2026-10-26

- Keep Homebrew agx commands available during upgrades
- Make Jev maximize accepted results per cost
- Preserve vendor sessions when stopping and continuing runs

## 1.13.13 — 2026-10-26

- Handle missing workspace roots during gc

## 1.13.12 — 2026-10-26

- Print a receipt after recording a worker judgment
- Wait for active runs before continuing and refuse duplicate continuations

## 1.13.11 — 2026-10-26

- Revert the machine-wide worker cap; it counted every coordinator's runs and refused all dispatches

## 1.13.10 — 2026-10-26

- Send quantitative-only Jev roster criteria

## 1.13.9 — 2026-10-26

- Enforce a machine-wide live worker limit with bounded --wait-slot dispatch

## 1.13.8 — 2026-10-26

- Remove workspace-specific mise tracked and trusted entries

## 1.13.7 — 2026-10-26

- Keep agx run outcomes out of Jev routing requests

## 1.13.6 — 2026-10-26

- Report bounded GC inventory timeouts and allow a per-invocation limit

## 1.13.5 — 2026-10-26

- Revert Jev acceptance intervals, cost per accepted result and the cheaper-option rule; Jev requests no longer depend on local run history

## 1.13.4 — 2026-10-26

- Include Wilson acceptance intervals and expected cost per accepted result in Jev routing evidence

## 1.13.3 — 2026-10-26

- Add ancestor ticket premises and document all premise kinds in check help

## 1.13.2 — 2026-10-26

- Attribute Codex callers from their nearest vendor process when proven.

## 1.13.1 — 2026-10-26

- Keep workspace GC read-only and preserve unsnapshotted edits

## 1.13.0 — 2026-10-26

- Add ws harvest to preserve ended runs' workspace results once and allow gc to reclaim rejected workspaces.
- Complete suite releases through Homebrew
- Explain workspace keep declarations in gc help and docs
- Move agx command guidance into installed help and keep driving skill version independent
- Protect newly created workspaces from gc for a configurable grace period
- Report broken workspace paths without aborting gc
- Skip malformed Claude inventory rows and retry transient reads
- Skip mise install when workspace tools are already installed

## 1.12.1 — 2026-10-25

- Resolve suite child commands beside the running binary

## 1.12.0 — 2026-10-25

- Install and upgrade the suite through Homebrew

## 1.11.3 — 2026-10-25

- Pass run-scoped environment to ticket verification

## 1.11.2 — 2026-10-25

- Give suite installation its own deadline and minute progress, and finish when mise exits even if descendants retain output pipes

## 1.11.1 — 2026-10-25

- Replace Jev routing objective with the ticket purpose statement

## 1.11.0 — 2026-10-25

- Resolve root-only default trunk from a unique local integration bookmark and explain GC trunk sources

## 1.10.1 — 2026-10-25

- Keep workspace gc dry-runs read-only with unwritable repository parents and state directories

## 1.10.0 — 2026-10-25

- Refuse tickets without declared write scope or acceptance basis before model routing and record ticket hashes

## 1.9.1 — 2026-10-25

- Bound release asset probes by the CI wait deadline and identify timed out commands

## 1.9.0 — 2026-10-25

- Export writable AGX_RUN_DIR for worker results and promptly collect fully rejected workspaces with preserved results.

## 1.8.1 — 2026-10-25

- Preserve complete preflight diagnostics and cover immediate ticket edits before repeated continuation dispatch.

## 1.8.0 — 2026-10-25

- Discover gc --all repositories from workspace creation history and all run records alongside optional L2 policy; report sources, counts and unreachable roots.
- Retain replayable routing decision audits and report per-row picks, probability margins, and TB4 exclusions

## 1.7.3 — 2026-10-25

- Continue recorded workspaces without resolving deleted sibling workspaces.

## 1.7.2 — 2026-10-25

- Resolve worker message senders from recorded run state even when the sandbox cannot see the owner process.

## 1.7.1 — 2026-10-25

- Export the worker run ID so messages can resolve the recorded vendor session.
- Fix CI release creation to verify existing tags without an explicit target
- Resolve undeclared message senders from the exact worker run record while preserving explicit sender precedence.

## 1.7.0 — 2026-10-25

- Build and upload release archives in GitHub Actions; local publication only pushes alpha and release tags
- Complete releases by waiting for all platform assets, installing globally, and verifying every machine consumer
- Fix worker stop ownership checks for dispatched and continued systemd unit children; report ended runs as not running.

## 1.6.4 — 2026-10-25

- Make blinded Jev option prose readable
- Show local acceptance and median wall time in blinded Jev routing options and pick audits.

## 1.6.3 — 2026-10-25

- Blind model and effort identities in the single routing Choice; audit anonymous picks and refuse returned tickets before worker startup.

## 1.6.2 — 2026-10-24

- Keep workspaces containing non-regenerable untracked or ignored files and fail closed when inventory is unavailable.

## 1.6.1 — 2026-10-24

- Judge workspace GC by current unlanded content instead of accepted run commit reachability.

## 1.6.0 — 2026-10-24

- Keep decodable imported legacy runs visible in ls; hide and count only undecodable imported started records.
- Publish four suite platform archives and isolate the usehooks library release
- Quote jj fileset paths literally when judging workspace integration and orphan files.
- Add lease-checked worker stop with explicit stopped outcome and stopper attribution
- Explain unknown live progress and usage, preserve unreported token counts, and document vendor usage timing.
- Expose dispatch execution receipts in human and JSON output, classify own deadlines as timeout, and document all run outcomes with stats counts.
- Speed up worker listings, hide and count malformed legacy runs with --include-legacy, normalize moved report paths, and document selectors.
- Warn before worker startup when the requested sandbox conflicts with shared VCS stores or declared user-systemd commands; preserve the requested sandbox.
- Document active-run upgrade and rollback safety, old-install retention, state compatibility and mandatory release safety notes
- Add bounded native Codex reply observation with agx msg wait, test Codex-to-Claude replies, and expose send timing.

## 1.5.0 — 2026-10-24

- Unify every command and release under the suite version with one changeset and changelog path
- Publish a 60-second polling cadence and retained doctor refresh errors in status JSON
- Limit doctor to the registered L2 repository set
- Allow on-demand consumer verification with --all and document Bun-only TypeScript execution
- Add bounded worker probe JSON diagnostics with explicit sandbox and timeout outcomes
- Add public host and window routing statistics with explicit unknown coverage and nullable Codex share.
- Add public Jev usage window statistics with explicit historical gaps and pricing provenance
- Import legacy lifecycle judgments with timestamp ordering, stable identity, and idempotent CLI projections.
- Allow 60-second doctor members by default and report deadline kills with tool, budget and signal
- Bound doctor refreshes across pollers and retain last-good findings with stale and error fields

## 1.4.0 — 2026-10-24

- Update suite member agx-status to 1.1.0.
- Add bounded aggregate doctor JSON with atomic owner snapshots
- Move suite package metadata to the @agx scope.
- Update suite member xmsg to 0.4.3.
- Update suite member agx-ws to 1.0.3.
- Update suite member jex to 0.3.2.
- Update suite member agx-worker to 10.1.0.
- Update suite member agx-ticket to 2.0.4.
- Update suite member agx-usehooks to 1.0.5.

## 1.3.2 — 2026-10-24

- Update suite member agx-ticket to 2.0.3.
- Resolve suite tools beside compiled agx before falling back to PATH

## 1.3.1 — 2026-10-23

- Update suite member agx-worker to 10.0.5.
- Update suite member xmsg to 0.4.2.

## 1.3.0 — 2026-10-23

- Distribute every agx suite executable and the usehooks library in one versioned GitHub release
- Update suite member agx-worker to 10.0.4.
- Update suite member agx-usehooks to 1.0.4.

## 1.2.1 — 2026-10-23

- Rename the retired suite rejection fixture

## 1.2.0 — 2026-10-23

- Add msg as an agx suite tool

## 1.1.0 — 2026-10-23

- Route agx status through the PATH agx-status bin and declare its installation surfaces.

## 1.0.0 — 2026-10-19

- Remove the legacy top-level Jev alias; use jex

## 0.6.3 — 2026-10-19

- Remove temporary agx jev forwarding

## 0.6.2 — 2026-10-19

- Restore temporary agx jev forwarding for dx 0.1.4

## 0.6.1 — 2026-10-19

- Keep suite help conformance after the split

## 0.6.0 — 2026-10-19

- Accept only worker, ticket and ws as suite tools

## 0.5.0 — 2026-10-19

- Route the suite through PATH tools and keep legacy worker verbs as deprecated forwards

## 0.4.2 — 2026-10-17

- Remove temporary doctor snapshot files when atomic publication fails.

## 0.4.1 — 2026-10-17

- Standardize -V/--version, plain deterministic help, and typed unknown-flag diagnostics.

## 0.4.0 — 2026-10-17

- Expose authoritative doctor finding counts and completeness as JSON.
- Persist complete doctor findings with their observation timestamp for read-only consumers

## 0.3.1 — 2026-10-17

- Resolve dispatch repositories from tickets and consume machine-readable workspace output

## 0.3.0 — 2026-10-17

- Add agx dispatch to create matching durable workspaces and units

## 0.2.0 — 2026-10-16

- Expose Jev requests and the validated dispatch roster through agx

## 0.1.1 — 2026-10-16

- Add the read-only fleet doctor command

## 0.1.0 — 2026-10-16

- Add the process-only agx suite router
