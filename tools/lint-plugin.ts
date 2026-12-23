// The one check of this repository that no built-in rule has. It is a rule of its own, not an entry of
// no-restricted-syntax, so oxlint-suppressions.json counts it apart from the other prohibitions.
const UNBOUNDED_SPAWN =
  "CallExpression[callee.object.name='Bun'][callee.property.name=/^spawn(Sync)?$/]:not(:has(ObjectExpression > Property[key.name=/^(timeout|signal)$/]))";

export default {
  meta: { name: "agx" },
  rules: {
    "spawn-needs-bound": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          unbounded:
            "A child process needs a bound: pass timeout or signal, or the caller waits for ever.",
        },
      },
      create: (context: {
        report: (found: { node: unknown; messageId: "unbounded" }) => void;
      }) => ({
        [UNBOUNDED_SPAWN]: (node: unknown) => {
          context.report({ node, messageId: "unbounded" });
        },
      }),
    },
  },
};
