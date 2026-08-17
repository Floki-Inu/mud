import { type Address, type Hex, encodeFunctionData, getAddress, zeroAddress } from "viem";
import { resourceToLabel, writeContract } from "@latticexyz/common";
import { CommonDeployOptions, System, worldAbi } from "./common";
import { debug } from "./debug";
import { getResourceAccess } from "./getResourceAccess";
import pRetry from "p-retry";
import { LibraryMap } from "./getLibraryMap";
import { ensureContractsDeployed } from "@latticexyz/common/internal";
import {
  accessManagementSystemId,
  getSystemStates,
  nativeRegistrationSystemAbi,
  registrationSystemId,
  type DirectSystemCall,
} from "./ensureFunctionMigrations";
import worldConfig from "@latticexyz/world/mud.config";
import { getRecord } from "./getRecord";
import type { SystemState } from "./functionMigrationPlan";
import { hasSystemNamespaceGrant, type SystemAccess } from "./systemAccess";

// TODO: move each system registration+access to batch call to be atomic

function normalizeHex(value: Hex): string {
  return value.toLowerCase();
}

export function encodeSystemRegistrationCallData({
  systemId,
  expectedSystem,
  expectedPublicAccess,
  system,
  publicAccess,
}: {
  readonly systemId: Hex;
  readonly expectedSystem: Address;
  readonly expectedPublicAccess: boolean;
  readonly system: Address;
  readonly publicAccess: boolean;
}): Hex {
  return encodeFunctionData({
    abi: nativeRegistrationSystemAbi,
    functionName: "replaceSystem",
    args: [systemId, expectedSystem, expectedPublicAccess, system, publicAccess],
  });
}

