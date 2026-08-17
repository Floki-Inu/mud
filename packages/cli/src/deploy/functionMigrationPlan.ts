import { toFunctionSelector, type Address, type Hex } from "viem";
import type { WorldFunction } from "./common";
import { type FunctionRegistrationPlan, type FunctionRoute, planFunctionRegistrations } from "./functionPlan";

export type FunctionRouteMigration = {
  readonly worldSelector: Hex;
  readonly fromSystemId: Hex;
  readonly fromSystemFunctionSelector: Hex;
  readonly toSystemId: Hex;
  readonly toSystemFunctionSelector: Hex;
};

export type PlannedFunctionRouteMigration = FunctionRouteMigration & {
  /** Canonical generated signature whose selector must equal toSystemFunctionSelector. */
  readonly toSystemFunctionSignature: string;
};

export type FunctionSelectorRemoval = {
  readonly worldSelector: Hex;
  readonly expectedSystemId: Hex;
  readonly expectedSystemFunctionSelector: Hex;
};

export type SystemRetirement = {
  readonly systemId: Hex;
};

export type SystemState = {
  readonly systemId: Hex;
  readonly exists: boolean;
  readonly address: Address;
  readonly publicAccess: boolean;
};

export type DesiredSystem = {
  readonly systemId: Hex;
  readonly address: Address;
  readonly publicAccess: boolean;
};

export type PlannedSystemRename = PlannedSystemRetirement & {
  readonly targetSystemId: Hex;
  readonly targetSystem: Address;
  readonly targetPublicAccess: boolean;
};

export type PlannedSystemRetirement = {
  readonly systemId: Hex;
  readonly expectedSystem: Address;
  readonly expectedPublicAccess: boolean;
};

export type FunctionMigrationPlan = {
  /** Function registrations to perform after applying the selector migrations. */
  readonly functionPlan: FunctionRegistrationPlan;
  readonly migrationsToApply: readonly PlannedFunctionRouteMigration[];
  readonly migrationsAlreadyApplied: readonly FunctionRouteMigration[];
  readonly migrationsNotApplicable: readonly FunctionRouteMigration[];
  readonly removalsToApply: readonly FunctionSelectorRemoval[];
  readonly removalsAlreadyApplied: readonly FunctionSelectorRemoval[];
  readonly retirementsToApply: readonly PlannedSystemRetirement[];
  readonly retirementsAlreadyApplied: readonly SystemRetirement[];
  readonly retirementsNotFound: readonly SystemRetirement[];
};

const zeroAddress = "0x0000000000000000000000000000000000000000";

function normalizeHex(value: Hex): string {
  return value.toLowerCase();
}

function sameHex(a: Hex, b: Hex): boolean {
  return normalizeHex(a) === normalizeHex(b);
}

function sameRoute(
  route: Pick<FunctionRoute, "systemId" | "systemFunctionSelector">,
  systemId: Hex,
  systemFunctionSelector: Hex,
): boolean {
  return sameHex(route.systemId, systemId) && sameHex(route.systemFunctionSelector, systemFunctionSelector);
}

function formatRoute(route: Pick<FunctionRoute, "systemId" | "systemFunctionSelector"> | undefined): string {
  return route == null
    ? "<unregistered>"
    : `systemId=${route.systemId}, systemFunctionSelector=${route.systemFunctionSelector}`;
}

function setUnique<T>(map: Map<string, T>, key: Hex, value: T, description: string): void {
  const normalizedKey = normalizeHex(key);
  if (map.has(normalizedKey)) {
    throw new Error(`Duplicate ${description} for ${key}.`);
  }
  map.set(normalizedKey, value);
}

/**
 * Build the complete selector lifecycle plan from an exact onchain snapshot.
 *
 * The configured source tuples are compare-and-swap guards. A migration or removal
 * may only be pending or already applied; every other state fails before deployment.
 */
