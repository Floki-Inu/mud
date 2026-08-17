import type { Hex } from "viem";
import { zeroHash } from "viem";
import worldConfig from "@latticexyz/world/mud.config";
import type { CommonDeployOptions } from "./common";
import type { FunctionRoute } from "./functionPlan";
import { getRecord } from "./getRecord";

const emptyFunctionSelector = "0x00000000";

function normalizeHex(value: Hex): string {
  return value.toLowerCase();
}

export function isEmptyFunctionRoute(route: Pick<FunctionRoute, "systemId" | "systemFunctionSelector">): boolean {
  return (
    normalizeHex(route.systemId) === zeroHash && normalizeHex(route.systemFunctionSelector) === emptyFunctionSelector
  );
}

/** Read exact route tuples from the World at its introspection block. */
export async function getFunctionRoutes({
  client,
  worldDeploy,
  selectors,
}: Pick<CommonDeployOptions, "client" | "worldDeploy"> & {
  readonly selectors: readonly Hex[];
}): Promise<readonly FunctionRoute[]> {
  const uniqueSelectors = [...new Map(selectors.map((selector) => [normalizeHex(selector), selector])).values()];
  const functionSelectorsTable = worldConfig.namespaces.world.tables.FunctionSelectors;

  const routes = await Promise.all(
    uniqueSelectors.map(async (selector): Promise<FunctionRoute> => {
      const record = await getRecord({
        client,
        worldDeploy,
        table: functionSelectorsTable,
        key: { worldFunctionSelector: selector },
      });

      return {
        selector,
        systemId: record.systemId,
        systemFunctionSelector: record.systemFunctionSelector,
      };
    }),
  );

  return routes.filter((route) => !isEmptyFunctionRoute(route));
}
