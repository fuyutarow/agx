bump: minor

`agx ws gc` no longer fails for a workspace whose directory is gone. Its jj record is removed when it holds nothing unlanded, which now includes an empty working copy on top of trunk; otherwise the row is `keep` instead of `broken`, and names the commit and how to take it up or drop it. The question is one jj query per repository instead of a lock and several queries per record: a repository with 99 such records took 205 seconds in every run and takes 2.
