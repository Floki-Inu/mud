import type { Hex } from "viem";
import { zeroHash } from "viem";
import { getFunctions } from "@latticexyz/store-sync/world";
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

/**
 * Enumerate every selector row from Store events/indexer, then re-read every tuple
 * directly at the deployment snapshot block. Explicit selectors are always included
 * so stale or incomplete indexes cannot make a declared migration look unregistered.
 */
export function getFunctionDiscoveryOptions({
  client,
  worldDeploy,
  indexerUrl,
  chainId,
  authoritative,
}: CommonDeployOptions & { readonly authoritative: boolean }) {
  const rpcOptions = {
    client,
    worldAddress: worldDeploy.address,
    fromBlock: worldDeploy.deployBlock,
    toBlock: worldDeploy.stateBlock,
  };
  return authoritative ? rpcOptions : { ...rpcOptions, indexerUrl, chainId };
}

export async function getAllFunctionRoutes({
  client,
  worldDeploy,
  indexerUrl,
  chainId,
  additionalSelectors = [],
  authoritative = false,
}: CommonDeployOptions & {
  readonly additionalSelectors?: readonly Hex[];
  /** Force exhaustive RPC log enumeration at the pinned state block. */
  readonly authoritative?: boolean;
}): Promise<readonly FunctionRoute[]> {
  const discovered = await getFunctions(
    getFunctionDiscoveryOptions({ client, worldDeploy, indexerUrl, chainId, authoritative }),
  );

  return getFunctionRoutes({
    client,
    worldDeploy,
    selectors: [...discovered.map((func) => func.selector), ...additionalSelectors],
  });
}
