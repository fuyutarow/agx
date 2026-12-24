bump: minor

`agx ws gc` collects the workspace of a run that nobody judged once 24 hours have passed since its end and nothing in it can be lost: no change outside trunk, no edit that jj has not recorded, no untracked file. Until now such a workspace stayed for ever. `agx ws rm` follows the same rule. To continue such a run later, create the workspace again with `agx ws add`.
