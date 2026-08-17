import type { Address, Hex } from "viem";
import { encodeFunctionData, getAddress, toFunctionSelector, zeroAddress } from "viem";
import { getBlockNumber } from "viem/actions";
import { hexToResource, resourceToHex, writeContract } from "@latticexyz/common";
import { ensureContractsDeployed } from "@latticexyz/common/internal";
import storeConfig from "@latticexyz/store/mud.config";
import worldConfig, { systemsConfig as worldSystemsConfig } from "@latticexyz/world/mud.config";
import type { World } from "@latticexyz/world";
import type { CommonDeployOptions, System, WorldFunction } from "./common";
import { worldAbi } from "./common";
import { debug } from "./debug";
import {
  type DesiredSystem,
  type FunctionMigrationPlan,
  type PlannedSystemRename,
  planFunctionMigrations,
  planSystemRenames,
  type SystemState,
} from "./functionMigrationPlan";
import type { FunctionRoute } from "./functionPlan";
import { getAllFunctionRoutes, getFunctionRoutes } from "./getFunctionRoutes";
import { getResourceAccess } from "./getResourceAccess";
import { hasSystemNamespaceGrant, type SystemAccess } from "./systemAccess";
import { getRecord } from "./getRecord";
import { getWorldContracts } from "./getWorldContracts";
import type { LibraryMap } from "./getLibraryMap";

export const registrationSystemId = worldSystemsConfig.systems.RegistrationSystem.systemId;
export const batchCallSystemId = worldSystemsConfig.systems.BatchCallSystem.systemId;
export const accessManagementSystemId = worldSystemsConfig.systems.AccessManagementSystem.systemId;
export const balanceTransferSystemId = worldSystemsConfig.systems.BalanceTransferSystem.systemId;
export const protectedCoreSystemIds = [
  accessManagementSystemId,
  balanceTransferSystemId,
  batchCallSystemId,
  registrationSystemId,
] as const;

export const nativeRegistrationFunctionSignatures = [
  "replaceFunctionRoute(bytes4,bytes32,bytes4,bytes32,string)",
  "unregisterFunctionSelector(bytes4,bytes32,bytes4)",
  "retireSystem(bytes32,address,bool)",
  "replaceSystem(bytes32,address,bool,address,bool)",
] as const;

export const replaceSystemFunctionSignature = nativeRegistrationFunctionSignatures[3];

export function hasExactNativeRegistrationFunction(
  routes: readonly FunctionRoute[],
  signature: (typeof nativeRegistrationFunctionSignatures)[number],
): boolean {
  const selector = toFunctionSelector(signature);
  return routes.some(
    (route) =>
      sameHex(route.selector, selector) &&
      sameHex(route.systemId, registrationSystemId) &&
      sameHex(route.systemFunctionSelector, selector),
  );
}

