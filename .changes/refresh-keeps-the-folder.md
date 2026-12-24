bump: patch

`agx ws refresh` could take files out of a stale workspace and still succeed: when the workspace's commit had also been rewritten elsewhere, for example rebased, jj recorded the folder in one version of the change and showed the other. The files were in jj but no longer in the folder. The folder now stays at the version that holds its files, and both versions are named; when no version holds all of them, the command refuses. `agx ws store` accepts stale workspaces and brings them up to date in the same way.
