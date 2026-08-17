import { padHex, toFunctionSelector, toHex, zeroAddress } from "viem";
import { describe, expect, it, vi } from "vitest";
import { resourceToHex } from "@latticexyz/common";
import worldConfig from "@latticexyz/world/mud.config";
import type { CommonDeployOptions, WorldFunction } from "./common";
import {
  assertFunctionSelectorsWriteAccess,
  assertTargetSystemActive,
  getFunctionReconciliationAction,
  getFunctionSystemIdWrite,
  getLatestWorldDeploy,
} from "./ensureFunctions";

const sourceSystemId = `0x${"11".repeat(32)}` as const;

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

describe("FunctionSelectors System ID reconciliation", () => {
  it("bypasses viem's block-number cache for immediately consecutive latest reads", async () => {
    const request = vi.fn().mockResolvedValueOnce(toHex(100n)).mockResolvedValueOnce(toHex(101n));
    const client = {
      uid: "ensure-functions-latest-block-test",
      cacheTime: 10_000,
      request,
    } as unknown as CommonDeployOptions["client"];
    const worldDeploy: CommonDeployOptions["worldDeploy"] = {
      address: zeroAddress,
      worldVersion: "2.0.2",
      storeVersion: "2.0.2",
      deployBlock: 1n,
      stateBlock: 99n,
    };

    const first = await getLatestWorldDeploy({ client, worldDeploy });
    const second = await getLatestWorldDeploy({ client, worldDeploy });

    expect(first.stateBlock).toBe(100n);
    expect(second.stateBlock).toBe(101n);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("encodes a write to field zero and the exact world-selector key", () => {
    const func = worldFunction("valhalla");

    expect(getFunctionSystemIdWrite(func)).toMatchObject({
      keyTuple: [padHex(func.selector, { dir: "right", size: 32 })],
      fieldIndex: 0,
      data: func.systemId,
    });
  });

  it("accepts either namespace-level or table-level Store access", () => {
    const caller = "0x1111111111111111111111111111111111111111";
    const tableId = worldConfig.namespaces.world.tables.FunctionSelectors.tableId;

    expect(() =>
      assertFunctionSelectorsWriteAccess({ caller, namespaceAccess: true, tableAccess: false }),
    ).not.toThrow();
    expect(() =>
      assertFunctionSelectorsWriteAccess({ caller, namespaceAccess: false, tableAccess: true }),
    ).not.toThrow();
    expect(() =>
      assertFunctionSelectorsWriteAccess({ caller, namespaceAccess: false, tableAccess: false }),
    ).toThrowError(
      [
        `Deployer ${caller} cannot reconcile World function routes because it lacks Store write access to the FunctionSelectors table (${tableId}).`,
        `The owner of the \`world\` namespace must grant ${caller} access to that table once.`,
      ].join("\n"),
    );
  });

  it("requires an active destination System", () => {
    const func = worldFunction("valhalla");

    expect(() => assertTargetSystemActive(func.systemId, "0x2222222222222222222222222222222222222222")).not.toThrow();
    expect(() => assertTargetSystemActive(func.systemId, zeroAddress)).toThrowError("inactive target System");
  });

  it("writes only while the latest route is still the planned exact source", () => {
    const func = worldFunction("valhalla");
    const expectedRoute = {
      selector: func.selector,
      systemId: sourceSystemId,
      systemFunctionSelector: func.systemFunctionSelector,
    };
    const reconciliation = { func, expectedRoute };

    expect(getFunctionReconciliationAction({ reconciliation, currentRoute: expectedRoute })).toBe("write");
    expect(
      getFunctionReconciliationAction({
        reconciliation,
        currentRoute: { ...expectedRoute, systemId: func.systemId },
      }),
    ).toBe("skip");
  });

  it("fails closed on an absent, selector-changed, or System-ID-drifted latest route", () => {
    const func = worldFunction("valhalla");
    const expectedRoute = {
      selector: func.selector,
      systemId: sourceSystemId,
      systemFunctionSelector: func.systemFunctionSelector,
    };
    const reconciliation = { func, expectedRoute };

    expect(() => getFunctionReconciliationAction({ reconciliation, currentRoute: undefined })).toThrowError(
      "unknown current route",
    );
    expect(() =>
      getFunctionReconciliationAction({
        reconciliation,
        currentRoute: { ...expectedRoute, systemFunctionSelector: "0xaaaaaaaa" },
      }),
    ).toThrowError("changed System function selector");
    expect(() =>
      getFunctionReconciliationAction({
        reconciliation,
        currentRoute: { ...expectedRoute, systemId: `0x${"33".repeat(32)}` },
      }),
    ).toThrowError("changed after deployment planning");
  });
});
