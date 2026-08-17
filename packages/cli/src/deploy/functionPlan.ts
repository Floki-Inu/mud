import { Hex, zeroHash } from "viem";
import { WorldFunction } from "./common";

export type FunctionRoute = {
  readonly selector: Hex;
  readonly systemId: Hex;
  readonly systemFunctionSelector: Hex;
};

export type FunctionRegistrationPlan = {
  readonly toAdd: readonly WorldFunction[];
  readonly toSkip: readonly WorldFunction[];
  /** Existing routes whose System ID can be reconciled without changing their function selector. */
  readonly toReconcile: readonly {
    readonly func: WorldFunction;
    readonly expectedRoute: FunctionRoute;
  }[];
};

const emptyFunctionSelector = "0x00000000";

function normalizeHex(value: Hex): string {
  return value.toLowerCase();
}

function routesMatch(
  expected: Pick<FunctionRoute, "systemId" | "systemFunctionSelector">,
  actual: Pick<FunctionRoute, "systemId" | "systemFunctionSelector">,
): boolean {
  return (
    normalizeHex(expected.systemId) === normalizeHex(actual.systemId) &&
    normalizeHex(expected.systemFunctionSelector) === normalizeHex(actual.systemFunctionSelector)
  );
}

function sameHex(a: Hex, b: Hex): boolean {
  return normalizeHex(a) === normalizeHex(b);
}

export function isMalformedFunctionRoute(route: FunctionRoute): boolean {
  const hasSystemId = !sameHex(route.systemId, zeroHash);
  const hasSystemFunctionSelector = !sameHex(route.systemFunctionSelector, emptyFunctionSelector);
  return hasSystemId !== hasSystemFunctionSelector;
}

function formatRoute(route: Pick<FunctionRoute, "systemId" | "systemFunctionSelector">): string {
  return `systemId=${route.systemId}, systemFunctionSelector=${route.systemFunctionSelector}`;
}

function uniqueConfiguredFunctions(functions: readonly WorldFunction[]): readonly WorldFunction[] {
  const bySelector = new Map<string, WorldFunction>();

  for (const func of functions) {
    const selector = normalizeHex(func.selector);
    const existing = bySelector.get(selector);
    if (existing == null) {
      bySelector.set(selector, func);
      continue;
    }

    const isExactDuplicate =
      existing.signature === func.signature &&
      existing.systemFunctionSignature === func.systemFunctionSignature &&
      routesMatch(existing, func);
    if (isExactDuplicate) continue;

    throw new Error(
      [
        `Configured functions collide on world selector ${func.selector}.`,
        `First: ${existing.signature} (${formatRoute(existing)})`,
        `Second: ${func.signature} (${formatRoute(func)})`,
        "Each world selector must have exactly one configured route.",
      ].join("\n"),
    );
  }

  return [...bySelector.values()];
}

/**
 * Build a write plan from configured functions and a read-only snapshot of registered routes.
 * An existing selector may be reconciled only when its System function selector is already exact.
 * This permits correcting a stale System ID with the World's narrow Store write API without
 * changing which function is dispatched inside the destination System.
 */
export function planFunctionRegistrations(
  functions: readonly WorldFunction[],
  registeredRoutes: readonly FunctionRoute[],
): FunctionRegistrationPlan {
  const routesBySelector = new Map(registeredRoutes.map((route) => [normalizeHex(route.selector), route]));
  const toAdd: WorldFunction[] = [];
  const toSkip: WorldFunction[] = [];
  const toReconcile: { func: WorldFunction; expectedRoute: FunctionRoute }[] = [];

  for (const func of uniqueConfiguredFunctions(functions)) {
    const registered = routesBySelector.get(normalizeHex(func.selector));
    if (registered == null) {
      toAdd.push(func);
      continue;
    }

    if (routesMatch(func, registered)) {
      toSkip.push(func);
      continue;
    }

    if (isMalformedFunctionRoute(registered)) {
      throw new Error(
        [
          `World function ${func.signature} (${func.selector}) has a malformed registered route.`,
          `Registered: ${formatRoute(registered)}`,
          "Refusing to infer or overwrite an unknown selector state.",
        ].join("\n"),
      );
    }

    if (sameHex(func.systemFunctionSelector, registered.systemFunctionSelector)) {
      toReconcile.push({ func, expectedRoute: registered });
      continue;
    }

    throw new Error(
      [
        `World function ${func.signature} (${func.selector}) is already registered with a different route.`,
        `Configured: ${formatRoute(func)}`,
        `Registered: ${formatRoute(registered)}`,
        "Refusing to change the System function selector through deployment reconciliation.",
      ].join("\n"),
    );
  }

  return { toAdd, toSkip, toReconcile };
}

export function assertFunctionPlanApplied(plan: FunctionRegistrationPlan): void {
  if (plan.toAdd.length === 0 && plan.toReconcile.length === 0) return;

  throw new Error(
    [
      "Function route verification failed after deployment:",
      ...(plan.toAdd.length > 0 ? ["Missing routes:"] : []),
      ...plan.toAdd.map((func) => `- ${func.signature} (${func.selector}): ${formatRoute(func)}`),
      ...(plan.toReconcile.length > 0 ? ["Routes still pointing at stale System IDs:"] : []),
      ...plan.toReconcile.map(
        ({ func, expectedRoute }) =>
          `- ${func.signature} (${func.selector}): expected ${formatRoute(func)}, current ${formatRoute(expectedRoute)}`,
      ),
    ].join("\n"),
  );
}
