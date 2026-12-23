bump: patch

In a repository without a remote, `agx ws add --json` reports the commit the workspace starts from (`@-`) as its base. It reported the current change (`@`).
