bump: minor

`agx ws store --apply` takes much less time in a repository with many workspaces. For each workspace it read the list of all workspaces and every run record again and hashed all files in its own thread: 17 seconds each among 570 workspaces. It now reads them once for a batch of up to 16 and lets Git hash the files of eight workspaces at a time. The run records and the working processes are read once more right before the folders go, and when jj refuses to forget a batch, each workspace goes by itself. `agx ws gc` and `agx ws doctor` compare files the same faster way.
