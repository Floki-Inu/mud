import { padHex, toFunctionSelector, zeroAddress } from "viem";
import { describe, expect, it } from "vitest";
import { resourceToHex } from "@latticexyz/common";
import worldConfig from "@latticexyz/world/mud.config";
import type { WorldFunction } from "./common";
import {
  assertFunctionSelectorsWriteAccess,
  assertTargetSystemActive,
  getFunctionReconciliationAction,
  getFunctionSystemIdWrite,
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
