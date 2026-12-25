bump: patch

agx no longer refuses to start a worker, or to read its configuration, because another jj command wrote to the repository at the same moment. jj then has two operation heads until the next command joins them, which a read-only command may not do; agx reads again for up to ten seconds.
