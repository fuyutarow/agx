import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Puts a rip into the folder that, like the real one, moves its argument to the same path under $RIP_GRAVEYARD. */
export function putFakeRip(bin: string): void {
  const file = join(bin, "rip");
  writeFileSync(
    file,
    '#!/bin/sh\ntarget="$RIP_GRAVEYARD$(realpath "$1")"; mkdir -p "$(dirname "$target")"; mv "$1" "$target"\n',
  );
  chmodSync(file, 0o755);
}
