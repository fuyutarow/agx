// The repository's one way into zod: import `z` and `jsonOf` from here, never from "zod" (bunfig.toml refuses it), so
// JSON text is decoded in one step and JSON.parse stays in the codec below.
import { Result } from "better-result";
import { z } from "zod";

export { z };

/**
 * JSON text as zod input: a JSON syntax error becomes a zod issue (code `invalid_format`, format
 * `json`), never a throw — zod does not catch an exception thrown inside a codec or transform.
 */
export const jsonText = z.codec(z.string(), z.unknown(), {
  decode: (text, ctx) => {
    const parsed = Result.try({
      try: (): unknown => JSON.parse(text),
      // zod carries the refusal: the issue below is what a caller sees.
      catch: (cause) =>
        cause instanceof Error ? cause.message : String(cause),
    });
    if (parsed.isOk()) return parsed.value;
    ctx.issues.push({
      code: "invalid_format",
      format: "json",
      input: text,
      message: `not valid JSON: ${parsed.error}`,
    });
    return z.NEVER;
  },
  encode: (value) => JSON.stringify(value),
});

/**
 * JSON text → a value validated by `schema`, in one zod step:
 * `jsonOf(Schema).safeParse(text)` gives the typed value, or a zod error covering both bad JSON
 * and the wrong shape.
 */
export function jsonOf<S extends z.ZodType>(schema: S) {
  return jsonText.pipe(schema);
}
