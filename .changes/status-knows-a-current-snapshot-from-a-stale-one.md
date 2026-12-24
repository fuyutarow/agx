bump: patch

`agx status` decides whether its run facts are current by the part of the log they were made from, not by the times of two files. On a machine whose clock steps back, as WSL2's does, it could call an outdated snapshot `current`, or a current one `stale`.
