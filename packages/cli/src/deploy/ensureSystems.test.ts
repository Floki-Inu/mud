import { decodeFunctionData, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { resourceToHex } from "@latticexyz/common";
import { accessManagementSystemId, nativeRegistrationSystemAbi } from "./ensureFunctionMigrations";
import {
  accessManagementSystemAbi,
  assertNativeSystemReplacementAvailable,
  assertPostLifecycleSystemStates,
  encodeAccessManagementCall,
  encodeSystemRegistrationCallData,
  getSystemAccessDiff,
  resolveAllowedSystemAddress,
} from "./ensureSystems";
import { hasSystemNamespaceGrant } from "./systemAccess";

const systemId = `0x7379${"00".repeat(14)}${"11".repeat(16)}` as Hex;
const desiredSystem = `0x${"22".repeat(20)}` as Address;

describe("encodeSystemRegistrationCallData", () => {
  it("uses zero as the compare-and-swap expectation for an unused System ID", () => {
    const call = decodeFunctionData({
      abi: nativeRegistrationSystemAbi,
      data: encodeSystemRegistrationCallData({
        systemId,
        expectedSystem: "0x0000000000000000000000000000000000000000",
        expectedPublicAccess: false,
        system: desiredSystem,
        publicAccess: true,
      }),
    });

    expect(call).toMatchObject({
      functionName: "replaceSystem",
      args: [systemId, "0x0000000000000000000000000000000000000000", false, desiredSystem, true],
    });
  });

  it("uses the pinned implementation as the expectation for an upgrade", () => {
    const currentSystem = `0x${"33".repeat(20)}` as Address;
    const call = decodeFunctionData({
      abi: nativeRegistrationSystemAbi,
      data: encodeSystemRegistrationCallData({
        systemId,
        expectedSystem: currentSystem,
        expectedPublicAccess: true,
        system: desiredSystem,
        publicAccess: false,
      }),
    });

    expect(call).toMatchObject({
      functionName: "replaceSystem",
      args: [systemId, currentSystem, true, desiredSystem, false],
    });
  });
});

describe("encodeAccessManagementCall", () => {
  it.each(["grantAccess", "revokeAccess"] as const)(
    "dispatches %s directly to the immutable AccessManagementSystem ID",
    (functionName) => {
      const grantee = `0x${"66".repeat(20)}` as Address;
      const call = encodeAccessManagementCall({ functionName, resourceId: systemId, grantee });

      expect(call.systemId).toBe(accessManagementSystemId);
      expect(decodeFunctionData({ abi: accessManagementSystemAbi, data: call.callData })).toMatchObject({
        functionName,
        args: [systemId, grantee],
      });
    },
  );
});

describe("getSystemAccessDiff", () => {
  it("removes an authoritative extra grant omitted from the desired config", () => {
    const desired = `0x${"66".repeat(20)}` as Address;
    const stale = `0x${"77".repeat(20)}` as Address;

    expect(
      getSystemAccessDiff({
        currentAccess: [
          { resourceId: systemId, address: desired },
          { resourceId: systemId, address: stale },
        ],
        desiredAccess: [{ resourceId: systemId, address: desired }],
      }),
    ).toEqual({
      accessToAdd: [],
      accessToRemove: [{ resourceId: systemId, address: stale }],
    });
  });
});

describe("hasSystemNamespaceGrant", () => {
  it("requires the desired implementation's automatic namespace grant", () => {
    const namespaceId = resourceToHex({ type: "namespace", namespace: "", name: "" });

    expect(
      hasSystemNamespaceGrant({
        systemId,
        systemAddress: desiredSystem,
        worldAccess: [{ resourceId: namespaceId, address: desiredSystem }],
      }),
    ).toBe(true);
    expect(
      hasSystemNamespaceGrant({
        systemId,
        systemAddress: desiredSystem,
        worldAccess: [{ resourceId: namespaceId, address: `0x${"88".repeat(20)}` }],
      }),
    ).toBe(false);
  });
});

describe("resolveAllowedSystemAddress", () => {
  it("never resolves a tombstoned System to address(0)", () => {
    expect(() =>
      resolveAllowedSystemAddress({
        granteeSystemId: systemId,
        allowedSystemId: `0x7379${"00".repeat(14)}${"44".repeat(16)}`,
        worldSystemAddress: "0x0000000000000000000000000000000000000000",
        desiredSystemAddress: undefined,
      }),
    ).toThrowError("inactive/tombstoned System");
  });

  it("uses a configured replacement address instead of the stale active implementation", () => {
    expect(
      resolveAllowedSystemAddress({
        granteeSystemId: systemId,
        allowedSystemId: `0x7379${"00".repeat(14)}${"44".repeat(16)}`,
        worldSystemAddress: `0x${"55".repeat(20)}`,
        desiredSystemAddress: desiredSystem,
      }),
    ).toBe(desiredSystem);
  });
});

describe("assertNativeSystemReplacementAvailable", () => {
  it("fails closed when a legacy World drifts after an exact preflight", () => {
    expect(() =>
      assertNativeSystemReplacementAvailable({ pendingSystems: 1, useNativeSystemReplacement: false }),
    ).toThrowError("Configured System state changed after legacy bootstrap preflight");
    expect(() =>
      assertNativeSystemReplacementAvailable({ pendingSystems: 0, useNativeSystemReplacement: false }),
    ).not.toThrow();
  });
});

describe("assertPostLifecycleSystemStates", () => {
  const originalSystem = `0x${"33".repeat(20)}` as Address;
  const concurrentSystem = `0x${"44".repeat(20)}` as Address;
  const replacementSystem = `0x${"55".repeat(20)}` as Address;
  const originalState = { systemId, exists: true, address: originalSystem, publicAccess: true };

  it("rejects late drift instead of adopting it as a new CAS expectation", () => {
    expect(() =>
      assertPostLifecycleSystemStates({
        systemIds: [systemId],
        originalStates: [originalState],
        currentStates: [{ ...originalState, address: concurrentSystem }],
        lifecycleTargets: [],
      }),
    ).toThrowError("changed unexpectedly after deployment preflight");
  });

  it("accepts only the exact projected result for a lifecycle target", () => {
    const lifecycleTargets = [{ systemId, address: replacementSystem, publicAccess: false }];
    expect(() =>
      assertPostLifecycleSystemStates({
        systemIds: [systemId],
        originalStates: [originalState],
        currentStates: [{ ...originalState, address: replacementSystem, publicAccess: false }],
        lifecycleTargets,
      }),
    ).not.toThrow();
    expect(() =>
      assertPostLifecycleSystemStates({
        systemIds: [systemId],
        originalStates: [originalState],
        currentStates: [{ ...originalState, address: concurrentSystem, publicAccess: false }],
        lifecycleTargets,
      }),
    ).toThrowError("changed unexpectedly after deployment preflight");
  });
});
