bump: patch

With jj 0.48, `agx ws add` in a repository without a remote started the workspace from the closest immutable commit, often the empty root, so its files were missing. It starts from the parent of the current change again, as with earlier jj versions.
