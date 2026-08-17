import { describe, expect, it } from "vitest";
import { toFunctionSelector, type Address, type Hex } from "viem";
import type { WorldFunction } from "./common";
import { planFunctionMigrations, planSystemRenames, type FunctionRouteMigration } from "./functionMigrationPlan";

const sourceSystemId = `0x7379${"00".repeat(14)}${"11".repeat(16)}` as Hex;
const targetSystemId = `0x7379${"00".repeat(14)}${"22".repeat(16)}` as Hex;
const otherSystemId = `0x7379${"00".repeat(14)}${"33".repeat(16)}` as Hex;
const sourceAddress = `0x${"11".repeat(20)}` as Address;
const runSelector = toFunctionSelector("run()");

function worldFunction(overrides: Partial<WorldFunction> = {}): WorldFunction {
  return {
    signature: "app__run()",
    selector: "0x12345678",
    systemId: targetSystemId,
    systemFunctionSignature: "run()",
    systemFunctionSelector: runSelector,
    ...overrides,
  };
}

function migration(overrides: Partial<FunctionRouteMigration> = {}): FunctionRouteMigration {
  return {
    worldSelector: "0x12345678",
    fromSystemId: sourceSystemId,
    fromSystemFunctionSelector: runSelector,
    toSystemId: targetSystemId,
    toSystemFunctionSelector: runSelector,
    ...overrides,
  };
}

function plan(
  overrides: Partial<Parameters<typeof planFunctionMigrations>[0]> = {},
): ReturnType<typeof planFunctionMigrations> {
  const func = worldFunction();
  return planFunctionMigrations({
    functions: [func],
    routes: [
      {
        selector: func.selector,
        systemId: sourceSystemId,
        systemFunctionSelector: func.systemFunctionSelector,
      },
    ],
    migrations: [migration()],
    removals: [],
    retirements: [],
    systemStates: [],
    desiredSystems: [{ systemId: targetSystemId }],
    ...overrides,
  });
}

