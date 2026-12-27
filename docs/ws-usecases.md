# Workspace usecases

Stages are **create** (`agx ws add`, including `agx worker dispatch`'s workspace step), **use** (a worker runs in the
workspace), **land** (its change reaches trunk) and **end** (`agx ws rm` or `agx ws store`). Test files are under
`tools/agx-ws/tests/`.

| Stage  | ID              | Story                                                                                                | Test                                              |
| ------ | --------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| create | ADD-COST        | `add` starts a fixed number of `jj` processes, however long the history and however many workspaces. | `add-hang.test.ts`, `jj-call-count.test.ts`       |
| use    | USE-LIVE        | A live, continuing or newly ended unjudged run keeps its workspace.                                  | `workspace-forget-discover.test.ts`               |
| land   | LAND-TRUNK      | A change reachable from the declared trunk or a remote bookmark is recognized as landed.             | `ws-usecases.test.ts` (U2), `ws-contract.test.ts` |
| land   | LAND-COPY       | A change that landed as a copy is recognized by a landed record.                                     | `landed-record.test.ts`                           |
| end    | RM-UNLANDED     | Unpushed changes are kept and named.                                                                 | `ws-usecases.test.ts` (U3)                        |
| end    | RM-ORPHAN       | `rm` compares an unregistered sibling's files with trunk and refuses removal if any differ.          | `ws-usecases.test.ts` (U5)                        |
| end    | RM-UNTRACKED    | Regenerable paths do not keep a workspace; other untracked files are kept and named.                 | `ws-contract.test.ts`, `rm-judgement.test.ts`     |
| end    | RM-MISE         | Removing a workspace removes only its own mise tracked-config and trusted-config entries.            | `ws-usecases.test.ts` (U10)                       |
| end    | RM-WORKER-STORE | `rm` removes a worker store created by `agx ws add --worker-store`.                                  | `ws-usecases.test.ts` (U11)                       |
| end    | END-LOCK        | The workspace lock covers forget plus tombstone rename, not the deletion of a large tombstone.       | `ws-usecases.test.ts` (U9)                        |
| end    | STORE-KEEPS     | A finished workspace becomes a commit that holds every file.                                         | `store.test.ts`                                   |

## Gaps

- `add` has no admission limit on the number or size of a repository's workspaces, and no queue.
