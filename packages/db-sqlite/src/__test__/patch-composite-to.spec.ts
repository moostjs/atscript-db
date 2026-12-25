import { expect, it } from "vite-plus/test";

import { createAdapter } from "../index";
import { prepareFixtures } from "./test-utils";

// WHY: it said that the foreign key is null, although both of its fields are set.
it("a patch through a foreign key of several fields says what it cannot do", async () => {
  await prepareFixtures();
  const { PcLine, PcShipment } = (await import("./fixtures/patch-composite-to.as")) as any;
  const space = createAdapter(":memory:");
  const lines = space.getTable(PcLine) as any;
  const shipments = space.getTable(PcShipment) as any;
  await lines.ensureTable();
  await shipments.ensureTable();
  await lines.insertOne({ orderId: 1, lineNo: 2, note: "a" });
  await shipments.insertOne({ id: 1, orderId: 1, lineNo: 2 });
  await expect(shipments.updateOne({ id: 1, line: { note: "b" } })).rejects.toMatchObject({
    code: "INVALID_QUERY",
    errors: [
      { path: "line", message: expect.stringContaining("several fields (orderId, lineNo)") },
    ],
  });
});
