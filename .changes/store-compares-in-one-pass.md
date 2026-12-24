bump: patch

`agx ws store` started one jj process for each file to compare a folder with its commit, which took over ten minutes for a workspace of 14,000 files. It now reads the object ids of the commit once and hashes the files on disk against them, as `agx ws gc` does; every file is still compared, also one that the commit did not change. A workspace that contains a symlink can be stored: the old comparison took every symlink for a difference and kept the folder. So can one whose only changes are new files, which was kept as if jj had refused them.
