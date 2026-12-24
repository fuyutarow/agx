bump: patch

`agx ws store` keeps workspaces whose folder is outside `<repo>.ws/`, as `agx ws gc` does. agx makes none there, so somebody put them in their place. 11.13.0 would have stored one when its runs were over for 24 hours or, without a run, when nothing changed in it for 7 days.
