import { Address, Hex, stringToHex } from "viem";
import { deployWorld } from "./deployWorld";
import { ensureTables, getTablePlan } from "./ensureTables";
import {
  CommonDeployOptions,
  Library,
  Module,
  System,
  WorldDeploy,
  supportedStoreVersions,
  supportedWorldVersions,
} from "./common";
import { assertPostLifecycleSystemStates, ensureSystems, verifySystems } from "./ensureSystems";
import { getWorldDeploy } from "./getWorldDeploy";
import { ensureFunctions, verifyFunctions } from "./ensureFunctions";
import { ensureModules } from "./ensureModules";
import { ensureNamespaceOwner } from "./ensureNamespaceOwner";
import { debug } from "./debug";
import { resourceToHex, resourceToLabel } from "@latticexyz/common";
import { randomBytes } from "crypto";
import { Table } from "@latticexyz/config";
import { ensureResourceTags } from "./ensureResourceTags";
import { ContractArtifact } from "@latticexyz/world/node";
import { World } from "@latticexyz/world";
import { deployCustomWorld } from "./deployCustomWorld";
import { uniqueBy } from "@latticexyz/common/utils";
import { getLibraryMap } from "./getLibraryMap";
import { ensureContractsDeployed, ensureDeployer, waitForTransactions } from "@latticexyz/common/internal";
import { getBlockNumber } from "viem/actions";
import {
  assertFunctionMigrationOwnership,
  ensureFunctionMigrationContract,
  ensureFunctionMigrations,
  getFunctionMigrationSnapshot,
  getRegistrationBootstrapPlan,
  getSystemStates,
  getSystemMigrationPlan,
  hasExactNativeRegistrationFunction,
  replaceSystemFunctionSignature,
  validateFunctionMigrationConfig,
  verifyFunctionMigrations,
} from "./ensureFunctionMigrations";

type DeployOptions = {
  config: World;
  tables: readonly Table[];
  systems: readonly System[];
  libraries: readonly Library[];
  modules?: readonly Module[];
  artifacts: readonly ContractArtifact[];
  salt?: Hex;
  worldAddress?: Address;
  /**
   * Block number of an existing world deployment.
   * Only used if `worldAddress` is provided.
   */
  worldDeployBlock?: bigint;
  /**
   * Address of determinstic deployment proxy: https://github.com/Arachnid/deterministic-deployment-proxy
   * By default, we look for a deployment at 0x4e59b44847b379578588920ca78fbf26c0b4956c and, if not, deploy one.
   * If the target chain does not support legacy transactions, we deploy the proxy bytecode anyway, but it will
   * not have a deterministic address.
   */
  deployerAddress?: Hex;
  withWorldProxy?: boolean;
} & Omit<CommonDeployOptions, "worldDeploy">;

/**
 * Given a viem client and MUD config, we attempt to introspect the world
 * (or deploy a new one if no world address is provided) and do the minimal
 * amount of work to make the world match the config (e.g. deploy new tables,
 * replace systems, etc.)
 */
export async function deploy({
  config,
  client,
  tables,
  systems,
  libraries,
  modules = [],
  artifacts,
  salt,
  worldAddress: existingWorldAddress,
  worldDeployBlock,
  deployerAddress: initialDeployerAddress,
  indexerUrl,
  chainId,
}: DeployOptions): Promise<
  WorldDeploy & {
    /** Addresses of the deployed contracts */
    readonly contracts: readonly {
      readonly label: string;
      readonly address: Address;
    }[];
  }
