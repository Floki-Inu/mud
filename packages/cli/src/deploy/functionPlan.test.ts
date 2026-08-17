import { describe, expect, it } from "vitest";
import { Hex, toFunctionSelector, zeroHash } from "viem";
import { resourceToHex } from "@latticexyz/common";
import { WorldFunction } from "./common";
import { assertFunctionPlanApplied, planFunctionRegistrations } from "./functionPlan";

const sourceSystemId = `0x${"11".repeat(32)}` as Hex;
const targetSystemId = `0x${"22".repeat(32)}` as Hex;

function worldFunction(overrides: Partial<WorldFunction> = {}): WorldFunction {
  return {
    signature: "app__run()",
    selector: "0x12345678",
    systemId: targetSystemId,
    systemFunctionSignature: "run()",
    systemFunctionSelector: "0x87654321",
    ...overrides,
  };
}

describe("planFunctionRegistrations", () => {
  it("adds missing routes", () => {
    const func = worldFunction();

    expect(planFunctionRegistrations([func], [])).toEqual({ toAdd: [func], toSkip: [], toReconcile: [] });
  });

  it("skips routes only when the complete tuple matches", () => {
    const func = worldFunction();

    expect(
      planFunctionRegistrations(
        [func],
        [
          {
            selector: func.selector,
            systemId: func.systemId,
            systemFunctionSelector: func.systemFunctionSelector,
          },
        ],
      ),
    ).toEqual({ toAdd: [], toSkip: [func], toReconcile: [] });
  });

  it("reconciles a selector registered to another System when the System function selector is exact", () => {
    const func = worldFunction();
    const expectedRoute = {
      selector: func.selector,
      systemId: sourceSystemId,
      systemFunctionSelector: func.systemFunctionSelector,
    };

    expect(planFunctionRegistrations([func], [expectedRoute])).toEqual({
      toAdd: [],
      toSkip: [],
      toReconcile: [{ func, expectedRoute }],
    });
  });

  it("rejects a selector registered to another system function", () => {
    const func = worldFunction();

    expect(() =>
      planFunctionRegistrations(
        [func],
        [
          {
            selector: func.selector,
            systemId: func.systemId,
            systemFunctionSelector: "0xaaaaaaaa",
          },
        ],
      ),
    ).toThrowError(`Registered: systemId=${targetSystemId}, systemFunctionSelector=0xaaaaaaaa`);
  });

  it("rejects malformed partial routes instead of treating them as reconcilable", () => {
    const func = worldFunction();

    expect(() =>
      planFunctionRegistrations(
        [func],
        [{ selector: func.selector, systemId: zeroHash, systemFunctionSelector: func.systemFunctionSelector }],
      ),
    ).toThrowError("has a malformed registered route");
  });

  it("plans the two real PlayerStash selector repairs", () => {
    const legacySystemId = resourceToHex({ type: "system", namespace: "valhalla", name: "PlayerStashSyste" });
    const desiredSystemId = resourceToHex({ type: "system", namespace: "valhalla", name: "p_stash" });
    const systemSignatures = [
      "exchangeItems(uint64[],uint64[],uint64[],uint64[])",
      "exchangeAmulets(uint64[],uint64[])",
    ];
    const functions = systemSignatures.map(
      (systemFunctionSignature): WorldFunction => ({
        signature: `valhalla__${systemFunctionSignature}`,
        selector: toFunctionSelector(`valhalla__${systemFunctionSignature}`),
        systemId: desiredSystemId,
        systemFunctionSignature,
        systemFunctionSelector: toFunctionSelector(systemFunctionSignature),
      }),
    );
    const routes = functions.map((func) => ({
      selector: func.selector,
      systemId: legacySystemId,
      systemFunctionSelector: func.systemFunctionSelector,
    }));

    expect(planFunctionRegistrations(functions, routes)).toEqual({
      toAdd: [],
      toSkip: [],
      toReconcile: functions.map((func, index) => ({ func, expectedRoute: routes[index] })),
    });
  });

  it("rejects conflicting configured functions", () => {
    const first = worldFunction();
    const second = worldFunction({
      signature: "app__other()",
      systemFunctionSignature: "other()",
      systemFunctionSelector: "0xaaaaaaaa",
    });

    expect(() => planFunctionRegistrations([first, second], [])).toThrowError(
      `Configured functions collide on world selector ${first.selector}.`,
    );
  });

  it("deduplicates exact configured functions", () => {
    const func = worldFunction();

    expect(planFunctionRegistrations([func, func], [])).toEqual({ toAdd: [func], toSkip: [], toReconcile: [] });
  });
});

describe("assertFunctionPlanApplied", () => {
  it("rejects routes that remain missing", () => {
    const func = worldFunction();

    expect(() => assertFunctionPlanApplied({ toAdd: [func], toSkip: [], toReconcile: [] })).toThrowError(
      `Function route verification failed after deployment`,
    );
  });

  it("rejects routes that still need reconciliation", () => {
    const func = worldFunction();
    const expectedRoute = {
      selector: func.selector,
      systemId: sourceSystemId,
      systemFunctionSelector: func.systemFunctionSelector,
    };

    expect(() =>
      assertFunctionPlanApplied({ toAdd: [], toSkip: [], toReconcile: [{ func, expectedRoute }] }),
    ).toThrowError("Routes still pointing at stale System IDs");
  });
});
