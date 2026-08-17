import { Hex } from "viem";
import { WorldFunction } from "./common";

export type FunctionRoute = {
  readonly selector: Hex;
  readonly systemId: Hex;
  readonly systemFunctionSelector: Hex;
};

export type FunctionRegistrationPlan = {
  readonly toAdd: readonly WorldFunction[];
  readonly toSkip: readonly WorldFunction[];
};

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
 * Existing selectors are immutable here: a non-exact route must be handled by an explicit migration.
 */
export function planFunctionRegistrations(
  functions: readonly WorldFunction[],
  registeredRoutes: readonly FunctionRoute[],
): FunctionRegistrationPlan {
  const routesBySelector = new Map(registeredRoutes.map((route) => [normalizeHex(route.selector), route]));
  const toAdd: WorldFunction[] = [];
  const toSkip: WorldFunction[] = [];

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

    throw new Error(
      [
        `World function ${func.signature} (${func.selector}) is already registered with a different route.`,
        `Configured: ${formatRoute(func)}`,
        `Registered: ${formatRoute(registered)}`,
        "Refusing to overwrite the selector. Apply an explicit selector migration before deploying this config.",
      ].join("\n"),
    );
  }

  return { toAdd, toSkip };
}

export function assertFunctionPlanApplied(plan: FunctionRegistrationPlan): void {
  if (plan.toAdd.length === 0) return;

  throw new Error(
    [
      "Function route verification failed after deployment. The following configured routes are still missing:",
      ...plan.toAdd.map((func) => `- ${func.signature} (${func.selector}): ${formatRoute(func)}`),
    ].join("\n"),
  );
}