> {
  // Reject malformed lifecycle declarations before deploying a new World or
  // performing any RPC-dependent deployment planning.
  validateFunctionMigrationConfig({ config, systems });

  let deployerAddress = initialDeployerAddress;
  let worldDeploy: WorldDeploy;
  if (existingWorldAddress) {
    worldDeploy = await getWorldDeploy(client, existingWorldAddress, worldDeployBlock);
  } else {
    const newWorldDeployerAddress = deployerAddress ?? (await ensureDeployer(client));
    deployerAddress = newWorldDeployerAddress;
    worldDeploy = config.deploy.customWorld
      ? await deployCustomWorld({
          client,
          deployerAddress: newWorldDeployerAddress,
          artifacts,
          customWorld: config.deploy.customWorld,
        })
      : await deployWorld(
          client,
          newWorldDeployerAddress,
          salt ?? `0x${randomBytes(32).toString("hex")}`,
          config.deploy.upgradeableWorldImplementation,
        );
  }

  const commonDeployOptions = {
    client,
    indexerUrl,
    chainId,
    worldDeploy,
  } satisfies CommonDeployOptions;

  if (!supportedStoreVersions.includes(worldDeploy.storeVersion)) {
    throw new Error(`Unsupported Store version: ${worldDeploy.storeVersion}`);
  }
  if (!supportedWorldVersions.includes(worldDeploy.worldVersion)) {
    throw new Error(`Unsupported World version: ${worldDeploy.worldVersion}`);
  }

  const functions = systems.flatMap((system) => system.worldFunctions);
  const migrationSnapshot = await getFunctionMigrationSnapshot({
    ...commonDeployOptions,
    config,
    functions,
    systems,
  });
  const tablePlan = await getTablePlan({ ...commonDeployOptions, tables });

  // For existing Worlds, do not deploy even the deterministic deployer until selector conflicts have failed closed.
  const resolvedDeployerAddress = deployerAddress ?? (await ensureDeployer(client));

  const libraryMap = getLibraryMap(libraries);
  const systemMigrationPlan = getSystemMigrationPlan(
    migrationSnapshot.plan,
    migrationSnapshot.systemStates,
    systems,
    resolvedDeployerAddress,
    libraryMap,
    migrationSnapshot.resourceAccess,
  );
  const bootstrapPlan = await getRegistrationBootstrapPlan({
    client,
    worldDeploy,
    deployerAddress: resolvedDeployerAddress,
    migrationPlan: migrationSnapshot.plan,
    requiresSystemReconciliation: systemMigrationPlan.requiresSystemReconciliation,
    routes: migrationSnapshot.routes,
    registrationSystemMigration: config.deploy.registrationSystemMigration,
  });
  await assertFunctionMigrationOwnership({
    client,
    worldDeploy,
    migrationPlan: migrationSnapshot.plan,
    bootstrapPlan,
    systemRenames: systemMigrationPlan.renames,
    targetRegistrations: systemMigrationPlan.targetRegistrations,
    reconciliationSystemIds: systemMigrationPlan.reconciliationSystemIds,
    configuredResourceIds: [...tables.map((table) => table.tableId), ...systems.map((system) => system.systemId)],
  });
  await ensureFunctionMigrationContract({
    client,
    deployerAddress: resolvedDeployerAddress,
    bootstrapPlan,
  });

  const deployedContracts = await ensureContractsDeployed({
    ...commonDeployOptions,
    deployerAddress: resolvedDeployerAddress,
    contracts: [
      ...libraries.map((library) => ({
        bytecode: library.prepareDeploy(resolvedDeployerAddress, libraryMap).bytecode,
        deployedBytecodeSize: library.deployedBytecodeSize,
        debugLabel: `${library.path}:${library.name} library`,
      })),
      ...systems.map((system) => ({
        bytecode: system.prepareDeploy(resolvedDeployerAddress, libraryMap).bytecode,
        deployedBytecodeSize: system.deployedBytecodeSize,
        debugLabel: `${resourceToLabel(system)} system`,
      })),
      ...modules.map((mod) => ({
        bytecode: mod.prepareDeploy(resolvedDeployerAddress, libraryMap).bytecode,
        deployedBytecodeSize: mod.deployedBytecodeSize,
        debugLabel: `${mod.name} module`,
      })),
    ],
  });

  const lifecycleTargetSystemIds = [
    ...systemMigrationPlan.renames.map((rename) => rename.targetSystemId),
    ...systemMigrationPlan.targetRegistrations.map((target) => target.systemId),
  ];
  const lifecycleNamespaceTxs = await ensureNamespaceOwner({
    ...commonDeployOptions,
    resourceIds: lifecycleTargetSystemIds,
  });
  await waitForTransactions({
    client,
    hashes: lifecycleNamespaceTxs,
    debugLabel: "selector migration namespace registrations",
  });

  // Apply lifecycle CAS operations before unrelated table/System writes. Missing or
  // upgraded selector targets are registered inside this same atomic World batch.
  const migrationTxs = await ensureFunctionMigrations({
    ...commonDeployOptions,
    migrationPlan: migrationSnapshot.plan,
    bootstrapPlan,
    systemRenames: systemMigrationPlan.renames,
    targetRegistrations: systemMigrationPlan.targetRegistrations,
  });
  await waitForTransactions({
    client,
    hashes: migrationTxs,
    debugLabel: "selector and system migrations",
  });
  const postMigrationBlockNumber = await getBlockNumber(client);
  const postMigrationSystemStates = await getSystemStates({
    client,
    worldDeploy: { ...worldDeploy, stateBlock: postMigrationBlockNumber },
    systemIds: [...systems.map((system) => system.systemId), ...systems.flatMap((system) => system.allowedSystemIds)],
  });
  assertPostLifecycleSystemStates({
    systemIds: [...systems.map((system) => system.systemId), ...systems.flatMap((system) => system.allowedSystemIds)],
    originalStates: migrationSnapshot.systemStates,
    currentStates: postMigrationSystemStates,
    lifecycleTargets: [
      ...systemMigrationPlan.targetRegistrations.map((target) => ({
        systemId: target.systemId,
        address: target.system,
        publicAccess: target.publicAccess,
      })),
      ...systemMigrationPlan.renames.map((rename) => ({
        systemId: rename.targetSystemId,
        address: rename.targetSystem,
        publicAccess: rename.targetPublicAccess,
      })),
    ],
  });

  const namespaceTxs = await ensureNamespaceOwner({
    ...commonDeployOptions,
    worldDeploy: { ...worldDeploy, stateBlock: postMigrationBlockNumber },
    indexerUrl: lifecycleNamespaceTxs.length > 0 || migrationTxs.length > 0 ? undefined : indexerUrl,
    chainId: lifecycleNamespaceTxs.length > 0 || migrationTxs.length > 0 ? undefined : chainId,
    resourceIds: [...tables.map(({ tableId }) => tableId), ...systems.map(({ systemId }) => systemId)],
  });
  // Wait for namespaces to be available, otherwise referencing them below may fail.
  // This is only here because OPStack chains don't let us estimate gas with pending block tag.
  await waitForTransactions({ client, hashes: namespaceTxs, debugLabel: "namespace registrations" });

  const tableTxs = await ensureTables({
    client,
    worldDeploy,
    plan: tablePlan,
  });
  const systemTxs = await ensureSystems({
    ...commonDeployOptions,
    worldDeploy: { ...worldDeploy, stateBlock: postMigrationBlockNumber },
    // A just-mined lifecycle batch may not be reflected by the indexer yet.
    // Read the authoritative post-migration System state from RPC instead.
    indexerUrl: migrationTxs.length > 0 ? undefined : indexerUrl,
    chainId: migrationTxs.length > 0 ? undefined : chainId,
    deployerAddress: resolvedDeployerAddress,
    libraryMap,
    systems,
    systemStates: migrationSnapshot.systemStates,
    accessSystemStates: postMigrationSystemStates,
    useNativeSystemReplacement:
      bootstrapPlan != null ||
      hasExactNativeRegistrationFunction(migrationSnapshot.routes, replaceSystemFunctionSignature),
  });
  // Wait for tables and systems to be available, otherwise referencing their resource IDs below may fail.
  // This is only here because OPStack chains don't let us estimate gas with pending block tag.
  await waitForTransactions({
    client,
    hashes: [...tableTxs, ...systemTxs],
    debugLabel: "table and system registrations",
  });

  const functionTxs = await ensureFunctions({
    ...commonDeployOptions,
    plan: migrationSnapshot.plan.functionPlan,
  });
  const moduleTxs = await ensureModules({
    ...commonDeployOptions,
    deployerAddress: resolvedDeployerAddress,
    libraryMap,
    modules,
  });

  const namespaceTags = uniqueBy(
    [...tables, ...systems]
      // only register labels if they differ from the resource ID
      .filter(({ namespace, namespaceLabel }) => namespaceLabel !== namespace)
      .map(({ namespace, namespaceLabel }) => ({
        resourceId: resourceToHex({ type: "namespace", namespace, name: "" }),
        tag: "label",
        value: namespaceLabel,
      })),
    (tag) => tag.resourceId,
  );

  const tableTags = tables
    // only register labels if they differ from the resource ID
    .filter((table) => table.label !== table.name)
    .map(({ tableId: resourceId, label }) => ({ resourceId, tag: "label", value: label }));

  const systemTags = systems.flatMap(({ name, systemId: resourceId, label, metadata }) => [
    // only register labels if they differ from the resource ID
    ...(label !== name ? [{ resourceId, tag: "label", value: label }] : []),
    { resourceId, tag: "abi", value: metadata.abi.join("\n") },
    { resourceId, tag: "worldAbi", value: metadata.worldAbi.join("\n") },
  ]);

  const tagTxs = await ensureResourceTags({
    ...commonDeployOptions,
    deployerAddress: resolvedDeployerAddress,
    libraryMap,
    tags: [...namespaceTags, ...tableTags, ...systemTags],
    valueToHex: stringToHex,
  });

  await waitForTransactions({
    client,
    hashes: [...functionTxs, ...moduleTxs, ...tagTxs],
    debugLabel: "remaining transactions",
  });

  const latestBlockNumber = await getBlockNumber(client);
  await verifySystems({
    client,
    worldDeploy: { ...worldDeploy, stateBlock: latestBlockNumber },
    deployerAddress: resolvedDeployerAddress,
    libraryMap,
    systems,
  });
  await verifyFunctions({
    client,
    worldDeploy: { ...worldDeploy, stateBlock: latestBlockNumber },
    functions,
  });
  await verifyFunctionMigrations({
    client,
    worldDeploy: { ...worldDeploy, stateBlock: latestBlockNumber },
    migrationPlan: migrationSnapshot.plan,
    systemRenames: systemMigrationPlan.renames,
    targetRegistrations: systemMigrationPlan.targetRegistrations,
    bootstrapPlan,
  });

  debug("deploy complete");
  return {
    ...worldDeploy,
    contracts: deployedContracts.map(({ contract, deployedAddress }) => ({
      label: contract.debugLabel ?? "unknown",
      address: deployedAddress,
    })),
  };
}