export const nativeRegistrationSystemAbi = [
  {
    type: "function",
    name: "registerNamespace",
    inputs: [{ name: "namespaceId", type: "bytes32" }],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "registerTable",
    inputs: [
      { name: "tableId", type: "bytes32" },
      { name: "fieldLayout", type: "bytes32" },
      { name: "keySchema", type: "bytes32" },
      { name: "valueSchema", type: "bytes32" },
      { name: "keyNames", type: "string[]" },
      { name: "fieldNames", type: "string[]" },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "registerSystem",
    inputs: [
      { name: "systemId", type: "bytes32" },
      { name: "system", type: "address" },
      { name: "publicAccess", type: "bool" },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "replaceSystem",
    inputs: [
      { name: "systemId", type: "bytes32" },
      { name: "expectedSystem", type: "address" },
      { name: "expectedPublicAccess", type: "bool" },
      { name: "system", type: "address" },
      { name: "publicAccess", type: "bool" },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "registerFunctionSelector",
    inputs: [
      { name: "systemId", type: "bytes32" },
      { name: "systemFunctionSignature", type: "string" },
    ],
    outputs: [{ name: "worldFunctionSelector", type: "bytes4" }],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "registerRootFunctionSelector",
    inputs: [
      { name: "systemId", type: "bytes32" },
      { name: "worldFunctionSignature", type: "string" },
      { name: "systemFunctionSignature", type: "string" },
    ],
    outputs: [{ name: "worldFunctionSelector", type: "bytes4" }],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "replaceFunctionRoute",
    inputs: [
      { name: "worldFunctionSelector", type: "bytes4" },
      { name: "expectedFromSystemId", type: "bytes32" },
      { name: "expectedSystemFunctionSelector", type: "bytes4" },
      { name: "newSystemId", type: "bytes32" },
      { name: "newSystemFunctionSignature", type: "string" },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "unregisterFunctionSelector",
    inputs: [
      { name: "worldFunctionSelector", type: "bytes4" },
      { name: "expectedSystemId", type: "bytes32" },
      { name: "expectedSystemFunctionSelector", type: "bytes4" },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "retireSystem",
    inputs: [
      { name: "systemId", type: "bytes32" },
      { name: "expectedSystem", type: "address" },
      { name: "expectedPublicAccess", type: "bool" },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
] as const;

export type FunctionMigrationSnapshot = {
  readonly routes: readonly FunctionRoute[];
  readonly systemStates: readonly SystemState[];
  readonly resourceAccess: readonly SystemAccess[];
  readonly plan: FunctionMigrationPlan;
};

export type RegistrationBootstrapPlan = {
  readonly desiredSystem: ReturnType<typeof getWorldContracts>["RegistrationSystem"];
  readonly expectedSystem: Address;
  readonly expectedPublicAccess: boolean;
  readonly upgrade?: {
    readonly currentSystem: Address;
    readonly publicAccess: boolean;
  };
  readonly selectorsToRegister: readonly (typeof nativeRegistrationFunctionSignatures)[number][];
  readonly selectorsToVerify: readonly (typeof nativeRegistrationFunctionSignatures)[number][];
};

export type DirectSystemCall = {
  readonly systemId: Hex;
  readonly callData: Hex;
};

export type PlannedMigrationTargetRegistration = {
  readonly systemId: Hex;
  readonly expectedSystem: Address;
  readonly expectedPublicAccess: boolean;
  readonly system: Address;
  readonly publicAccess: boolean;
};

export type SystemMigrationPlan = {
  readonly renames: readonly PlannedSystemRename[];
  readonly targetRegistrations: readonly PlannedMigrationTargetRegistration[];
  readonly requiresSystemReconciliation: boolean;
  readonly reconciliationSystemIds: readonly Hex[];
};

function normalizeHex(value: Hex): string {
  return value.toLowerCase();
}

function sameHex(a: Hex, b: Hex): boolean {
  return normalizeHex(a) === normalizeHex(b);
}

function configError(message: string): never {
  throw new Error(`Invalid selector lifecycle config: ${message}`);
}

function assertBytes(value: Hex, bytes: number, label: string): void {
  const pattern = new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`);
  if (!pattern.test(value)) configError(`${label} must be exactly ${bytes} bytes, received ${String(value)}.`);
}

function assertSystemId(value: Hex, label: string): void {
  assertBytes(value, 32, label);
  if (/^0x0{64}$/i.test(value)) configError(`${label} must be nonzero.`);
  let type: string;
  try {
    type = hexToResource(value).type;
  } catch {
    configError(`${label} is not a valid MUD resource ID.`);
  }
  if (type !== "system") configError(`${label} must be a System resource ID, received type ${type}.`);
}

function addUniqueConfigValue(values: Set<string>, value: Hex, label: string): void {
  const normalized = normalizeHex(value);
  if (values.has(normalized)) configError(`duplicate ${label} ${value}.`);
  values.add(normalized);
}

/** Validate lifecycle config shapes locally, before any RPC-dependent planning. */
export function validateFunctionMigrationConfig({
  config,
  systems,
}: {
  readonly config: World;
  readonly systems: readonly Pick<System, "systemId" | "allowedSystemIds">[];
}): void {
  const migrationSelectors = new Map<
    string,
    {
      readonly toSystemId: Hex;
      readonly toSystemFunctionSelector: Hex;
      readonly sourceTuples: Set<string>;
    }
  >();
  for (const [index, migration] of config.deploy.functionRouteMigrations.entries()) {
    const label = `functionRouteMigrations[${index}]`;
    assertBytes(migration.worldSelector, 4, `${label}.worldSelector`);
    assertBytes(migration.fromSystemFunctionSelector, 4, `${label}.fromSystemFunctionSelector`);
    assertBytes(migration.toSystemFunctionSelector, 4, `${label}.toSystemFunctionSelector`);
    assertSystemId(migration.fromSystemId, `${label}.fromSystemId`);
    assertSystemId(migration.toSystemId, `${label}.toSystemId`);
    if (
      sameHex(migration.fromSystemId, migration.toSystemId) &&
      sameHex(migration.fromSystemFunctionSelector, migration.toSystemFunctionSelector)
    ) {
      configError(`${label} must use different source and destination route tuples.`);
    }
    const selector = normalizeHex(migration.worldSelector);
    const group = migrationSelectors.get(selector);
    if (group == null) {
      migrationSelectors.set(selector, {
        toSystemId: migration.toSystemId,
        toSystemFunctionSelector: migration.toSystemFunctionSelector,
        sourceTuples: new Set([
          `${normalizeHex(migration.fromSystemId)}/${normalizeHex(migration.fromSystemFunctionSelector)}`,
        ]),
      });
    } else {
      if (
        !sameHex(group.toSystemId, migration.toSystemId) ||
        !sameHex(group.toSystemFunctionSelector, migration.toSystemFunctionSelector)
      ) {
        configError(`${label} must share the same final destination tuple as its selector alternatives.`);
      }
      const source = `${normalizeHex(migration.fromSystemId)}/${normalizeHex(migration.fromSystemFunctionSelector)}`;
      if (group.sourceTuples.has(source)) {
        configError(
          `duplicate migration source ${migration.fromSystemId}/${migration.fromSystemFunctionSelector} for selector ${migration.worldSelector}.`,
        );
      }
      group.sourceTuples.add(source);
    }
  }

  const removalSelectors = new Set<string>();
  for (const [index, removal] of config.deploy.functionSelectorRemovals.entries()) {
    const label = `functionSelectorRemovals[${index}]`;
    assertBytes(removal.worldSelector, 4, `${label}.worldSelector`);
    assertBytes(removal.expectedSystemFunctionSelector, 4, `${label}.expectedSystemFunctionSelector`);
    assertSystemId(removal.expectedSystemId, `${label}.expectedSystemId`);
    addUniqueConfigValue(removalSelectors, removal.worldSelector, "selector removal");
    if (migrationSelectors.has(normalizeHex(removal.worldSelector))) {
      configError(`selector ${removal.worldSelector} cannot be both migrated and removed.`);
    }
  }

  const retirementIds = new Set<string>();
  for (const [index, retirement] of config.deploy.systemRetirements.entries()) {
    const label = `systemRetirements[${index}].systemId`;
    assertSystemId(retirement.systemId, label);
    addUniqueConfigValue(retirementIds, retirement.systemId, "System retirement");
    if (protectedCoreSystemIds.some((systemId) => sameHex(retirement.systemId, systemId))) {
      configError(`core System ${retirement.systemId} cannot be retired.`);
    }
  }

  const desiredSystemIds = new Set<string>();
  for (const [index, system] of systems.entries()) {
    assertSystemId(system.systemId, `systems[${index}].systemId`);
    addUniqueConfigValue(desiredSystemIds, system.systemId, "configured System ID");
    for (const [allowedIndex, allowedSystemId] of system.allowedSystemIds.entries()) {
      const label = `systems[${index}].allowedSystemIds[${allowedIndex}]`;
      assertSystemId(allowedSystemId, label);
      if (retirementIds.has(normalizeHex(allowedSystemId))) {
        configError(
          `${label} references ${allowedSystemId}, which is also declared in systemRetirements. Point the access list at the distinct configured migration target ID instead.`,
        );
      }
    }
  }

  const registrationMigration = config.deploy.registrationSystemMigration;
  if (registrationMigration != null) {
    assertBytes(registrationMigration.expectedSystem, 20, "registrationSystemMigration.expectedSystem");
    if (sameHex(registrationMigration.expectedSystem, zeroAddress)) {
      configError("registrationSystemMigration.expectedSystem must be nonzero.");
    }
  }
}

function hasNativeWrites(plan: FunctionMigrationPlan): boolean {
  return plan.migrationsToApply.length > 0 || plan.removalsToApply.length > 0 || plan.retirementsToApply.length > 0;
}

export function requiresRegistrationBootstrap(
  migrationPlan: FunctionMigrationPlan,
  requiresSystemReconciliation: boolean,
): boolean {
  return hasNativeWrites(migrationPlan) || requiresSystemReconciliation;
}

export async function getSystemStates({
  client,
  worldDeploy,
  systemIds,
}: Pick<CommonDeployOptions, "client" | "worldDeploy"> & {
  readonly systemIds: readonly Hex[];
}): Promise<readonly SystemState[]> {
  const uniqueSystemIds = [...new Map(systemIds.map((systemId) => [normalizeHex(systemId), systemId])).values()];

  return Promise.all(
    uniqueSystemIds.map(async (systemId): Promise<SystemState> => {
      const [resource, system] = await Promise.all([
        getRecord({
          client,
          worldDeploy,
          table: storeConfig.namespaces.store.tables.ResourceIds,
          key: { resourceId: systemId },
        }),
        getRecord({
          client,
          worldDeploy,
          table: worldConfig.namespaces.world.tables.Systems,
          key: { systemId },
        }),
      ]);

      return {
        systemId,
        exists: resource.exists,
        address: system.system,
        publicAccess: system.publicAccess,
      };
    }),
  );
}

/** Read and classify all configured selector lifecycle changes without writing. */
export async function getFunctionMigrationSnapshot({
  config,
  functions,
  systems,
  ...options
}: CommonDeployOptions & {
  readonly config: World;
  readonly functions: readonly WorldFunction[];
  readonly systems: readonly System[];
}): Promise<FunctionMigrationSnapshot> {
  validateFunctionMigrationConfig({ config, systems });

  const explicitSelectors = [
    ...functions.map((func) => func.selector),
    ...config.deploy.functionRouteMigrations.map((migration) => migration.worldSelector),
    ...config.deploy.functionSelectorRemovals.map((removal) => removal.worldSelector),
    ...nativeRegistrationFunctionSignatures.map((signature) => toFunctionSelector(signature)),
  ];

  const [systemStates, resourceAccess] = await Promise.all([
    getSystemStates({
      client: options.client,
      worldDeploy: options.worldDeploy,
      systemIds: [
        ...config.deploy.systemRetirements.map((retirement) => retirement.systemId),
        ...config.deploy.functionRouteMigrations.map((migration) => migration.fromSystemId),
        ...systems.map((system) => system.systemId),
        ...systems.flatMap((system) => system.allowedSystemIds),
      ],
    }),
    // Default System namespace grants affect whether an exact registration is usable.
    // Read them authoritatively because this snapshot gates the core bootstrap plan.
    getResourceAccess({ client: options.client, worldDeploy: options.worldDeploy }),
  ]);
  const statesById = new Map(systemStates.map((state) => [normalizeHex(state.systemId), state]));
  const hasActiveRetirement = config.deploy.systemRetirements.some(({ systemId }) => {
    const state = statesById.get(normalizeHex(systemId));
    return state?.exists === true && !sameHex(state.address, zeroAddress);
  });
  const routes = await getAllFunctionRoutes({
    ...options,
    additionalSelectors: explicitSelectors,
    // A lagging indexer can omit an otherwise-unplanned route and make a destructive
    // retirement look safe. Active retirements therefore inventory RPC logs directly.
    authoritative: hasActiveRetirement,
  });

  for (const state of systemStates) {
    if (!state.exists && (!sameHex(state.address, zeroAddress) || state.publicAccess)) {
      throw new Error(
        `World System tables are inconsistent for ${state.systemId}: a nonzero System tuple exists without a ResourceId.`,
      );
    }
  }
  for (const system of systems) {
    const state = statesById.get(normalizeHex(system.systemId));
    if (state?.exists && sameHex(state.address, zeroAddress)) {
      throw new Error(
        [
          `Configured System ${system.systemId} is permanently retired on this World.`,
          "Its ResourceId is a tombstone and registerSystem cannot resurrect it.",
          "Choose a new System resource ID and declare explicit selector migrations from the retired ID.",
        ].join("\n"),
      );
    }
  }

  const plan = planFunctionMigrations({
    functions,
    routes,
    migrations: config.deploy.functionRouteMigrations,
    removals: config.deploy.functionSelectorRemovals,
    retirements: config.deploy.systemRetirements,
    systemStates,
    desiredSystems: systems,
  });

  return { routes, systemStates, resourceAccess, plan };
}

/** Classify the live core without RPC so replacement consent can be unit tested. */
export function planRegistrationSystemBootstrap({
  worldAddress,
  desiredSystem,
  registration,
  routes,
  registrationSystemMigration,
}: {
  readonly worldAddress: Address;
  readonly desiredSystem: ReturnType<typeof getWorldContracts>["RegistrationSystem"];
  readonly registration: { readonly system: Address; readonly publicAccess: boolean };
  readonly routes: readonly FunctionRoute[];
  readonly registrationSystemMigration: World["deploy"]["registrationSystemMigration"];
}): RegistrationBootstrapPlan {
  if (sameHex(registration.system, zeroAddress)) {
    throw new Error("The World has no active core RegistrationSystem, so selector migrations cannot be bootstrapped.");
  }

  const routeBySelector = new Map(routes.map((route) => [normalizeHex(route.selector), route]));
  const exactNativeSelectors = new Set<string>();
  const missingNativeSelectors: (typeof nativeRegistrationFunctionSignatures)[number][] = [];
  for (const signature of nativeRegistrationFunctionSignatures) {
    const selector = toFunctionSelector(signature);
    const route = routeBySelector.get(normalizeHex(selector));
    if (route == null) {
      missingNativeSelectors.push(signature);
      continue;
    }
    if (sameHex(route.systemId, registrationSystemId) && sameHex(route.systemFunctionSelector, selector)) {
      exactNativeSelectors.add(signature);
      continue;
    }

    // TODO: Replace this manual-recovery boundary with a selector-independent,
    // one-shot bootstrap module that can install the native lifecycle API.
    throw new Error(
      [
        `Native registration selector ${signature} (${selector}) is already routed unexpectedly.`,
        `Expected: ${registrationSystemId}/${selector}`,
        `Current: ${route.systemId}/${route.systemFunctionSelector}`,
      ].join("\n"),
    );
  }

  const isForkRegistrationSystem = getAddress(registration.system) === getAddress(desiredSystem.address);
  const hasAnyNativeSelector = exactNativeSelectors.size > 0;
  const hasCompleteNativeApi = exactNativeSelectors.size === nativeRegistrationFunctionSignatures.length;

  let upgrade: RegistrationBootstrapPlan["upgrade"];
  let selectorsToRegister: RegistrationBootstrapPlan["selectorsToRegister"];
  if (isForkRegistrationSystem) {
    selectorsToRegister = missingNativeSelectors;
  } else if (hasCompleteNativeApi) {
    // Respect a custom/already-native RegistrationSystem. Its exact public routes
    // are our capability marker; do not replace it merely due to address drift.
    selectorsToRegister = [];
  } else {
    if (registrationSystemMigration == null) {
      throw new Error(
        [
          `World ${worldAddress} requires a legacy RegistrationSystem bootstrap, but replacing core Systems is opt-in.`,
          `Live RegistrationSystem: ${registration.system}`,
          ...(hasAnyNativeSelector
            ? [
                "The live implementation exposes only part of the native lifecycle API:",
                ...missingNativeSelectors.map((signature) => `- missing ${signature}`),
              ]
            : []),
          "Set deploy.registrationSystemMigration.expectedSystem to this exact address after reviewing the core replacement.",
        ].join("\n"),
      );
    }
    if (getAddress(registration.system) !== getAddress(registrationSystemMigration.expectedSystem)) {
      throw new Error(
        [
          "RegistrationSystem migration guard mismatch.",
          `Configured expectedSystem: ${registrationSystemMigration.expectedSystem}`,
          `Live RegistrationSystem: ${registration.system}`,
          "Refusing to replace an unexpected core System.",
        ].join("\n"),
      );
    }
    upgrade = { currentSystem: registration.system, publicAccess: registration.publicAccess };
    selectorsToRegister = missingNativeSelectors;
  }

  return {
    desiredSystem,
    expectedSystem: upgrade == null ? registration.system : desiredSystem.address,
    expectedPublicAccess: registration.publicAccess,
    upgrade,
    selectorsToRegister,
    selectorsToVerify: nativeRegistrationFunctionSignatures,
  };
}

/**
 * Plan the legacy RegistrationSystem bootstrap after the deterministic deployer is known.
 * Native methods are invoked through World.call, while their public World selectors are
 * registered for future operators as part of the same atomic batch.
 */
export async function getRegistrationBootstrapPlan({
  client,
  worldDeploy,
  deployerAddress,
  migrationPlan,
  requiresSystemReconciliation,
  routes,
  registrationSystemMigration,
}: Pick<CommonDeployOptions, "client" | "worldDeploy"> & {
  readonly deployerAddress: Hex;
  readonly migrationPlan: FunctionMigrationPlan;
  readonly requiresSystemReconciliation: boolean;
  readonly routes: readonly FunctionRoute[];
  readonly registrationSystemMigration: World["deploy"]["registrationSystemMigration"];
}): Promise<RegistrationBootstrapPlan | undefined> {
  if (!requiresRegistrationBootstrap(migrationPlan, requiresSystemReconciliation)) return undefined;

  const desiredSystem = getWorldContracts(deployerAddress).RegistrationSystem;
  const [registration, batchCallSystem] = await Promise.all([
    getRecord({
      client,
      worldDeploy,
      table: worldConfig.namespaces.world.tables.Systems,
      key: { systemId: registrationSystemId },
    }),
    getRecord({
      client,
      worldDeploy,
      table: worldConfig.namespaces.world.tables.Systems,
      key: { systemId: batchCallSystemId },
    }),
  ]);
  const bootstrapPlan = planRegistrationSystemBootstrap({
    worldAddress: worldDeploy.address,
    desiredSystem,
    registration,
    routes,
    registrationSystemMigration,
  });
  const requiresBatchCall =
    hasNativeWrites(migrationPlan) || bootstrapPlan.upgrade != null || bootstrapPlan.selectorsToRegister.length > 0;
  if (requiresBatchCall && sameHex(batchCallSystem.system, zeroAddress)) {
    throw new Error(
      `The core BatchCallSystem ${batchCallSystemId} is inactive, so the selector lifecycle transaction cannot be submitted safely.`,
    );
  }
  return bootstrapPlan;
}

/** Assert every authority needed by the planned atomic transaction before contract deployment. */
export async function assertFunctionMigrationOwnership({
  client,
  worldDeploy,
  migrationPlan,
  bootstrapPlan,
  systemRenames,
  targetRegistrations,
  reconciliationSystemIds,
  configuredResourceIds,
}: Pick<CommonDeployOptions, "client" | "worldDeploy"> & {
  readonly migrationPlan: FunctionMigrationPlan;
  readonly bootstrapPlan: RegistrationBootstrapPlan | undefined;
  readonly systemRenames: readonly PlannedSystemRename[];
  readonly targetRegistrations: readonly PlannedMigrationTargetRegistration[];
  readonly reconciliationSystemIds: readonly Hex[];
  readonly configuredResourceIds: readonly Hex[];
}): Promise<void> {
  const namespaces = new Map<string, { readonly namespaceId: Hex; readonly allowMissing: boolean }>();
  const addNamespace = (namespaceId: Hex, allowMissing: boolean): void => {
    const key = normalizeHex(namespaceId);
    const existing = namespaces.get(key);
    namespaces.set(key, { namespaceId, allowMissing: (existing?.allowMissing ?? true) && allowMissing });
  };
  const needsRoot =
    migrationPlan.migrationsToApply.length > 0 ||
    migrationPlan.removalsToApply.length > 0 ||
    bootstrapPlan?.upgrade != null ||
    (bootstrapPlan?.selectorsToRegister.length ?? 0) > 0;

  if (needsRoot) {
    const rootNamespaceId = resourceToHex({ type: "namespace", namespace: "", name: "" });
    addNamespace(rootNamespaceId, false);
  }
  for (const retirement of migrationPlan.retirementsToApply) {
    const namespace = hexToResource(retirement.systemId).namespace;
    const namespaceId = resourceToHex({ type: "namespace", namespace, name: "" });
    addNamespace(namespaceId, false);
  }
  for (const rename of systemRenames) {
    const namespace = hexToResource(rename.targetSystemId).namespace;
    const namespaceId = resourceToHex({ type: "namespace", namespace, name: "" });
    addNamespace(namespaceId, true);
  }
  for (const target of targetRegistrations) {
    const namespace = hexToResource(target.systemId).namespace;
    const namespaceId = resourceToHex({ type: "namespace", namespace, name: "" });
    addNamespace(namespaceId, true);
  }
  for (const systemId of reconciliationSystemIds) {
    const namespace = hexToResource(systemId).namespace;
    const namespaceId = resourceToHex({ type: "namespace", namespace, name: "" });
    addNamespace(namespaceId, true);
  }
  for (const namespaceId of getConfiguredNamespaceIds(configuredResourceIds)) {
    addNamespace(namespaceId, true);
  }

  const unauthorized = (
    await Promise.all(
      [...namespaces.values()].map(async ({ namespaceId, allowMissing }) => {
        const [resource, namespace] = await Promise.all([
          getRecord({
            client,
            worldDeploy,
            table: storeConfig.namespaces.store.tables.ResourceIds,
            key: { resourceId: namespaceId },
          }),
          getRecord({
            client,
            worldDeploy,
            table: worldConfig.namespaces.world.tables.NamespaceOwner,
            key: { namespaceId },
          }),
        ]);
        if (!resource.exists && allowMissing) return undefined;
        if (!resource.exists) return { namespaceId, owner: namespace.owner, missing: true };
        return getAddress(namespace.owner) === getAddress(client.account.address)
          ? undefined
          : { namespaceId, owner: namespace.owner, missing: false };
      }),
    )
  ).filter((entry): entry is { namespaceId: Hex; owner: Address; missing: boolean } => entry != null);

  if (unauthorized.length > 0) {
    throw new Error(
      [
        "The deployment signer does not own every namespace required by the selector migration:",
        ...unauthorized.map(({ namespaceId, owner, missing }) =>
          missing ? `- ${namespaceId} does not exist` : `- ${namespaceId} is owned by ${owner}`,
        ),
      ].join("\n"),
    );
  }
}

/** Resolve every configured table/System resource to the namespace that must be owned before bootstrap writes. */
export function getConfiguredNamespaceIds(resourceIds: readonly Hex[]): readonly Hex[] {
  return [
    ...new Map(
      resourceIds.map((resourceId) => {
        const namespace = hexToResource(resourceId).namespace;
        const namespaceId = resourceToHex({ type: "namespace", namespace, name: "" });
        return [normalizeHex(namespaceId), namespaceId] as const;
      }),
    ).values(),
  ];
}

export async function ensureFunctionMigrationContract({
  client,
  deployerAddress,
  bootstrapPlan,
}: Pick<CommonDeployOptions, "client"> & {
  readonly deployerAddress: Hex;
  readonly bootstrapPlan: RegistrationBootstrapPlan | undefined;
}): Promise<void> {
  if (bootstrapPlan?.upgrade == null) return;
  await ensureContractsDeployed({
    client,
    deployerAddress,
    contracts: [bootstrapPlan.desiredSystem],
  });
}

/** Purely encode the ordered direct System calls executed inside World.batchCall. */
export function encodeFunctionMigrationCalls({
  migrationPlan,
  bootstrapPlan,
  systemRenames,
  targetRegistrations,
}: {
  readonly migrationPlan: FunctionMigrationPlan;
  readonly bootstrapPlan: RegistrationBootstrapPlan;
  readonly systemRenames: readonly PlannedSystemRename[];
  readonly targetRegistrations: readonly PlannedMigrationTargetRegistration[];
}): readonly DirectSystemCall[] {
  const calls: DirectSystemCall[] = [];

  if (bootstrapPlan.upgrade != null) {
    calls.push({
      systemId: registrationSystemId,
      callData: encodeFunctionData({
        abi: nativeRegistrationSystemAbi,
        functionName: "registerSystem",
        args: [registrationSystemId, bootstrapPlan.desiredSystem.address, bootstrapPlan.upgrade.publicAccess],
      }),
    });
  }

  for (const signature of bootstrapPlan.selectorsToRegister) {
    calls.push({
      systemId: registrationSystemId,
      callData: encodeFunctionData({
        abi: nativeRegistrationSystemAbi,
        functionName: "registerRootFunctionSelector",
        args: [registrationSystemId, signature, signature],
      }),
    });
  }

  // A same-implementation rename must release the SystemRegistry entry before
  // registering that address at the unused destination ID. Selector rows can
  // safely continue to reference the source tombstone until the later calls.
  for (const rename of systemRenames) {
    calls.push({
      systemId: registrationSystemId,
      callData: encodeFunctionData({
        abi: nativeRegistrationSystemAbi,
        functionName: "retireSystem",
        args: [rename.systemId, rename.expectedSystem, rename.expectedPublicAccess],
      }),
    });
  }
  for (const target of targetRegistrations) {
    calls.push({
      systemId: registrationSystemId,
      callData: encodeFunctionData({
        abi: nativeRegistrationSystemAbi,
        functionName: "replaceSystem",
        args: [target.systemId, target.expectedSystem, target.expectedPublicAccess, target.system, target.publicAccess],
      }),
    });
  }
  for (const rename of systemRenames) {
    calls.push({
      systemId: registrationSystemId,
      callData: encodeFunctionData({
        abi: nativeRegistrationSystemAbi,
        functionName: "replaceSystem",
        args: [rename.targetSystemId, zeroAddress, false, rename.targetSystem, rename.targetPublicAccess],
      }),
    });
  }

  for (const migration of migrationPlan.migrationsToApply) {
    calls.push({
      systemId: registrationSystemId,
      callData: encodeFunctionData({
        abi: nativeRegistrationSystemAbi,
        functionName: "replaceFunctionRoute",
        args: [
          migration.worldSelector,
          migration.fromSystemId,
          migration.fromSystemFunctionSelector,
          migration.toSystemId,
          migration.toSystemFunctionSignature,
        ],
      }),
    });
  }

  for (const removal of migrationPlan.removalsToApply) {
    calls.push({
      systemId: registrationSystemId,
      callData: encodeFunctionData({
        abi: nativeRegistrationSystemAbi,
        functionName: "unregisterFunctionSelector",
        args: [removal.worldSelector, removal.expectedSystemId, removal.expectedSystemFunctionSelector],
      }),
    });
  }

  const renamedSourceIds = new Set(systemRenames.map((rename) => normalizeHex(rename.systemId)));
  for (const retirement of migrationPlan.retirementsToApply) {
    if (renamedSourceIds.has(normalizeHex(retirement.systemId))) continue;
    calls.push({
      systemId: registrationSystemId,
      callData: encodeFunctionData({
        abi: nativeRegistrationSystemAbi,
        functionName: "retireSystem",
        args: [retirement.systemId, retirement.expectedSystem, retirement.expectedPublicAccess],
      }),
    });
  }

  return calls;
}

/** Bound the legacy registerSystem TOCTOU window immediately before submission. */
export function assertLegacyRegistrationBootstrapCurrent({
  bootstrapPlan,
  registration,
}: {
  readonly bootstrapPlan: RegistrationBootstrapPlan;
  readonly registration: { readonly system: Address; readonly publicAccess: boolean };
}): void {
  if (bootstrapPlan.upgrade == null) return;
  if (
    !sameHex(registration.system, bootstrapPlan.upgrade.currentSystem) ||
    registration.publicAccess !== bootstrapPlan.upgrade.publicAccess
  ) {
    throw new Error(
      [
        "RegistrationSystem changed after selector migration preflight.",
        `Expected: ${bootstrapPlan.upgrade.currentSystem} (publicAccess=${String(bootstrapPlan.upgrade.publicAccess)})`,
        `Current: ${registration.system} (publicAccess=${String(registration.publicAccess)})`,
        "Refusing to submit the legacy bootstrap batch; re-run deployment against the new state.",
      ].join("\n"),
    );
  }
}

/** Encode the kernel-directed batch call without relying on the mutable public alias. */
export function encodeLifecycleBatchSystemCall(calls: readonly DirectSystemCall[]): DirectSystemCall {
  return {
    systemId: batchCallSystemId,
    callData: encodeFunctionData({
      abi: worldAbi,
      functionName: "batchCall",
      args: [calls],
    }),
  };
}

export async function ensureFunctionMigrations({
  client,
  worldDeploy,
  migrationPlan,
  bootstrapPlan,
  systemRenames,
  targetRegistrations,
}: Pick<CommonDeployOptions, "client" | "worldDeploy"> & {
  readonly migrationPlan: FunctionMigrationPlan;
  readonly bootstrapPlan: RegistrationBootstrapPlan | undefined;
  readonly systemRenames: readonly PlannedSystemRename[];
  readonly targetRegistrations: readonly PlannedMigrationTargetRegistration[];
}): Promise<readonly Hex[]> {
  if (bootstrapPlan == null) return [];

  const calls = encodeFunctionMigrationCalls({
    migrationPlan,
    bootstrapPlan,
    systemRenames,
    targetRegistrations,
  });
  if (calls.length === 0) return [];

  debug(
    "applying selector lifecycle batch:",
    `${migrationPlan.migrationsToApply.length} route replacements,`,
    `${migrationPlan.removalsToApply.length} removals,`,
    `${migrationPlan.retirementsToApply.length} system retirements`,
  );

  if (bootstrapPlan.upgrade != null) {
    const latestBlockNumber = await getBlockNumber(client);
    const registration = await getRecord({
      client,
      worldDeploy: { ...worldDeploy, stateBlock: latestBlockNumber },
      table: worldConfig.namespaces.world.tables.Systems,
      key: { systemId: registrationSystemId },
    });
    assertLegacyRegistrationBootstrapCurrent({ bootstrapPlan, registration });
  }

  const batchCall = encodeLifecycleBatchSystemCall(calls);
  return [
    await writeContract(client, {
      chain: client.chain ?? null,
      address: worldDeploy.address,
      abi: worldAbi,
      functionName: "call",
      args: [batchCall.systemId, batchCall.callData],
    }),
  ];
}

export async function verifyFunctionMigrations({
  client,
  worldDeploy,
  migrationPlan,
  systemRenames,
  targetRegistrations,
  bootstrapPlan,
}: Pick<CommonDeployOptions, "client" | "worldDeploy"> & {
  readonly migrationPlan: FunctionMigrationPlan;
  readonly systemRenames: readonly PlannedSystemRename[];
  readonly targetRegistrations: readonly PlannedMigrationTargetRegistration[];
  readonly bootstrapPlan: RegistrationBootstrapPlan | undefined;
}): Promise<void> {
  const selectors = [
    ...migrationPlan.migrationsToApply.map((migration) => migration.worldSelector),
    ...migrationPlan.migrationsAlreadyApplied.map((migration) => migration.worldSelector),
    ...migrationPlan.removalsToApply.map((removal) => removal.worldSelector),
    ...migrationPlan.removalsAlreadyApplied.map((removal) => removal.worldSelector),
  ];
  const routes = await getFunctionRoutes({ client, worldDeploy, selectors });
  const routesBySelector = new Map(routes.map((route) => [normalizeHex(route.selector), route]));

  for (const migration of [...migrationPlan.migrationsToApply, ...migrationPlan.migrationsAlreadyApplied]) {
    const route = routesBySelector.get(normalizeHex(migration.worldSelector));
    if (
      route == null ||
      !sameHex(route.systemId, migration.toSystemId) ||
      !sameHex(route.systemFunctionSelector, migration.toSystemFunctionSelector)
    ) {
      throw new Error(`Selector migration verification failed for ${migration.worldSelector}.`);
    }
  }
  for (const removal of [...migrationPlan.removalsToApply, ...migrationPlan.removalsAlreadyApplied]) {
    if (routesBySelector.has(normalizeHex(removal.worldSelector))) {
      throw new Error(`Selector removal verification failed for ${removal.worldSelector}.`);
    }
  }

  const retired = await getSystemStates({
    client,
    worldDeploy,
    systemIds: [
      ...migrationPlan.retirementsToApply.map((retirement) => retirement.systemId),
      ...migrationPlan.retirementsAlreadyApplied.map((retirement) => retirement.systemId),
      ...migrationPlan.retirementsNotFound.map((retirement) => retirement.systemId),
    ],
  });
  for (const state of retired) {
    if (state.exists && !sameHex(state.address, zeroAddress)) {
      throw new Error(`System retirement verification failed for ${state.systemId}.`);
    }
  }

  const renameTargets = await getSystemStates({
    client,
    worldDeploy,
    systemIds: systemRenames.map((rename) => rename.targetSystemId),
  });
  for (const rename of systemRenames) {
    const target = renameTargets.find((state) => sameHex(state.systemId, rename.targetSystemId));
    if (
      target == null ||
      !target.exists ||
      !sameHex(target.address, rename.targetSystem) ||
      target.publicAccess !== rename.targetPublicAccess
    ) {
      throw new Error(`System rename verification failed for target ${rename.targetSystemId}.`);
    }
  }

  const registeredTargets = await getSystemStates({
    client,
    worldDeploy,
    systemIds: targetRegistrations.map((target) => target.systemId),
  });
  for (const expected of targetRegistrations) {
    const actual = registeredTargets.find((state) => sameHex(state.systemId, expected.systemId));
    if (
      actual == null ||
      !actual.exists ||
      !sameHex(actual.address, expected.system) ||
      actual.publicAccess !== expected.publicAccess
    ) {
      throw new Error(`Migration target System verification failed for ${expected.systemId}.`);
    }
  }

  if (bootstrapPlan != null) {
    const [registration] = await getSystemStates({
      client,
      worldDeploy,
      systemIds: [registrationSystemId],
    });
    if (
      registration == null ||
      !registration.exists ||
      !sameHex(registration.address, bootstrapPlan.expectedSystem) ||
      registration.publicAccess !== bootstrapPlan.expectedPublicAccess
    ) {
      throw new Error("RegistrationSystem bootstrap verification failed.");
    }

    const nativeRoutes = await getFunctionRoutes({
      client,
      worldDeploy,
      selectors: bootstrapPlan.selectorsToVerify.map((signature) => toFunctionSelector(signature)),
    });
    const nativeRoutesBySelector = new Map(nativeRoutes.map((route) => [normalizeHex(route.selector), route]));
    for (const signature of bootstrapPlan.selectorsToVerify) {
      const selector = toFunctionSelector(signature);
      const route = nativeRoutesBySelector.get(normalizeHex(selector));
      if (
        route == null ||
        !sameHex(route.systemId, registrationSystemId) ||
        !sameHex(route.systemFunctionSelector, selector)
      ) {
        throw new Error(`Native RegistrationSystem selector verification failed for ${signature}.`);
      }
    }
  }
}

export function getSystemMigrationPlan(
  migrationPlan: FunctionMigrationPlan,
  systemStates: readonly SystemState[],
  systems: readonly System[],
  deployerAddress: Hex,
  libraryMap: LibraryMap,
  resourceAccess: readonly SystemAccess[],
): SystemMigrationPlan {
  const desiredSystems: DesiredSystem[] = systems.map((system) => ({
    systemId: system.systemId,
    address: system.prepareDeploy(deployerAddress, libraryMap).address,
    publicAccess: system.allowAll,
  }));
  const renames = planSystemRenames(migrationPlan, desiredSystems, systemStates);
  const renameTargetIds = new Set(renames.map((rename) => normalizeHex(rename.targetSystemId)));
  const statesById = new Map(systemStates.map((state) => [normalizeHex(state.systemId), state]));
  const desiredById = new Map(desiredSystems.map((system) => [normalizeHex(system.systemId), system]));
  const targetRegistrations: PlannedMigrationTargetRegistration[] = [];
  const reconciliationSystemIds = desiredSystems.flatMap((desired) => {
    const state = statesById.get(normalizeHex(desired.systemId));
    const hasDefaultNamespaceAccess = hasSystemNamespaceGrant({
      systemId: desired.systemId,
      systemAddress: desired.address,
      worldAccess: resourceAccess,
    });
    const needsReconciliation =
      state == null ||
      !state.exists ||
      !sameHex(state.address, desired.address) ||
      state.publicAccess !== desired.publicAccess ||
      !hasDefaultNamespaceAccess;
    return needsReconciliation ? [desired.systemId] : [];
  });
  const requiresSystemReconciliation = reconciliationSystemIds.length > 0;

  const pendingTargetIds = new Map(
    migrationPlan.migrationsToApply.map((migration) => [normalizeHex(migration.toSystemId), migration.toSystemId]),
  );
  for (const targetSystemId of pendingTargetIds.values()) {
    if (renameTargetIds.has(normalizeHex(targetSystemId))) continue;
    const desired = desiredById.get(normalizeHex(targetSystemId));
    const state = statesById.get(normalizeHex(targetSystemId));
    if (desired == null || state == null) {
      throw new Error(`Missing configured deployment or preflight state for migration target ${targetSystemId}.`);
    }
    if (state.exists && sameHex(state.address, zeroAddress)) {
      throw new Error(`Migration target ${targetSystemId} is a permanent retirement tombstone.`);
    }
    const hasDefaultNamespaceAccess = hasSystemNamespaceGrant({
      systemId: targetSystemId,
      systemAddress: desired.address,
      worldAccess: resourceAccess,
    });
    if (
      !sameHex(state.address, desired.address) ||
      state.publicAccess !== desired.publicAccess ||
      !hasDefaultNamespaceAccess
    ) {
      const occupyingSource = systemStates.find(
        (candidate) =>
          candidate.exists &&
          !sameHex(candidate.systemId, targetSystemId) &&
          sameHex(candidate.address, desired.address),
      );
      if (occupyingSource != null) {
        throw new Error(
          [
            `Migration target implementation ${desired.address} is still registered at ${occupyingSource.systemId}.`,
            "Declare that source System in systemRetirements so it can be atomically renamed.",
          ].join("\n"),
        );
      }
      targetRegistrations.push({
        systemId: desired.systemId,
        expectedSystem: state.address,
        expectedPublicAccess: state.publicAccess,
        system: desired.address,
        publicAccess: desired.publicAccess,
      });
    }
  }

  return { renames, targetRegistrations, requiresSystemReconciliation, reconciliationSystemIds };
}
