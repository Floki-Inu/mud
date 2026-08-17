import { describe, expect, it } from "vitest";
import { Hex } from "viem";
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

    expect(planFunctionRegistrations([func], [])).toEqual({ toAdd: [func], toSkip: [] });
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
    ).toEqual({ toAdd: [], toSkip: [func] });
  });

  it("rejects a selector registered to another system", () => {
    const func = worldFunction();

    expect(() =>
      planFunctionRegistrations(
        [func],
        [
          {
            selector: func.selector,
            systemId: sourceSystemId,
            systemFunctionSelector: func.systemFunctionSelector,
          },
        ],
      ),
    ).toThrowError(
      [
        `World function ${func.signature} (${func.selector}) is already registered with a different route.`,
        `Configured: systemId=${targetSystemId}, systemFunctionSelector=${func.systemFunctionSelector}`,
        `Registered: systemId=${sourceSystemId}, systemFunctionSelector=${func.systemFunctionSelector}`,
      ].join("\n"),
    );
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

    expect(planFunctionRegistrations([func, func], [])).toEqual({ toAdd: [func], toSkip: [] });
  });
});

describe("assertFunctionPlanApplied", () => {
  it("rejects routes that remain missing", () => {
    const func = worldFunction();

    expect(() => assertFunctionPlanApplied({ toAdd: [func], toSkip: [] })).toThrowError(
      `Function route verification failed after deployment`,
    );
  });
});
