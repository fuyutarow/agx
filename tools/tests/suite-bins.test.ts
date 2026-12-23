import { expect, test } from "bun:test";
import rootPackage from "#package.json" with { type: "json" };
import wsPackage from "@agx/agx-ws/package.json" with { type: "json" };
import ticketPackage from "@agx/agx-ticket/package.json" with { type: "json" };

test("only prefixed workspace and ticket bins are exported", () => {
  expect(Object.hasOwn(rootPackage.bin, "ws")).toBe(false);
  expect(Object.hasOwn(rootPackage.bin, "tkt")).toBe(false);
  expect(rootPackage.bin["agx-ws"]).toBe("tools/agx-ws/src/ws.ts");
  expect(rootPackage.bin["agx-ticket"]).toBe("tools/agx-ticket/src/tkt.ts");
  expect(rootPackage.bin["agx-status"]).toBe("tools/agx-status/src/status.ts");
  expect(Object.hasOwn(rootPackage.bin, "agx-msg")).toBe(false);
  expect(Object.hasOwn(rootPackage.bin, "xmsg")).toBe(false);
  expect(Object.hasOwn(wsPackage.bin, "ws")).toBe(false);
  expect(Object.hasOwn(ticketPackage.bin, "tkt")).toBe(false);
  expect(wsPackage.bin["agx-ws"]).toBe("src/ws.ts");
  expect(ticketPackage.bin["agx-ticket"]).toBe("src/tkt.ts");
  expect(rootPackage.bin.agx).toBe("tools/agx/src/agx.ts");
  expect(rootPackage.bin["agx-worker"]).toBe(
    "tools/agx-worker/src/next/cli.ts",
  );
  expect(Object.hasOwn(rootPackage.bin, "agx-run")).toBe(false);
});
