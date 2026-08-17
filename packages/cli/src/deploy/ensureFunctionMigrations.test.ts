import { decodeFunctionData, toFunctionSelector, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { systemsConfig as worldSystemsConfig } from "@latticexyz/world/mud.config";
import { resourceToHex } from "@latticexyz/common";
import {
  encodeFunctionMigrationCalls,
  encodeLifecycleBatchSystemCall,
  assertLegacyRegistrationBootstrapCurrent,
  batchCallSystemId,
  nativeRegistrationFunctionSignatures,
  nativeRegistrationSystemAbi,
  planRegistrationSystemBootstrap,
  protectedCoreSystemIds,
  requiresRegistrationBootstrap,
  getConfiguredNamespaceIds,
  getSystemMigrationPlan,
  type RegistrationBootstrapPlan,
  validateFunctionMigrationConfig,
} from "./ensureFunctionMigrations";
import type { FunctionMigrationPlan, PlannedSystemRename } from "./functionMigrationPlan";
import type { World } from "@latticexyz/world";
import { worldAbi, type System } from "./common";

const registrationAddress = `0x${"99".repeat(20)}` as Address;
const oldRegistrationAddress = `0x${"98".repeat(20)}` as Address;
const sourceSystemId = `0x7379${"00".repeat(14)}${"11".repeat(16)}` as Hex;
const targetSystemId = `0x7379${"00".repeat(14)}${"22".repeat(16)}` as Hex;
const otherRetirementId = `0x7379${"00".repeat(14)}${"33".repeat(16)}` as Hex;
const implementation = `0x${"44".repeat(20)}` as Address;
const worldAddress = `0x${"aa".repeat(20)}` as Address;
const registrationSystemId = worldSystemsConfig.systems.RegistrationSystem.systemId;

function nativeRegistrationRoutes() {
  return nativeRegistrationFunctionSignatures.map((signature) => {
    const selector = toFunctionSelector(signature);
    return { selector, systemId: registrationSystemId, systemFunctionSelector: selector };
  });
}

function migrationPlan(): FunctionMigrationPlan {
  return {
    functionPlan: { toAdd: [], toSkip: [] },
    migrationsToApply: [
      {
        worldSelector: "0x12345678",
        fromSystemId: sourceSystemId,
        fromSystemFunctionSelector: "0x87654321",
        toSystemId: targetSystemId,
        toSystemFunctionSelector: "0x87654321",
        toSystemFunctionSignature: "run()",
      },
    ],
    migrationsAlreadyApplied: [],
    migrationsNotApplicable: [],
    removalsToApply: [
      {
        worldSelector: "0xaaaaaaaa",
        expectedSystemId: sourceSystemId,
        expectedSystemFunctionSelector: "0xbbbbbbbb",
      },
    ],
    removalsAlreadyApplied: [],
    retirementsToApply: [
      { systemId: sourceSystemId, expectedSystem: implementation, expectedPublicAccess: true },
      {
        systemId: otherRetirementId,
        expectedSystem: `0x${"55".repeat(20)}`,
        expectedPublicAccess: false,
      },
    ],
    retirementsAlreadyApplied: [],
    retirementsNotFound: [],
  };
}

function bootstrapPlan(): RegistrationBootstrapPlan {
  return {
    desiredSystem: {
      address: registrationAddress,
      bytecode: "0x1234",
      deployedBytecodeSize: 2,
      debugLabel: "core registration system",
    },
    expectedSystem: registrationAddress,
    expectedPublicAccess: true,
    upgrade: { currentSystem: oldRegistrationAddress, publicAccess: true },
    selectorsToRegister: [nativeRegistrationFunctionSignatures[0]],
    selectorsToVerify: [nativeRegistrationFunctionSignatures[0]],
  };
}

describe("encodeFunctionMigrationCalls", () => {
  it("bootstraps first, then atomically frees/registers rename addresses before replacing routes", () => {
    const rename: PlannedSystemRename = {
      systemId: sourceSystemId,
      expectedSystem: implementation,
      expectedPublicAccess: true,
      targetSystemId,
      targetSystem: implementation,
      targetPublicAccess: false,
    };
    const calls = encodeFunctionMigrationCalls({
      migrationPlan: migrationPlan(),
      bootstrapPlan: bootstrapPlan(),
      systemRenames: [rename],
      targetRegistrations: [],
    });

    const decoded = calls.map(({ callData }) =>
      decodeFunctionData({ abi: nativeRegistrationSystemAbi, data: callData }),
    );
    expect(decoded.map(({ functionName }) => functionName)).toEqual([
      "registerSystem",
      "registerRootFunctionSelector",
      "retireSystem",
      "replaceSystem",
      "replaceFunctionRoute",
      "unregisterFunctionSelector",
      "retireSystem",
    ]);
    expect(decoded[2]).toMatchObject({
      functionName: "retireSystem",
      args: [sourceSystemId, implementation, true],
    });
    expect(decoded[3]).toMatchObject({
      functionName: "replaceSystem",
      args: [targetSystemId, "0x0000000000000000000000000000000000000000", false, implementation, false],
    });
    expect(decoded[4]).toMatchObject({
      functionName: "replaceFunctionRoute",
      args: ["0x12345678", sourceSystemId, "0x87654321", targetSystemId, "run()"],
    });
    expect(decoded.at(-1)).toMatchObject({
      functionName: "retireSystem",
      args: [otherRetirementId, `0x${"55".repeat(20)}`, false],
    });
  });

  it("targets the immutable kernel call path for lifecycle batches", () => {
    const calls = encodeFunctionMigrationCalls({
      migrationPlan: { ...migrationPlan(), retirementsToApply: [] },
      bootstrapPlan: { ...bootstrapPlan(), upgrade: undefined, selectorsToRegister: [] },
      systemRenames: [],
      targetRegistrations: [],
    });
    const batch = encodeLifecycleBatchSystemCall(calls);

    expect(batch.systemId).toBe(batchCallSystemId);
    expect(decodeFunctionData({ abi: worldAbi, data: batch.callData })).toMatchObject({
      functionName: "batchCall",
      args: [calls],
    });
  });

  it("does not encode an implementation upgrade when the bootstrap is already current", () => {
    const bootstrap = { ...bootstrapPlan(), upgrade: undefined, selectorsToRegister: [] };
    const calls = encodeFunctionMigrationCalls({
      migrationPlan: { ...migrationPlan(), retirementsToApply: [] },
      bootstrapPlan: bootstrap,
      systemRenames: [],
      targetRegistrations: [],
    });

    expect(
      calls.map(
        ({ callData }) => decodeFunctionData({ abi: nativeRegistrationSystemAbi, data: callData }).functionName,
      ),
    ).toEqual(["replaceFunctionRoute", "unregisterFunctionSelector"]);
  });

  it("encodes migration target upgrades with the snapshot address as a CAS guard", () => {
    const currentTarget = `0x${"66".repeat(20)}` as Address;
    const desiredTarget = `0x${"77".repeat(20)}` as Address;
    const calls = encodeFunctionMigrationCalls({
      migrationPlan: { ...migrationPlan(), retirementsToApply: [] },
      bootstrapPlan: { ...bootstrapPlan(), upgrade: undefined, selectorsToRegister: [] },
      systemRenames: [],
      targetRegistrations: [
        {
          systemId: targetSystemId,
          expectedSystem: currentTarget,
          expectedPublicAccess: false,
          system: desiredTarget,
          publicAccess: true,
        },
      ],
    });
    const replacement = decodeFunctionData({ abi: nativeRegistrationSystemAbi, data: calls[0].callData });

    expect(replacement).toMatchObject({
      functionName: "replaceSystem",
      args: [targetSystemId, currentTarget, false, desiredTarget, true],
    });
  });
});

describe("assertLegacyRegistrationBootstrapCurrent", () => {
  it("rejects a RegistrationSystem change after preflight", () => {
    expect(() =>
      assertLegacyRegistrationBootstrapCurrent({
        bootstrapPlan: bootstrapPlan(),
        registration: { system: implementation, publicAccess: true },
      }),
    ).toThrowError("RegistrationSystem changed after selector migration preflight");

    expect(() =>
      assertLegacyRegistrationBootstrapCurrent({
        bootstrapPlan: bootstrapPlan(),
        registration: { system: oldRegistrationAddress, publicAccess: true },
      }),
    ).not.toThrow();
  });
});

describe("getConfiguredNamespaceIds", () => {
  it("includes configured table namespaces in the pre-bootstrap ownership inventory", () => {
    const tableId = resourceToHex({ type: "table", namespace: "foreign", name: "Counter" });
    const namespaceId = resourceToHex({ type: "namespace", namespace: "foreign", name: "" });

    expect(getConfiguredNamespaceIds([tableId])).toEqual([namespaceId]);
  });
});

describe("getSystemMigrationPlan", () => {
  it("reconciles an exact System tuple when its default namespace grant is missing", () => {
    const noLifecycleWrites: FunctionMigrationPlan = {
      ...migrationPlan(),
      migrationsToApply: [],
      removalsToApply: [],
      retirementsToApply: [],
    };
    const system = {
      systemId: targetSystemId,
      allowAll: true,
      prepareDeploy: () => ({ address: implementation, bytecode: "0x" }),
      deployedBytecodeSize: 0,
      abi: [],
      label: "target",
      namespaceLabel: "",
      namespace: "",
      name: "target",
      allowedAddresses: [],
      allowedSystemIds: [],
      worldFunctions: [],
      metadata: { abi: [], worldAbi: [] },
    } satisfies System;
    const state = { systemId: targetSystemId, exists: true, address: implementation, publicAccess: true };
    const libraryMap = { getAddress: () => implementation };

    expect(getSystemMigrationPlan(noLifecycleWrites, [state], [system], worldAddress, libraryMap, [])).toMatchObject({
      requiresSystemReconciliation: true,
      reconciliationSystemIds: [targetSystemId],
    });

    const rootNamespaceId = resourceToHex({ type: "namespace", namespace: "", name: "" });
    expect(
      getSystemMigrationPlan(noLifecycleWrites, [state], [system], worldAddress, libraryMap, [
        { resourceId: rootNamespaceId, address: implementation },
      ]),
    ).toMatchObject({ requiresSystemReconciliation: false, reconciliationSystemIds: [] });
  });

  it("repairs a migration target's missing namespace grant inside the lifecycle batch", () => {
    const pendingMigration: FunctionMigrationPlan = {
      ...migrationPlan(),
      removalsToApply: [],
      retirementsToApply: [],
    };
    const system = {
      systemId: targetSystemId,
      allowAll: true,
      prepareDeploy: () => ({ address: implementation, bytecode: "0x" }),
      deployedBytecodeSize: 0,
      abi: [],
      label: "target",
      namespaceLabel: "",
      namespace: "",
      name: "target",
      allowedAddresses: [],
      allowedSystemIds: [],
      worldFunctions: [],
      metadata: { abi: [], worldAbi: [] },
    } satisfies System;
    const state = { systemId: targetSystemId, exists: true, address: implementation, publicAccess: true };
    const libraryMap = { getAddress: () => implementation };

    expect(getSystemMigrationPlan(pendingMigration, [state], [system], worldAddress, libraryMap, [])).toMatchObject({
      targetRegistrations: [
        {
          systemId: targetSystemId,
          expectedSystem: implementation,
          expectedPublicAccess: true,
          system: implementation,
          publicAccess: true,
        },
      ],
    });

    const rootNamespaceId = resourceToHex({ type: "namespace", namespace: "", name: "" });
    expect(
      getSystemMigrationPlan(pendingMigration, [state], [system], worldAddress, libraryMap, [
        { resourceId: rootNamespaceId, address: implementation },
      ]).targetRegistrations,
    ).toEqual([]);
  });
});

describe("planRegistrationSystemBootstrap", () => {
  it("requires bootstrap planning for ordinary pending System reconciliation", () => {
    const noLifecycleWrites = {
      ...migrationPlan(),
      migrationsToApply: [],
      removalsToApply: [],
      retirementsToApply: [],
    };

    expect(requiresRegistrationBootstrap(noLifecycleWrites, false)).toBe(false);
    expect(requiresRegistrationBootstrap(noLifecycleWrites, true)).toBe(true);
    expect(() =>
      planRegistrationSystemBootstrap({
        worldAddress,
        desiredSystem: bootstrapPlan().desiredSystem,
        registration: { system: oldRegistrationAddress, publicAccess: true },
        routes: [],
        registrationSystemMigration: undefined,
      }),
    ).toThrowError("replacing core Systems is opt-in");
  });

  it("preserves a custom RegistrationSystem that exposes the complete native API", () => {
    const plan = planRegistrationSystemBootstrap({
      worldAddress,
      desiredSystem: bootstrapPlan().desiredSystem,
      registration: { system: oldRegistrationAddress, publicAccess: false },
      routes: nativeRegistrationRoutes(),
      registrationSystemMigration: undefined,
    });

    expect(plan.upgrade).toBeUndefined();
    expect(plan.expectedSystem).toBe(oldRegistrationAddress);
    expect(plan.expectedPublicAccess).toBe(false);
    expect(plan.selectorsToRegister).toEqual([]);
    expect(plan.selectorsToVerify).toEqual(nativeRegistrationFunctionSignatures);
  });

  it("requires explicit consent before replacing a legacy/custom core", () => {
    const input = {
      worldAddress,
      desiredSystem: bootstrapPlan().desiredSystem,
      registration: { system: oldRegistrationAddress, publicAccess: true },
      routes: [],
    } as const;

    expect(() => planRegistrationSystemBootstrap({ ...input, registrationSystemMigration: undefined })).toThrowError(
      "replacing core Systems is opt-in",
    );
    expect(() =>
      planRegistrationSystemBootstrap({
        ...input,
        registrationSystemMigration: { expectedSystem: implementation },
      }),
    ).toThrowError("RegistrationSystem migration guard mismatch");

    const plan = planRegistrationSystemBootstrap({
      ...input,
      registrationSystemMigration: { expectedSystem: oldRegistrationAddress },
    });
    expect(plan.upgrade).toEqual({ currentSystem: oldRegistrationAddress, publicAccess: true });
    expect(plan.selectorsToRegister).toEqual(nativeRegistrationFunctionSignatures);
  });

  it("does not require consent for the current fork implementation", () => {
    const plan = planRegistrationSystemBootstrap({
      worldAddress,
      desiredSystem: bootstrapPlan().desiredSystem,
      registration: { system: registrationAddress, publicAccess: true },
      routes: [],
      registrationSystemMigration: undefined,
    });

    expect(plan.upgrade).toBeUndefined();
    expect(plan.selectorsToRegister).toEqual(nativeRegistrationFunctionSignatures);
  });
});

describe("validateFunctionMigrationConfig", () => {
  function validate(
    deploy: Partial<World["deploy"]>,
    systems: readonly Pick<System, "systemId" | "allowedSystemIds">[] = [],
  ): void {
    validateFunctionMigrationConfig({
      config: {
        deploy: {
          functionRouteMigrations: [],
          functionSelectorRemovals: [],
          systemRetirements: [],
          ...deploy,
        },
      } as World,
      systems,
    });
  }

  it("rejects malformed selectors before planning", () => {
    expect(() =>
      validate({
        functionRouteMigrations: [
          {
            worldSelector: "0x1234" as Hex,
            fromSystemId: sourceSystemId,
            fromSystemFunctionSelector: "0x87654321",
            toSystemId: targetSystemId,
            toSystemFunctionSelector: "0x87654321",
          },
        ],
      }),
    ).toThrowError("worldSelector must be exactly 4 bytes");
  });

  it("rejects non-System resource IDs and zero IDs", () => {
    expect(() => validate({ systemRetirements: [{ systemId: `0x${"00".repeat(32)}` }] })).toThrowError(
      "must be nonzero",
    );

    expect(() => validate({ systemRetirements: [{ systemId: `0x7462${"00".repeat(30)}` }] })).toThrowError(
      "must be a System resource ID",
    );
  });

  it.each(protectedCoreSystemIds)("rejects retirement of core System %s", (systemId) => {
    expect(() => validate({ systemRetirements: [{ systemId }] })).toThrowError("core System");
  });

  it("rejects case-insensitive duplicate selector entries", () => {
    expect(() =>
      validate({
        functionSelectorRemovals: [
          {
            worldSelector: "0xaabbccdd",
            expectedSystemId: sourceSystemId,
            expectedSystemFunctionSelector: "0x12345678",
          },
          {
            worldSelector: "0xAABBCCDD",
            expectedSystemId: sourceSystemId,
            expectedSystemFunctionSelector: "0x12345678",
          },
        ],
      }),
    ).toThrowError("duplicate selector removal");
  });

  it("rejects malformed or zero RegistrationSystem migration guards", () => {
    expect(() => validate({ registrationSystemMigration: { expectedSystem: "0x1234" as Address } })).toThrowError(
      "expectedSystem must be exactly 20 bytes",
    );
    expect(() =>
      validate({
        registrationSystemMigration: {
          expectedSystem: "0x0000000000000000000000000000000000000000",
        },
      }),
    ).toThrowError("expectedSystem must be nonzero");
  });

  it("rejects access-list references to a System being retired", () => {
    const grantee = {
      systemId: targetSystemId,
      allowedSystemIds: [sourceSystemId],
    };

    expect(() => validate({ systemRetirements: [{ systemId: sourceSystemId }] }, [grantee])).toThrowError(
      "is also declared in systemRetirements",
    );
  });

  it("allows access to a distinct configured migration target while retiring its legacy source", () => {
    const grantee = {
      systemId: otherRetirementId,
      allowedSystemIds: [targetSystemId],
    };
    const target = { systemId: targetSystemId, allowedSystemIds: [] };

    expect(() => validate({ systemRetirements: [{ systemId: sourceSystemId }] }, [grantee, target])).not.toThrow();
  });
});
