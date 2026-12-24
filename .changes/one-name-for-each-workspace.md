bump: patch

A repository or workspace that is reached through a symlink works like any other. `agx worker` refused a ticket in its proper home there, listed no runs for `--workspace`, and let a second run start in a workspace that a run already held. `agx status` did not recognize the repository.