export function planFunctionMigrations({
  functions,
  routes,
  migrations,
  removals,
  retirements,
  systemStates,
  desiredSystems,
}: {
  readonly functions: readonly WorldFunction[];
  readonly routes: readonly FunctionRoute[];
  readonly migrations: readonly FunctionRouteMigration[];
  readonly removals: readonly FunctionSelectorRemoval[];
  readonly retirements: readonly SystemRetirement[];
  readonly systemStates: readonly SystemState[];
  readonly desiredSystems: readonly Pick<DesiredSystem, "systemId">[];
}): FunctionMigrationPlan {
  const routesBySelector = new Map<string, FunctionRoute>();
  for (const route of routes) {
    setUnique(routesBySelector, route.selector, route, "live selector route");
  }

  const desiredFunctionsBySelector = new Map<string, WorldFunction>();
  for (const func of functions) {
    const key = normalizeHex(func.selector);
    const existing = desiredFunctionsBySelector.get(key);
    if (existing == null) {
      desiredFunctionsBySelector.set(key, func);
    } else if (
      existing.signature !== func.signature ||
      existing.systemFunctionSignature !== func.systemFunctionSignature ||
      !sameHex(existing.systemId, func.systemId) ||
      !sameHex(existing.systemFunctionSelector, func.systemFunctionSelector)
    ) {
      throw new Error(`Configured functions collide on world selector ${func.selector}.`);
    }
  }

  const desiredSystemsById = new Map<string, Pick<DesiredSystem, "systemId">>();
  for (const system of desiredSystems) {
    setUnique(desiredSystemsById, system.systemId, system, "configured system ID");
  }

  const systemStatesById = new Map(systemStates.map((state) => [normalizeHex(state.systemId), state]));
  const migrationsBySelector = new Map<string, FunctionRouteMigration[]>();
  for (const migration of migrations) {
    if (
      sameHex(migration.fromSystemId, migration.toSystemId) &&
      sameHex(migration.fromSystemFunctionSelector, migration.toSystemFunctionSelector)
    ) {
      throw new Error(`Selector migration ${migration.worldSelector} must replace the current route tuple.`);
    }

    const desired = desiredFunctionsBySelector.get(normalizeHex(migration.worldSelector));
    if (
      desired == null ||
      !sameHex(desired.systemId, migration.toSystemId) ||
      !sameHex(desired.systemFunctionSelector, migration.toSystemFunctionSelector) ||
      !sameHex(toFunctionSelector(desired.systemFunctionSignature), migration.toSystemFunctionSelector)
    ) {
      throw new Error(
        [
          `Selector migration ${migration.worldSelector} does not match an exact configured destination route.`,
          `Migration destination: systemId=${migration.toSystemId}, systemFunctionSelector=${migration.toSystemFunctionSelector}`,
          desired == null
            ? "Configured destination: <missing>"
            : `Configured destination: systemId=${desired.systemId}, systemFunctionSelector=${desired.systemFunctionSelector}`,
        ].join("\n"),
      );
    }

    if (!desiredSystemsById.has(normalizeHex(migration.toSystemId))) {
      throw new Error(
        `Selector migration ${migration.worldSelector} targets system ${migration.toSystemId}, which is not configured for deployment.`,
      );
    }

    const key = normalizeHex(migration.worldSelector);
    const alternatives = migrationsBySelector.get(key) ?? [];
    const first = alternatives[0];
    if (
      first != null &&
      (!sameHex(first.toSystemId, migration.toSystemId) ||
        !sameHex(first.toSystemFunctionSelector, migration.toSystemFunctionSelector))
    ) {
      throw new Error(
        `Alternative migrations for ${migration.worldSelector} must share the same final destination tuple.`,
      );
    }
    if (
      alternatives.some(
        (alternative) =>
          sameHex(alternative.fromSystemId, migration.fromSystemId) &&
          sameHex(alternative.fromSystemFunctionSelector, migration.fromSystemFunctionSelector),
      )
    ) {
      throw new Error(
        `Duplicate migration source ${migration.fromSystemId}/${migration.fromSystemFunctionSelector} for selector ${migration.worldSelector}.`,
      );
    }
    migrationsBySelector.set(key, [...alternatives, migration]);
  }

  const removalsBySelector = new Map<string, FunctionSelectorRemoval>();
  for (const removal of removals) {
    setUnique(removalsBySelector, removal.worldSelector, removal, "selector removal");
    if (migrationsBySelector.has(normalizeHex(removal.worldSelector))) {
      throw new Error(`Selector ${removal.worldSelector} cannot be both migrated and removed.`);
    }
    if (desiredFunctionsBySelector.has(normalizeHex(removal.worldSelector))) {
      throw new Error(`Selector removal ${removal.worldSelector} is still present in the configured World ABI.`);
    }
  }

  const migrationsToApply: PlannedFunctionRouteMigration[] = [];
  const migrationsAlreadyApplied: FunctionRouteMigration[] = [];
  const migrationsNotApplicable: FunctionRouteMigration[] = [];
  const effectiveRoutesBySelector = new Map(routesBySelector);

  for (const alternatives of migrationsBySelector.values()) {
    const migration = alternatives[0];
    const key = normalizeHex(migration.worldSelector);
    const current = routesBySelector.get(key);
    if (current != null && sameRoute(current, migration.toSystemId, migration.toSystemFunctionSelector)) {
      // TODO: An exact destination route does not currently audit the offchain FunctionSignatures table.
      // Future work can derive missing metadata from authoritative logs and schedule a one-shot repair
      // without requiring root authority on every idempotent deployment.
      migrationsAlreadyApplied.push(migration);
      continue;
    }
    const matchingSource = alternatives.find(
      (alternative) =>
        current != null && sameRoute(current, alternative.fromSystemId, alternative.fromSystemFunctionSelector),
    );
    if (matchingSource != null) {
      const desired = desiredFunctionsBySelector.get(key);
      if (desired == null) throw new Error(`Missing configured destination for ${matchingSource.worldSelector}.`);
      migrationsToApply.push({
        ...matchingSource,
        toSystemFunctionSignature: desired.systemFunctionSignature,
      });
      effectiveRoutesBySelector.set(key, {
        selector: migration.worldSelector,
        systemId: migration.toSystemId,
        systemFunctionSelector: migration.toSystemFunctionSelector,
      });
      continue;
    }

    if (current == null) {
      const existingSources = alternatives.filter((alternative) => {
        const state = systemStatesById.get(normalizeHex(alternative.fromSystemId));
        return state?.exists || (state != null && !sameHex(state.address, zeroAddress));
      });
      if (existingSources.length === 0) {
        migrationsNotApplicable.push(migration);
        continue;
      }
    }

    throw new Error(
      [
        `Selector migration preflight failed for ${migration.worldSelector}.`,
        "Accepted sources:",
        ...alternatives.map(
          (alternative) =>
            `- systemId=${alternative.fromSystemId}, systemFunctionSelector=${alternative.fromSystemFunctionSelector}`,
        ),
        `Expected destination: systemId=${migration.toSystemId}, systemFunctionSelector=${migration.toSystemFunctionSelector}`,
        `Current: ${formatRoute(current)}`,
      ].join("\n"),
    );
  }

  const removalsToApply: FunctionSelectorRemoval[] = [];
  const removalsAlreadyApplied: FunctionSelectorRemoval[] = [];
  for (const removal of removals) {
    const key = normalizeHex(removal.worldSelector);
    const current = routesBySelector.get(key);
    if (current == null) {
      removalsAlreadyApplied.push(removal);
      continue;
    }
    if (sameRoute(current, removal.expectedSystemId, removal.expectedSystemFunctionSelector)) {
      removalsToApply.push(removal);
      effectiveRoutesBySelector.delete(key);
      continue;
    }

    throw new Error(
      [
        `Selector removal preflight failed for ${removal.worldSelector}.`,
        `Expected: systemId=${removal.expectedSystemId}, systemFunctionSelector=${removal.expectedSystemFunctionSelector}`,
        `Current: ${formatRoute(current)}`,
      ].join("\n"),
    );
  }

  // Running the ordinary planner against the projected post-migration routes preserves
  // the fail-closed behavior when no lifecycle config is present.
  const functionPlan = planFunctionRegistrations(functions, [...effectiveRoutesBySelector.values()]);

  const retirementIds = new Set<string>();
  const retirementsToApply: PlannedSystemRetirement[] = [];
  const retirementsAlreadyApplied: SystemRetirement[] = [];
  const retirementsNotFound: SystemRetirement[] = [];

  for (const retirement of retirements) {
    const key = normalizeHex(retirement.systemId);
    if (retirementIds.has(key)) {
      throw new Error(`Duplicate system retirement for ${retirement.systemId}.`);
    }
    retirementIds.add(key);

    if (desiredSystemsById.has(key)) {
      throw new Error(`System ${retirement.systemId} cannot be both configured and retired.`);
    }

    const state = systemStatesById.get(key);
    if (state == null || !state.exists) {
      retirementsNotFound.push(retirement);
      continue;
    }
    if (sameHex(state.address, zeroAddress)) {
      retirementsAlreadyApplied.push(retirement);
      continue;
    }
    retirementsToApply.push({
      systemId: retirement.systemId,
      expectedSystem: state.address,
      expectedPublicAccess: state.publicAccess,
    });
  }

  for (const retirement of retirementsToApply) {
    const remainingRoutes = [...effectiveRoutesBySelector.values()].filter((route) =>
      sameHex(route.systemId, retirement.systemId),
    );
    if (remainingRoutes.length > 0) {
      throw new Error(
        [
          `Cannot retire system ${retirement.systemId}: live selector routes would still reference it.`,
          ...remainingRoutes.map((route) => `- ${route.selector} -> ${route.systemId}/${route.systemFunctionSelector}`),
          "Declare an exact selector migration or removal for every remaining route.",
        ].join("\n"),
      );
    }
  }

  return {
    functionPlan,
    migrationsToApply,
    migrationsAlreadyApplied,
    migrationsNotApplicable,
    removalsToApply,
    removalsAlreadyApplied,
    retirementsToApply,
    retirementsAlreadyApplied,
    retirementsNotFound,
  };
}

