bump: patch

`agx ws refresh` and `agx ws store` keep the files of a stale workspace in its folder however its commit was rewritten elsewhere. 11.12.0 did so after a rebase of that commit alone: when the parent was rewritten too it refused and left the folder without the files, and when the commit had been abandoned the files left the folder and the command succeeded. The files were in jj in each case. The folder now goes to the version that comes from the commit that jj recorded it in; a refusal also leaves the folder there.
