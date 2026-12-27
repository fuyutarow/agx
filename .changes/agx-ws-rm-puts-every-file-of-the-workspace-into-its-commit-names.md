---
bump: minor
---

agx ws rm puts every file of the workspace into its commit, names that commit, and removes the folder. Unlanded changes no longer stop it: agx ws add <slug> --rev <commit> brings the files back. A folder whose .jj is damaged or missing becomes a commit too. A live or unjudged run, a working process, [ws].keep and a file that jj does not take still keep the workspace. agx ws landed and rm --discard-broken are gone, since nothing asks them any more.
