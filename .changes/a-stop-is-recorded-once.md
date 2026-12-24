bump: patch

A run that was stopped during its verification could list the interrupted command twice, as `interrupted` and as `killed`; it is listed once. `agx ws gc` and `agx ws store` take at least one workspace in each run: in a repository where listing the workspaces alone used up the time budget, no run ever got to the first one.
