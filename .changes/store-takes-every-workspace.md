bump: minor

`agx ws store` takes the workspaces that only `agx ws gc` handled. One that no run used is stored when nothing changed in it for 7 days; an edit that jj had not seen keeps it. When the folder of a workspace is gone, its record goes and its commit stays, unless the directory that held the folder is missing too. The README shows how to leave stored commits out of `jj log`.
