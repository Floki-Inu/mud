import { decodeFunctionData } from "viem";
import { describe, expect, it } from "vitest";
import { resourceToHex } from "@latticexyz/common";
import { encodeNamespaceRegistrationCall } from "./ensureNamespaceOwner";
import { nativeRegistrationSystemAbi, registrationSystemId } from "./ensureFunctionMigrations";

describe("encodeNamespaceRegistrationCall", () => {
  it("encodes namespace registration for direct RegistrationSystem dispatch", () => {
    const namespaceId = resourceToHex({ type: "namespace", namespace: "app", name: "" });
    const call = encodeNamespaceRegistrationCall(namespaceId);

    expect(call.systemId).toBe(registrationSystemId);
    expect(decodeFunctionData({ abi: nativeRegistrationSystemAbi, data: call.callData })).toMatchObject({
      functionName: "registerNamespace",
      args: [namespaceId],
    });
  });
});
