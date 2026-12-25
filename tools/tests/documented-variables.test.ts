// A variable that changes what a command does and that no reader page names surprises whoever inherits it. Each package's
// README names every variable of agx's own that its source mentions. agx-worker and shared have the stricter check of
// contract.md, in both directions (contract-env.test.ts). A name with _TEST_ is a seam for tests, not an input.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

const tools = join(REPO_ROOT, "tools");
const NAME = /\b(?:AGX|WS|JEX|JEV|USEHOOKS|DISPATCH)_[A-Z0-9_]*[A-Z0-9]\b/gu;
const namesIn = (text: string): string[] =>
  (text.match(NAME) ?? []).filter((name) => !name.includes("_TEST_"));

test.each(["agx", "agx-status", "agx-ticket", "agx-usehooks", "agx-ws", "jex"])(
  "%s documents every variable that its source mentions",
  async (name) => {
    const source = join(tools, name, "src");
    const texts = await Promise.all(
      Array.from(new Bun.Glob("**/*.ts").scanSync(source)).map(async (file) =>
        Bun.file(join(source, file)).text(),
      ),
    );
    expect(texts.length).toBeGreaterThan(0);
    const readme = namesIn(
      await Bun.file(join(tools, name, "README.md")).text(),
    );
    expect(
      [...new Set(texts.flatMap((text) => namesIn(text)))].filter(
        (variable) => !readme.includes(variable),
      ),
    ).toStrictEqual([]);
  },
);
