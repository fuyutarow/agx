// Refuse an edited copy of the shared lint level, which dotfiles owns. A difference in the rules belongs in .oxlintrc.json with
// its reason; `mise run preset -- diff typescript --to <agx>` in dotfiles finds a copy that is out of date.
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const sums = await Bun.file(join(root, ".oxlint/SHA256SUMS")).text();
const lines = sums.trim().split("\n");
for (const line of lines) {
  const [expected, path = ""] = line.split("  ");
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(await Bun.file(join(root, path)).bytes());
  if (hash.digest("hex") === expected) continue;
  process.stderr.write(
    `${path} differs from the file dotfiles owns; undo the edit, or apply the new preset\n`,
  );
  process.exitCode = 1;
}
if (process.exitCode === undefined)
  process.stdout.write(`OK: ${lines.length} shared files are unedited\n`);
