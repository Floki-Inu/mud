import { decodeFunctionData, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { resourceToHex } from "@latticexyz/common";
import { nativeRegistrationSystemAbi, registrationSystemId } from "./ensureFunctionMigrations";
import { encodeTableRegistrationCall } from "./ensureTables";

describe("encodeTableRegistrationCall", () => {
  it("encodes table registration for direct RegistrationSystem dispatch", () => {
    const tableId = resourceToHex({ type: "table", namespace: "app", name: "Counter" });
    const fieldLayout = `0x${"11".repeat(32)}` as Hex;
    const keySchema = `0x${"22".repeat(32)}` as Hex;
    const valueSchema = `0x${"33".repeat(32)}` as Hex;
    const call = encodeTableRegistrationCall({
      tableId,
      fieldLayout,
      keySchema,
      valueSchema,
      keyNames: ["id"],
      fieldNames: ["value"],
    });

    expect(call.systemId).toBe(registrationSystemId);
    expect(decodeFunctionData({ abi: nativeRegistrationSystemAbi, data: call.callData })).toMatchObject({
      functionName: "registerTable",
      args: [tableId, fieldLayout, keySchema, valueSchema, ["id"], ["value"]],
    });
  });
});