describe("planFunctionMigrations", () => {
  it("plans an exact source tuple and projects the destination for function registration", () => {
    const result = plan();

    expect(result.migrationsToApply).toEqual([{ ...migration(), toSystemFunctionSignature: "run()" }]);
    expect(result.migrationsAlreadyApplied).toEqual([]);
    expect(result.functionPlan.toAdd).toEqual([]);
    expect(result.functionPlan.toSkip).toEqual([worldFunction()]);
  });

  it("treats the exact destination tuple as an idempotent no-op", () => {
    const func = worldFunction();
    const result = plan({
      routes: [
        {
          selector: func.selector,
          systemId: targetSystemId,
          systemFunctionSelector: func.systemFunctionSelector,
        },
      ],
    });

    expect(result.migrationsToApply).toEqual([]);
    expect(result.migrationsAlreadyApplied).toEqual([migration()]);
  });

  it("treats a missing route as fresh-world not-applicable only when its sources never existed", () => {
    const result = plan({ routes: [], systemStates: [] });

    expect(result.migrationsNotApplicable).toEqual([migration()]);
    expect(result.functionPlan.toAdd).toEqual([worldFunction()]);
  });

  it("rejects a missing route when a declared source System exists or is retired", () => {
    expect(() =>
      plan({
        routes: [],
        systemStates: [
          {
            systemId: sourceSystemId,
            exists: true,
            address: "0x0000000000000000000000000000000000000000",
            publicAccess: false,
          },
        ],
      }),
    ).toThrowError("Selector migration preflight failed");
  });

  it("accepts chained alternative source tuples with one canonical destination", () => {
    const priorCanonicalId = `0x7379${"00".repeat(14)}${"44".repeat(16)}` as Hex;
    const alternatives = [migration(), migration({ fromSystemId: priorCanonicalId })];
    const func = worldFunction();
    const result = plan({
      migrations: alternatives,
      routes: [
        {
          selector: func.selector,
          systemId: priorCanonicalId,
          systemFunctionSelector: func.systemFunctionSelector,
        },
      ],
    });

    expect(result.migrationsToApply).toEqual([{ ...alternatives[1], toSystemFunctionSignature: "run()" }]);
  });

  it("accepts alternative source selectors from the same legacy System ID", () => {
    const alternate = migration({ fromSystemFunctionSelector: "0xaaaaaaaa" });
    const result = plan({
      migrations: [migration(), alternate],
      routes: [
        {
          selector: alternate.worldSelector,
          systemId: alternate.fromSystemId,
          systemFunctionSelector: alternate.fromSystemFunctionSelector,
        },
      ],
    });

    expect(result.migrationsToApply).toEqual([{ ...alternate, toSystemFunctionSignature: "run()" }]);
  });

  it("rejects alternative sources with a non-canonical final destination", () => {
    expect(() =>
      plan({
        migrations: [migration(), migration({ fromSystemId: otherSystemId, toSystemId: sourceSystemId })],
      }),
    ).toThrowError("does not match an exact configured destination route");
  });

  it("rejects every route other than the exact source or destination", () => {
    const func = worldFunction();

    expect(() =>
      plan({
        routes: [
          {
            selector: func.selector,
            systemId: otherSystemId,
            systemFunctionSelector: func.systemFunctionSelector,
          },
        ],
      }),
    ).toThrowError(`Selector migration preflight failed for ${func.selector}`);
  });

  it("requires migrations to match an exact configured destination", () => {
    expect(() => plan({ migrations: [migration({ toSystemFunctionSelector: "0xaaaaaaaa" })] })).toThrowError(
      "does not match an exact configured destination route",
    );
  });

  it("plans exact removals and treats an absent selector as already applied", () => {
    const removal = {
      worldSelector: "0xaaaaaaaa" as Hex,
      expectedSystemId: sourceSystemId,
      expectedSystemFunctionSelector: "0xbbbbbbbb" as Hex,
    };
    const base = {
      functions: [] as WorldFunction[],
      migrations: [],
      removals: [removal],
      retirements: [],
      systemStates: [],
      desiredSystems: [],
    };

    const pending = planFunctionMigrations({
      ...base,
      routes: [
        {
          selector: removal.worldSelector,
          systemId: removal.expectedSystemId,
          systemFunctionSelector: removal.expectedSystemFunctionSelector,
        },
      ],
    });
    expect(pending.removalsToApply).toEqual([removal]);

    const applied = planFunctionMigrations({ ...base, routes: [] });
    expect(applied.removalsAlreadyApplied).toEqual([removal]);
  });

  it("rejects a removal that is still desired", () => {
    const func = worldFunction();
    expect(() =>
      plan({
        migrations: [],
        removals: [
          {
            worldSelector: func.selector,
            expectedSystemId: sourceSystemId,
            expectedSystemFunctionSelector: func.systemFunctionSelector,
          },
        ],
      }),
    ).toThrowError("is still present in the configured World ABI");
  });

  it("skips missing and tombstoned retirements", () => {
    const tombstonedId = `0x7379${"00".repeat(14)}${"44".repeat(16)}` as Hex;
    const result = plan({
      retirements: [{ systemId: otherSystemId }, { systemId: tombstonedId }],
      systemStates: [
        {
          systemId: tombstonedId,
          exists: true,
          address: "0x0000000000000000000000000000000000000000",
          publicAccess: false,
        },
      ],
    });

    expect(result.retirementsNotFound).toEqual([{ systemId: otherSystemId }]);
    expect(result.retirementsAlreadyApplied).toEqual([{ systemId: tombstonedId }]);
  });

  it("refuses to retire a system while any unplanned selector still references it", () => {
    const func = worldFunction();
    expect(() =>
      plan({
        routes: [
          {
            selector: func.selector,
            systemId: sourceSystemId,
            systemFunctionSelector: func.systemFunctionSelector,
          },
          {
            selector: "0xaaaaaaaa",
            systemId: sourceSystemId,
            systemFunctionSelector: "0xbbbbbbbb",
          },
        ],
        retirements: [{ systemId: sourceSystemId }],
        systemStates: [{ systemId: sourceSystemId, exists: true, address: sourceAddress, publicAccess: true }],
      }),
    ).toThrowError("live selector routes would still reference it");
  });

  it("allows retirement after all live routes are migrated or removed", () => {
    const result = plan({
      retirements: [{ systemId: sourceSystemId }],
      systemStates: [{ systemId: sourceSystemId, exists: true, address: sourceAddress, publicAccess: true }],
    });

    expect(result.retirementsToApply).toEqual([
      { systemId: sourceSystemId, expectedSystem: sourceAddress, expectedPublicAccess: true },
    ]);
  });

  it("plans a same-implementation system rename when the target ID is unused", () => {
    const result = plan({
      retirements: [{ systemId: sourceSystemId }],
      systemStates: [
        { systemId: sourceSystemId, exists: true, address: sourceAddress, publicAccess: true },
        {
          systemId: targetSystemId,
          exists: false,
          address: "0x0000000000000000000000000000000000000000",
          publicAccess: false,
        },
      ],
    });

    expect(
      planSystemRenames(
        result,
        [{ systemId: targetSystemId, address: sourceAddress, publicAccess: true }],
        [
          { systemId: sourceSystemId, exists: true, address: sourceAddress, publicAccess: true },
          {
            systemId: targetSystemId,
            exists: false,
            address: "0x0000000000000000000000000000000000000000",
            publicAccess: false,
          },
        ],
      ),
    ).toEqual([
      {
        systemId: sourceSystemId,
        expectedSystem: sourceAddress,
        expectedPublicAccess: true,
        targetSystemId,
        targetSystem: sourceAddress,
        targetPublicAccess: true,
      },
    ]);
  });

  it("rejects a same-implementation rename into an active or tombstoned target ID", () => {
    const result = plan({
      retirements: [{ systemId: sourceSystemId }],
      systemStates: [{ systemId: sourceSystemId, exists: true, address: sourceAddress, publicAccess: true }],
    });

    expect(() =>
      planSystemRenames(
        result,
        [{ systemId: targetSystemId, address: sourceAddress, publicAccess: true }],
        [
          { systemId: sourceSystemId, exists: true, address: sourceAddress, publicAccess: true },
          {
            systemId: targetSystemId,
            exists: true,
            address: "0x0000000000000000000000000000000000000000",
            publicAccess: false,
          },
        ],
      ),
    ).toThrowError("target resource ID is not unused");
  });

  it("keeps the ordinary no-config selector guard fail-closed", () => {
    const func = worldFunction();
    expect(() =>
      planFunctionMigrations({
        functions: [func],
        routes: [
          {
            selector: func.selector,
            systemId: sourceSystemId,
            systemFunctionSelector: func.systemFunctionSelector,
          },
        ],
        migrations: [],
        removals: [],
        retirements: [],
        systemStates: [],
        desiredSystems: [{ systemId: targetSystemId }],
      }),
    ).toThrowError("is already registered with a different route");
  });
});
