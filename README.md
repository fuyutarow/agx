# agx

To use agx, see [Install agx](#install-agx).

## Work on agx

A machine needs nothing but `curl` and Git: the first line installs [mise](https://mise.jdx.dev) where it is missing, and the second clones
agx and installs every other tool at the version that the repository names.

```sh
command -v mise || { curl -fsSL https://mise.run | sh; export PATH="$HOME/.local/bin:$PATH"; }
mise bootstrap --from https://github.com/fuyutarow/agx.git --from-dir ~/Workspace/agx --only task
```

After that, `mise tasks` lists what there is to run, and `mise run up` updates the tools and the packages.

## Guiding principle

agx is the lightest harness suite that leaves development itself as the only bottleneck. For each change, the target metric is implementation time divided by elapsed time. On 2026-10-28, the baselines were coralbase 7%, agx 20%, and firedancer 45%.

Every stage agx runs must satisfy all three admission conditions:

- It names a failure that actually happened.
- It needs no human turn except judgment.
- Its on-path cost is smaller than the time it saves.

A stage that cannot show all three is not added.

Each stage reports its on-path seconds and refusal count in status output. Count a refusal whenever a stage declines to proceed because a required condition is unmet. A stage with zero refusals over a stated period is a removal candidate.

Mainline invariants whose cost is near zero stay regardless of incident count: never advance alpha to an unchecked tree; never lose a commit.

agx protects only lands that go through agx; a direct push is not prevented.

agx operates worker runs, tickets, workspaces, suite status, and doctor. A suite member owns one state or is stateless; members compose through CLI commands and `--json` output, importing only their own package and `packages/core`. General filters that also accept non-agent input, and tools for machine-wide resources, display, or search, are outside the suite. The planned colocated non-member `jex` shares the Jev client in core. Consumer-facing specifications live in [contract/](contract/).

Command installation and distribution are described in
[Suite releases](docs/release.md). For installation changes, active-run safety,
and rollback, see [Upgrading agx](docs/upgrading.md). Suite archives support
linux-x64, linux-arm64, darwin-x64, and darwin-arm64. Local library linking is documented in
[agx-usehooks](tools/agx-usehooks/README.md). Acceptance, landing, and host hook
deployment belong to the consumer repository.

Releases are prepared with `mise run release:version`, committed and pushed, which starts every test on GitHub, then
started with `mise run release:publish -- suite --yes`, which waits for those tests. The local command pushes
alpha and both tags, then triggers the Homebrew tap formula update workflow.
GitHub Actions builds and uploads the four platform archives and the usehooks
package.

## Install agx

Install the released suite with Homebrew:

```sh
brew install fuyutarow/tap/agx
```

Release completion waits for the tap formula to name the new version, upgrades
this machine through Homebrew, and verifies that Homebrew's `agx` is selected
through `PATH` in the home directory and each requested consumer.

## agx.toml

A repository's committed `agx.toml` (`schema = 1`) may declare `tickets`, `[ws]`,
`[verify]`, `[check]`, `[worker]`, and a `[route]` table. Any other key is rejected before any effect,
and the error names the file.

`[route]` accepts only `allow` (a nonempty array of `codex` or `claude`). For
runs of this repository it replaces the user policy's `route.allow`; every other
route key stays user-global. `default` was removed: agx never dispatches a row
Jev did not select, so a policy that still sets `route.default` is rejected with
a message saying the key was removed. When Jev cannot route (request failure,
HTTP error, invalid or missing answer, invalid class, no candidate in the time
box) the dispatch is refused before any effect with the failed step on the first
stderr line. `agx worker check` and `agx worker roster` run inside the
repository show the effective routes. `~/.config/agx/repos/<name>.toml` rejects
`[route]`. The full contract is in [contract/config.md](contract/config.md).

`[worker]` accepts `sandbox` (`none`, `read-only` or `workspace-write`): the sandbox
of a worker run in this repository when neither `--sandbox`, the ticket nor a continued run
names one. Without it the default is `workspace-write`. Every dispatch and run prints the
sandbox and where it came from. Under `workspace-write`, `write_vcs_store = true` lets the
worker write its workspace's VCS stores (so it can commit), and `writable = ["~/.cache/x"]`
names more directories it may write. `~/.config/agx/repos/<name>.toml` rejects `[worker]`.

## Agent skill

Install the suite-wide skill with the open skills CLI:

```sh
bunx skills add fuyutarow/agx
```

For Claude Code specifically:

```sh
bunx skills add fuyutarow/agx --skill driving-agx -a claude-code
```

[driving-agx](skills/driving-agx/SKILL.md) covers workers, tickets, workspaces,
suite status and doctor. Message other sessions through Reason Network.

### Code composition

Run `mise run loc` for grouped TS/TSX code lines and a group-by-language
table. `mise run loc -- --json` gives every counted file. Uncommitted files count; ignored ones and
folders that begin with a dot do not. scc counts, and `mise run setup` installs it.
