import { decodeFunctionData, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { worldAbi } from "./common";
import { encodeModuleInstallationCall, registrationSystemAbi } from "./ensureModules";
import { batchCallSystemId, registrationSystemId, type DirectSystemCall } from "./ensureFunctionMigrations";

const moduleAddress = `0x${"11".repeat(20)}` as Address;
const installData = "0x1234" as Hex;

describe("encodeModuleInstallationCall", () => {
  it("dispatches ordinary installs directly to RegistrationSystem", () => {
    const call = encodeModuleInstallationCall({ moduleAddress, installData, installStrategy: "default" });

    expect(call.functionName).toBe("call");
    expect(call.args[0]).toBe(registrationSystemId);
    expect(decodeFunctionData({ abi: registrationSystemAbi, data: call.args[1] })).toMatchObject({
      functionName: "installModule",
      args: [moduleAddress, installData],
    });
  });

  it("dispatches delegated install batches directly to BatchCallSystem", () => {
    const call = encodeModuleInstallationCall({ moduleAddress, installData, installStrategy: "delegation" });

    expect(call.functionName).toBe("call");
    expect(call.args[0]).toBe(batchCallSystemId);
    const batch = decodeFunctionData({ abi: worldAbi, data: call.args[1] });
    expect(batch.functionName).toBe("batchCall");
    if (batch.functionName !== "batchCall") throw new Error("Expected batchCall encoding");
    const [systemCalls] = batch.args as readonly [readonly DirectSystemCall[]];
    expect(systemCalls.map(({ systemId }) => systemId)).toEqual([
      registrationSystemId,
      registrationSystemId,
      registrationSystemId,
    ]);
    expect(
      systemCalls.map(
        ({ callData }) => decodeFunctionData({ abi: registrationSystemAbi, data: callData }).functionName,
      ),
    ).toEqual(["registerDelegation", "installModule", "unregisterDelegation"]);
  });

  it("uses the immutable World kernel for root module installs", () => {
    expect(encodeModuleInstallationCall({ moduleAddress, installData, installStrategy: "root" })).toEqual({
      functionName: "installRootModule",
      args: [moduleAddress, installData],
    });
  });
});
