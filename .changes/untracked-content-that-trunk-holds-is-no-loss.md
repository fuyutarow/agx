bump: minor

`agx ws gc` no longer keeps a workspace for an untracked file whose content is on trunk under any path. It compares the content, not the name, so results that were landed under another path let their workspace go. One file that trunk does not hold still keeps the workspace and is named.