export const accessManagementSystemAbi = [
  {
    type: "function",
    name: "grantAccess",
    inputs: [
      { name: "resourceId", type: "bytes32" },
      { name: "grantee", type: "address" },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "revokeAccess",
    inputs: [
      { name: "resourceId", type: "bytes32" },
      { name: "grantee", type: "address" },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
] as const;

export function encodeAccessManagementCall({
  functionName,
  resourceId,
  grantee,
}: {
  readonly functionName: "grantAccess" | "revokeAccess";
  readonly resourceId: Hex;
  readonly grantee: Address;
}): DirectSystemCall {
  return {
    systemId: accessManagementSystemId,
    callData: encodeFunctionData({
      abi: accessManagementSystemAbi,
      functionName,
      args: [resourceId, grantee],
    }),
  };
}

export function getSystemAccessDiff({
  currentAccess,
  desiredAccess,
}: {
  readonly currentAccess: readonly SystemAccess[];
  readonly desiredAccess: readonly SystemAccess[];
}): { readonly accessToAdd: readonly SystemAccess[]; readonly accessToRemove: readonly SystemAccess[] } {
  const key = (access: SystemAccess): string => `${normalizeHex(access.resourceId)}/${normalizeHex(access.address)}`;
  const currentByKey = new Map(currentAccess.map((access) => [key(access), access]));
  const desiredByKey = new Map(desiredAccess.map((access) => [key(access), access]));
  return {
    accessToAdd: [...desiredByKey].filter(([accessKey]) => !currentByKey.has(accessKey)).map(([, access]) => access),
    accessToRemove: [...currentByKey].filter(([accessKey]) => !desiredByKey.has(accessKey)).map(([, access]) => access),
  };
}

export function resolveAllowedSystemAddress({
  granteeSystemId,
  allowedSystemId,
  worldSystemAddress,
  desiredSystemAddress,
}: {
  readonly granteeSystemId: Hex;
  readonly allowedSystemId: Hex;
  readonly worldSystemAddress: Address | undefined;
  readonly desiredSystemAddress: Address | undefined;
}): Address {
  if (worldSystemAddress != null && getAddress(worldSystemAddress) === zeroAddress) {
    throw new Error(
      `Cannot grant ${granteeSystemId} access to inactive/tombstoned System ${allowedSystemId} (address(0)).`,
    );
  }
  const address = desiredSystemAddress ?? worldSystemAddress;
  if (address == null || getAddress(address) === zeroAddress) {
    throw new Error(`Cannot grant ${granteeSystemId} access to inactive or unregistered System ${allowedSystemId}.`);
  }
  return address;
}

export function getDesiredSystemAccess({
  systems,
  systemStates,
  desiredSystemAddresses,
}: {
  readonly systems: readonly Pick<System, "systemId" | "allowedAddresses" | "allowedSystemIds">[];
  readonly systemStates: readonly SystemState[];
  readonly desiredSystemAddresses: ReadonlyMap<string, Address>;
}): readonly SystemAccess[] {
  const statesById = new Map(systemStates.map((state) => [normalizeHex(state.systemId), state]));
  return [
    ...systems.flatMap((system) =>
      system.allowedAddresses.map((address) => ({ resourceId: system.systemId, address })),
    ),
    ...systems.flatMap((system) =>
      system.allowedSystemIds.map((allowedSystemId) => {
        const key = normalizeHex(allowedSystemId);
        const state = statesById.get(key);
        return {
          resourceId: system.systemId,
          address: resolveAllowedSystemAddress({
            granteeSystemId: system.systemId,
            allowedSystemId,
            worldSystemAddress: state?.exists === true ? state.address : undefined,
            desiredSystemAddress: desiredSystemAddresses.get(key),
          }),
        };
      }),
    ),
  ];
}

export function assertNativeSystemReplacementAvailable({
  pendingSystems,
  useNativeSystemReplacement,
}: {
  readonly pendingSystems: number;
  readonly useNativeSystemReplacement: boolean;
}): void {
  if (pendingSystems > 0 && !useNativeSystemReplacement) {
    throw new Error(
      [
        "Configured System state changed after legacy bootstrap preflight.",
        "Native replaceSystem is not available, so the deployer will not overwrite the late state with registerSystem.",
        "Re-run deployment against the latest World state and explicitly approve registrationSystemMigration if prompted.",
      ].join("\n"),
    );
  }
}

export function assertPostLifecycleSystemStates({
  systemIds,
  originalStates,
  currentStates,
  lifecycleTargets,
}: {
  readonly systemIds: readonly Hex[];
  readonly originalStates: readonly SystemState[];
  readonly currentStates: readonly SystemState[];
  readonly lifecycleTargets: readonly {
    readonly systemId: Hex;
    readonly address: Address;
    readonly publicAccess: boolean;
  }[];
}): void {
  const originalsById = new Map(originalStates.map((state) => [normalizeHex(state.systemId), state]));
  const currentById = new Map(currentStates.map((state) => [normalizeHex(state.systemId), state]));
  const lifecycleTargetsById = new Map(lifecycleTargets.map((target) => [normalizeHex(target.systemId), target]));

  for (const systemId of systemIds) {
    const key = normalizeHex(systemId);
    const original = originalsById.get(key);
    const current = currentById.get(key);
    const lifecycleTarget = lifecycleTargetsById.get(key);
    if (original == null || current == null) {
      throw new Error(`Missing direct System state while checking post-lifecycle drift for ${systemId}.`);
    }

    const expectedExists = lifecycleTarget == null ? original.exists : true;
    const expectedAddress = lifecycleTarget?.address ?? original.address;
    const expectedPublicAccess = lifecycleTarget?.publicAccess ?? original.publicAccess;
    if (
      current.exists !== expectedExists ||
      getAddress(current.address) !== getAddress(expectedAddress) ||
      current.publicAccess !== expectedPublicAccess
    ) {
      throw new Error(
        [
          `System ${systemId} changed unexpectedly after deployment preflight.`,
          `Expected: exists=${String(expectedExists)}, address=${expectedAddress}, publicAccess=${String(expectedPublicAccess)}`,
          `Current: exists=${String(current.exists)}, address=${current.address}, publicAccess=${String(current.publicAccess)}`,
          "Refusing to authorize the late state as a new compare-and-swap expectation; re-run deployment.",
        ].join("\n"),
      );
    }
  }
}

export async function ensureSystems({
  client,
  deployerAddress,
  libraryMap,
  worldDeploy,
  systems,
  useNativeSystemReplacement,
  systemStates,
  accessSystemStates,
}: CommonDeployOptions & {
  readonly deployerAddress: Hex;
  readonly libraryMap: LibraryMap;
  readonly systems: readonly System[];
  readonly useNativeSystemReplacement: boolean;
  readonly systemStates: readonly SystemState[];
  readonly accessSystemStates: readonly SystemState[];
}): Promise<readonly Hex[]> {
  // Access reconciliation is destructive: an incomplete indexer snapshot could
  // preserve a stale grant. Inventory authoritative RPC logs at the pinned block.
  const worldAccess = await getResourceAccess({ client, worldDeploy });

  // Register or replace systems

  const systemStatesById = new Map(systemStates.map((state) => [normalizeHex(state.systemId), state]));
  const desiredSystemAddresses = new Map(
    systems.map((system) => [normalizeHex(system.systemId), system.prepareDeploy(deployerAddress, libraryMap).address]),
  );
  const existingSystems = systems.filter((system) => {
    const state = systemStatesById.get(normalizeHex(system.systemId));
    return (
      state?.exists === true &&
      getAddress(state.address) === getAddress(desiredSystemAddresses.get(normalizeHex(system.systemId))!) &&
      state.publicAccess === system.allowAll &&
      hasSystemNamespaceGrant({
        systemId: system.systemId,
        systemAddress: desiredSystemAddresses.get(normalizeHex(system.systemId))!,
        worldAccess,
      })
    );
  });
  if (existingSystems.length) {
    debug("existing systems:", existingSystems.map(resourceToLabel).join(", "));
  }
  const existingSystemIds = new Set(existingSystems.map((system) => normalizeHex(system.systemId)));

  const missingSystems = systems.filter((system) => !existingSystemIds.has(normalizeHex(system.systemId)));

  const systemsToUpgrade = missingSystems.filter(
    (system) => systemStatesById.get(normalizeHex(system.systemId))?.exists === true,
  );
  if (systemsToUpgrade.length) {
    debug("upgrading systems:", systemsToUpgrade.map(resourceToLabel).join(", "));
  }

  const systemsToAdd = missingSystems.filter(
    (system) => systemStatesById.get(normalizeHex(system.systemId))?.exists !== true,
  );
  if (systemsToAdd.length) {
    debug("registering new systems:", systemsToAdd.map(resourceToLabel).join(", "));
  }
  assertNativeSystemReplacementAvailable({
    pendingSystems: missingSystems.length,
    useNativeSystemReplacement,
  });

  // Resolve access targets before any deployment writes. A historical System resource
  // with address(0) is a permanent tombstone and must never become an access grant.
  const systemIds = systems.map((system) => system.systemId);
  const currentAccess = worldAccess.filter(({ resourceId }) =>
    systemIds.some((systemId) => normalizeHex(systemId) === normalizeHex(resourceId)),
  );
  const desiredAccess = getDesiredSystemAccess({
    systems,
    systemStates: accessSystemStates,
    desiredSystemAddresses,
  });

  if (missingSystems.length > 0) {
    await ensureContractsDeployed({
      client,
      deployerAddress,
      contracts: missingSystems.map((system) => ({
        bytecode: system.prepareDeploy(deployerAddress, libraryMap).bytecode,
        deployedBytecodeSize: system.deployedBytecodeSize,
        debugLabel: `${resourceToLabel(system)} system`,
      })),
    });
  }

  const registerTxs = await Promise.all(
    missingSystems.map((system) =>
      pRetry(
        () => {
          const desiredAddress = desiredSystemAddresses.get(normalizeHex(system.systemId))!;
          const currentState = systemStatesById.get(normalizeHex(system.systemId));
          const callData = encodeSystemRegistrationCallData({
            systemId: system.systemId,
            expectedSystem: currentState?.address ?? zeroAddress,
            expectedPublicAccess: currentState?.publicAccess ?? false,
            system: desiredAddress,
            publicAccess: system.allowAll,
          });
          return writeContract(client, {
            chain: client.chain ?? null,
            address: worldDeploy.address,
            abi: worldAbi,
            // Invoke the core implementation through the immutable kernel path;
            // never depend on a mutable public RegistrationSystem alias.
            functionName: "call",
            args: [registrationSystemId, callData],
          });
        },
        {
          retries: 3,
          onFailedAttempt: () => debug(`failed to register system ${resourceToLabel(system)}, retrying...`),
        },
      ),
    ),
  );

  // Adjust system access

  const { accessToAdd, accessToRemove } = getSystemAccessDiff({ currentAccess, desiredAccess });

  if (accessToRemove.length) {
    debug("revoking", accessToRemove.length, "access grants");
  }
  if (accessToAdd.length) {
    debug("adding", accessToAdd.length, "access grants");
  }

  const accessTxs = await Promise.all([
    ...accessToRemove.map((access) =>
      pRetry(
        () => {
          const call = encodeAccessManagementCall({
            functionName: "revokeAccess",
            resourceId: access.resourceId,
            grantee: access.address,
          });
          return writeContract(client, {
            chain: client.chain ?? null,
            address: worldDeploy.address,
            abi: worldAbi,
            functionName: "call",
            args: [call.systemId, call.callData],
          });
        },
        {
          retries: 3,
          onFailedAttempt: () => debug("failed to revoke access, retrying..."),
        },
      ),
    ),
    ...accessToAdd.map((access) =>
      pRetry(
        () => {
          const call = encodeAccessManagementCall({
            functionName: "grantAccess",
            resourceId: access.resourceId,
            grantee: access.address,
          });
          return writeContract(client, {
            chain: client.chain ?? null,
            address: worldDeploy.address,
            abi: worldAbi,
            functionName: "call",
            args: [call.systemId, call.callData],
          });
        },
        {
          retries: 3,
          onFailedAttempt: () => debug("failed to grant access, retrying..."),
        },
      ),
    ),
  ]);

  return [...registerTxs, ...accessTxs];
}

/** Verify configured System address and public access directly at one authoritative block. */
export async function verifySystems({
  client,
  worldDeploy,
  deployerAddress,
  libraryMap,
  systems,
}: Pick<CommonDeployOptions, "client" | "worldDeploy"> & {
  readonly deployerAddress: Hex;
  readonly libraryMap: LibraryMap;
  readonly systems: readonly System[];
}): Promise<void> {
  const desiredSystemAddresses = new Map(
    systems.map((system) => [normalizeHex(system.systemId), system.prepareDeploy(deployerAddress, libraryMap).address]),
  );
  const [results, worldAccess, allowedSystemStates] = await Promise.all([
    Promise.all(
      systems.map(async (system) => {
        const actual = await getRecord({
          client,
          worldDeploy,
          table: worldConfig.namespaces.world.tables.Systems,
          key: { systemId: system.systemId },
        });
        const expectedAddress = desiredSystemAddresses.get(normalizeHex(system.systemId))!;
        return getAddress(actual.system) === getAddress(expectedAddress) && actual.publicAccess === system.allowAll
          ? undefined
          : { system, actual, expectedAddress };
      }),
    ),
    // Final verification must not trust an indexer that can omit stale grants.
    getResourceAccess({ client, worldDeploy }),
    getSystemStates({
      client,
      worldDeploy,
      systemIds: systems.flatMap((system) => system.allowedSystemIds),
    }),
  ]);
  const mismatches = results.flatMap((mismatch) => (mismatch == null ? [] : [mismatch]));
  const configuredSystemIds = new Set(systems.map((system) => normalizeHex(system.systemId)));
  const currentAccess = worldAccess.filter(({ resourceId }) => configuredSystemIds.has(normalizeHex(resourceId)));
  const desiredAccess = getDesiredSystemAccess({
    systems,
    systemStates: allowedSystemStates,
    desiredSystemAddresses,
  });
  const { accessToAdd, accessToRemove } = getSystemAccessDiff({ currentAccess, desiredAccess });
  const missingNamespaceGrants = systems.filter(
    (system) =>
      !hasSystemNamespaceGrant({
        systemId: system.systemId,
        systemAddress: desiredSystemAddresses.get(normalizeHex(system.systemId))!,
        worldAccess,
      }),
  );

  if (
    mismatches.length > 0 ||
    missingNamespaceGrants.length > 0 ||
    accessToAdd.length > 0 ||
    accessToRemove.length > 0
  ) {
    throw new Error(
      [
        "Configured System verification failed:",
        ...mismatches.map(
          ({ system, actual, expectedAddress }) =>
            `- ${system.systemId}: expected ${expectedAddress} (publicAccess=${String(system.allowAll)}), current ${actual.system} (publicAccess=${String(actual.publicAccess)})`,
        ),
        ...missingNamespaceGrants.map(
          (system) =>
            `- missing default namespace access for ${desiredSystemAddresses.get(normalizeHex(system.systemId))!} (${system.systemId})`,
        ),
        ...accessToAdd.map(
          ({ resourceId, address }) => `- missing access grant: resource ${resourceId}, grantee ${address}`,
        ),
        ...accessToRemove.map(
          ({ resourceId, address }) => `- unexpected access grant: resource ${resourceId}, grantee ${address}`,
        ),
      ].join("\n"),
    );
  }
}
