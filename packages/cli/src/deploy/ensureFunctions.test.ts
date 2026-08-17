import { decodeFunctionData, toFunctionSelector } from "viem";
import { describe, expect, it } from "vitest";
import { resourceToHex } from "@latticexyz/common";
import type { WorldFunction } from "./common";
import { encodeFunctionRegistrationCall } from "./ensureFunctions";
import { nativeRegistrationSystemAbi, registrationSystemId } from "./ensureFunctionMigrations";

function worldFunction(namespace: string): WorldFunction {
  const systemFunctionSignature = "run()";
  const signature = namespace === "" ? systemFunctionSignature : `${namespace}__${systemFunctionSignature}`;
  return {
    signature,
    selector: toFunctionSelector(signature),
    systemId: resourceToHex({ type: "system", namespace, name: "Runner" }),
    systemFunctionSignature,
    systemFunctionSelector: toFunctionSelector(systemFunctionSignature),
  };
}

describe("encodeFunctionRegistrationCall", () => {
  it("encodes namespaced function registration for direct RegistrationSystem dispatch", () => {
    const func = worldFunction("app");
    const call = encodeFunctionRegistrationCall(func);

    expect(call.systemId).toBe(registrationSystemId);
    expect(decodeFunctionData({ abi: nativeRegistrationSystemAbi, data: call.callData })).toMatchObject({
      functionName: "registerFunctionSelector",
      args: [func.systemId, func.systemFunctionSignature],
    });
  });

  it("encodes root function registration for direct RegistrationSystem dispatch", () => {
    const func = worldFunction("");
    const call = encodeFunctionRegistrationCall(func);

    expect(call.systemId).toBe(registrationSystemId);
    expect(decodeFunctionData({ abi: nativeRegistrationSystemAbi, data: call.callData })).toMatchObject({
      functionName: "registerRootFunctionSelector",
      args: [func.systemId, func.systemFunctionSignature, func.systemFunctionSignature],
    });
  });
});
