bump: patch

`agx ws gc` and `agx ws rm` keep a workspace that holds another git repository. They skipped such a directory while they looked for untracked files, so a workspace whose only unsaved content was in it counted as removable. The search is also shorter: one untracked file settles the question, where before every directory was walked and every tracked file read.
