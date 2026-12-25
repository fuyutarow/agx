bump: patch

`agx ws store` no longer keeps a folder for files that `.gitignore` names although the repository tracks them. They are in the workspace's commit like any other file, and the comparison before the folder goes covers them.
