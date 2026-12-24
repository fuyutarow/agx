bump: patch

`agx ws store` keeps workspaces whose folder is outside `<repo>.ws/`, as `agx ws gc` does. agx makes none there, so somebody put them in their place. 11.13.0 would have stored one when its runs were over for 24 hours or, without a run, when nothing changed in it for 7 days. It also leaves a folder alone that is no longer that workspace, for example another repository in its place; 11.13.0 kept the folder but could record its files in that other repository.
