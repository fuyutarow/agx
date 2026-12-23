bump: patch

`agx ws rm`, `agx ws gc` and a failed `agx ws add` print `ws: buried <workspace> at <path>` on stderr for every checkout they move to the graveyard. It is stored there under another name, so nothing led back to it.
