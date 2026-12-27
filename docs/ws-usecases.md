# Workspace usecases

Stages are **create** (`agx ws add`, including `agx worker dispatch`'s workspace step), **use** (a worker runs in the
workspace) and **end** (`agx ws rm` or `agx ws store`). Test files are under `tools/agx-ws/tests/`.

| Stage  | Story                                                                                                | Test                                        |
| ------ | ---------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| create | `add` starts a fixed number of `jj` processes, however long the history and however many workspaces. | `add-hang.test.ts`, `jj-call-count.test.ts` |
| use    | A live, continuing or newly ended unjudged run keeps its workspace.                                  | `workspace-rm.test.ts`, `store.test.ts`     |
| end    | Whatever the folder holds is in a commit that is named, and comes back from it.                      | `workspace-rm.test.ts`, `store.test.ts`     |
| end    | A folder that jj cannot read becomes a commit too.                                                   | `workspace-rm.test.ts`                      |
| end    | Removing a workspace removes only its own mise tracked-config and trusted-config entries.            | `workspace-rm.test.ts`                      |

## Gaps

- `add` has no admission limit on the number or size of a repository's workspaces, and no queue.