/**
 * Plan same-implementation renames that must be kept out of ordinary ensureSystems.
 * The atomic batch retires the old ID before registering the implementation at the
 * unused target ID, and only then replaces/removes the old selector routes.
 */
export function planSystemRenames(
  plan: Pick<FunctionMigrationPlan, "retirementsToApply">,
  desiredSystems: readonly DesiredSystem[],
  systemStates: readonly SystemState[],
): readonly PlannedSystemRename[] {
  const statesById = new Map(systemStates.map((state) => [normalizeHex(state.systemId), state]));
  const renames: PlannedSystemRename[] = [];

  for (const retirement of plan.retirementsToApply) {
    const reusedAddresses = desiredSystems.filter(
      (system) => !sameHex(system.systemId, retirement.systemId) && sameHex(system.address, retirement.expectedSystem),
    );
    if (reusedAddresses.length === 0) continue;
    if (reusedAddresses.length > 1) {
      throw new Error(
        `System ${retirement.systemId} implementation ${retirement.expectedSystem} has multiple configured rename targets.`,
      );
    }

    const target = reusedAddresses[0];
    const targetState = statesById.get(normalizeHex(target.systemId));
    if (targetState == null) {
      throw new Error(`Missing preflight state for system rename target ${target.systemId}.`);
    }
    if (targetState.exists || !sameHex(targetState.address, zeroAddress) || targetState.publicAccess) {
      throw new Error(
        [
          `Cannot rename system ${retirement.systemId} to ${target.systemId}: the target resource ID is not unused.`,
          `Target exists=${String(targetState.exists)}, address=${targetState.address}, publicAccess=${String(targetState.publicAccess)}.`,
          "Retired system IDs are permanent tombstones and cannot be reused.",
        ].join("\n"),
      );
    }

    renames.push({
      ...retirement,
      targetSystemId: target.systemId,
      targetSystem: target.address,
      targetPublicAccess: target.publicAccess,
    });
  }

  return renames;
}
