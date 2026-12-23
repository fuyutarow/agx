bump: patch

`agx ws gc --all` no longer fails for a repository that only the history names when it and its workspaces are both gone; its status is `gone`. A registered repository that is missing, and one whose workspaces are still there, stay `unreachable` and fail.
