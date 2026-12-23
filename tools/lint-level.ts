// Refuse an edited copy of the shared level. dotfiles owns those files, and a difference of agx belongs in .oxlintrc.json
// with its reason; `mise run preset -- diff typescript --to <agx>` in dotfiles finds a copy that is out of date.
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const lines = (await Bun.file(join(root, ".oxlint/SHA256SUMS")).text())
  .trim()
  .split("\n");
for (const line of lines) {
  const [expected, path = ""] = line.split("  ");
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(await Bun.file(join(root, path)).bytes());
  if (hash.digest("hex") === expected) continue;
  process.stderr.write(
    `${path} differs from the shared level; put the difference in .oxlintrc.json, or copy the new version and its sum\n`,
  );
  process.exitCode = 1;
}
if (process.exitCode === undefined)
  process.stdout.write(`OK: ${lines.length} shared files are unedited\n`);
