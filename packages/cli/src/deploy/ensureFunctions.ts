import { AbortError } from "p-retry";
import { getAddress, type Address, type Hex, zeroAddress } from "viem";
import { getBlockNumber } from "viem/actions";
import { getKeyTuple } from "@latticexyz/protocol-parser/internal";
import { hexToResource, resourceToHex, writeContract } from "@latticexyz/common";
import { waitForTransactions } from "@latticexyz/common/internal";
import { isDefined } from "@latticexyz/common/utils";
import worldConfig from "@latticexyz/world/mud.config";
import { CommonDeployOptions, WorldFunction, worldAbi } from "./common";
import { debug } from "./debug";
import pRetry from "p-retry";
import { assertFunctionPlanApplied, FunctionRegistrationPlan, planFunctionRegistrations } from "./functionPlan";
import { getFunctionRoutes } from "./getFunctionRoutes";
import { getRecord } from "./getRecord";

type FunctionReconciliation = FunctionRegistrationPlan["toReconcile"][number];

function sameHex(a: Hex, b: Hex): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function getFunctionSystemIdWrite(func: WorldFunction) {
  const table = worldConfig.namespaces.world.tables.FunctionSelectors;
  return {
    tableId: table.tableId,
    keyTuple: getKeyTuple(table, { worldFunctionSelector: func.selector }),
    fieldIndex: 0,
    data: func.systemId,
  } as const;
}

export function assertFunctionSelectorsWriteAccess({
  caller,
  namespaceAccess,
  tableAccess,
}: {
  readonly caller: Address;
  readonly namespaceAccess: boolean;
  readonly tableAccess: boolean;
}): void {
  if (namespaceAccess || tableAccess) return;

  const tableId = worldConfig.namespaces.world.tables.FunctionSelectors.tableId;
  throw new Error(
    [
      `Deployer ${caller} cannot reconcile World function routes because it lacks Store write access to the FunctionSelectors table (${tableId}).`,
      `The owner of the \`world\` namespace must grant ${caller} access to that table once.`,
    ].join("\n"),
  );
}

export function assertTargetSystemActive(systemId: Hex, system: Address): void {
  if (getAddress(system) !== zeroAddress) return;
  throw new Error(`Cannot reconcile a World function route to inactive target System ${systemId}.`);
}

export function getFunctionReconciliationAction({
  reconciliation,
  currentRoute,
}: {
  readonly reconciliation: FunctionReconciliation;
  readonly currentRoute: Parameters<typeof planFunctionRegistrations>[1][number] | undefined;
}): "skip" | "write" {
  const { func, expectedRoute } = reconciliation;
  if (currentRoute == null || !sameHex(currentRoute.selector, func.selector)) {
    throw new Error(
      `World function ${func.signature} (${func.selector}) has an unknown current route; refusing to write.`,
    );
  }

  if (
    sameHex(currentRoute.systemId, func.systemId) &&
    sameHex(currentRoute.systemFunctionSelector, func.systemFunctionSelector)
  ) {
    return "skip";
  }

  if (!sameHex(currentRoute.systemFunctionSelector, func.systemFunctionSelector)) {
    throw new Error(
      [
        `World function ${func.signature} (${func.selector}) changed System function selector before reconciliation.`,
        `Expected: ${func.systemFunctionSelector}`,
        `Current: ${currentRoute.systemFunctionSelector}`,
        "Refusing to update its System ID.",
      ].join("\n"),
    );
  }

  if (
    !sameHex(currentRoute.systemId, expectedRoute.systemId) ||
    !sameHex(currentRoute.systemFunctionSelector, expectedRoute.systemFunctionSelector)
  ) {
    throw new Error(
      [
        `World function ${func.signature} (${func.selector}) changed after deployment planning.`,
        `Expected source System ID: ${expectedRoute.systemId}`,
        `Current System ID: ${currentRoute.systemId}`,
        "Refusing to overwrite the newer route.",
      ].join("\n"),
    );
  }

  return "write";
}

export async function getLatestWorldDeploy({
  client,
  worldDeploy,
}: Pick<CommonDeployOptions, "client" | "worldDeploy">): Promise<CommonDeployOptions["worldDeploy"]> {
  return { ...worldDeploy, stateBlock: await getBlockNumber(client, { cacheTime: 0 }) };
}

async function assertReconciliationTargetsActive({
  client,
  worldDeploy,
  reconciliations,
}: Pick<CommonDeployOptions, "client" | "worldDeploy"> & {
  readonly reconciliations: readonly FunctionReconciliation[];
}): Promise<void> {
  const systemsTable = worldConfig.namespaces.world.tables.Systems;
  const uniqueTargets = [
    ...new Map(reconciliations.map(({ func }) => [func.systemId.toLowerCase(), func.systemId])).values(),
  ];
  await Promise.all(
    uniqueTargets.map(async (systemId) => {
      const record = await getRecord({ client, worldDeploy, table: systemsTable, key: { systemId } });
      assertTargetSystemActive(systemId, record.system);
    }),
  );
}

async function assertFunctionSelectorsAccess({
  client,
  worldDeploy,
}: Pick<CommonDeployOptions, "client" | "worldDeploy">): Promise<void> {
  const functionSelectorsTable = worldConfig.namespaces.world.tables.FunctionSelectors;
  const resourceAccessTable = worldConfig.namespaces.world.tables.ResourceAccess;
  const namespaceId = resourceToHex({
    type: "namespace",
    namespace: hexToResource(functionSelectorsTable.tableId).namespace,
    name: "",
  });
  const caller = client.account.address;
  const [namespaceAccess, tableAccess] = await Promise.all([
    getRecord({
      client,
      worldDeploy,
      table: resourceAccessTable,
      key: { resourceId: namespaceId, caller },
    }),
    getRecord({
      client,
      worldDeploy,
      table: resourceAccessTable,
      key: { resourceId: functionSelectorsTable.tableId, caller },
    }),
  ]);
  assertFunctionSelectorsWriteAccess({
    caller,
    namespaceAccess: namespaceAccess.access,
    tableAccess: tableAccess.access,
  });
}

async function assertReconciliationPreconditions({
  client,
  worldDeploy,
  reconciliations,
}: Pick<CommonDeployOptions, "client" | "worldDeploy"> & {
  readonly reconciliations: readonly FunctionReconciliation[];
}): Promise<CommonDeployOptions["worldDeploy"]> {
  const latestWorldDeploy = await getLatestWorldDeploy({ client, worldDeploy });
  await Promise.all([
    assertReconciliationTargetsActive({ client, worldDeploy: latestWorldDeploy, reconciliations }),
    assertFunctionSelectorsAccess({ client, worldDeploy: latestWorldDeploy }),
  ]);
  return latestWorldDeploy;
}

async function reconcileFunctionSystemId({
  client,
  worldDeploy,
  reconciliation,
}: Pick<CommonDeployOptions, "client" | "worldDeploy"> & {
  readonly reconciliation: FunctionReconciliation;
}): Promise<Hex | undefined> {
  // Legacy Worlds expose no compare-and-swap Store write. Re-read immediately
  // before each attempt and verify after mining; deploys must still be serialized.
  return pRetry(
    async () => {
      const latestWorldDeploy = await getLatestWorldDeploy({ client, worldDeploy });
      const [currentRoute] = await getFunctionRoutes({
        client,
        worldDeploy: latestWorldDeploy,
        selectors: [reconciliation.func.selector],
      });

      let action: "skip" | "write";
      try {
        action = getFunctionReconciliationAction({ reconciliation, currentRoute });
      } catch (error) {
        throw new AbortError(error instanceof Error ? error : new Error(String(error)));
      }
      if (action === "skip") return undefined;

      const write = getFunctionSystemIdWrite(reconciliation.func);
      return writeContract(client, {
        chain: client.chain ?? null,
        address: worldDeploy.address,
        abi: worldAbi,
        functionName: "setField",
        args: [write.tableId, write.keyTuple, write.fieldIndex, write.data],
      });
    },
    {
      retries: 3,
      onFailedAttempt: () =>
        debug(`failed to reconcile function ${reconciliation.func.signature}, re-reading route before retry`),
    },
  );
}

async function getFunctionPlan({
  client,
  worldDeploy,
  functions,
}: Pick<CommonDeployOptions, "client" | "worldDeploy"> & {
  readonly functions: readonly WorldFunction[];
}): Promise<FunctionRegistrationPlan> {
  const registeredRoutes = await getFunctionRoutes({
    client,
    worldDeploy,
    selectors: functions.map((func) => func.selector),
  });
  return planFunctionRegistrations(functions, registeredRoutes);
}

export async function ensureFunctions({
  client,
  worldDeploy,
  functions,
}: CommonDeployOptions & {
  readonly functions: readonly WorldFunction[];
}): Promise<readonly Hex[]> {
  const planningWorldDeploy = await getLatestWorldDeploy({ client, worldDeploy });
  const plan = await getFunctionPlan({ client, worldDeploy: planningWorldDeploy, functions });

  if (plan.toSkip.length) {
    debug("functions already registered:", plan.toSkip.map((func) => func.signature).join(", "));
  }

  if (!plan.toAdd.length && !plan.toReconcile.length) return [];

  if (plan.toReconcile.length) {
    debug("reconciling function System IDs:", plan.toReconcile.map(({ func }) => func.signature).join(", "));
    await assertReconciliationPreconditions({ client, worldDeploy, reconciliations: plan.toReconcile });
  }

  if (plan.toAdd.length) {
    debug("registering functions:", plan.toAdd.map((func) => func.signature).join(", "));
  }

  const hashes = (
    await Promise.all([
      ...plan.toAdd.map((func) => {
        const { namespace } = hexToResource(func.systemId);

        // TODO: replace with batchCall (https://github.com/latticexyz/mud/issues/1645)
        const params =
          namespace === ""
            ? ({
                functionName: "registerRootFunctionSelector",
                args: [
                  func.systemId,
                  // use system function signature as world signature
                  func.systemFunctionSignature,
                  func.systemFunctionSignature,
                ],
              } as const)
            : ({
                functionName: "registerFunctionSelector",
                args: [func.systemId, func.systemFunctionSignature],
              } as const);

        return pRetry(
          () =>
            writeContract(client, {
              chain: client.chain ?? null,
              address: worldDeploy.address,
              abi: worldAbi,
              ...params,
            }),
          {
            retries: 3,
            onFailedAttempt: () => debug(`failed to register function ${func.signature}, retrying...`),
          },
        );
      }),
      ...plan.toReconcile.map((reconciliation) => reconcileFunctionSystemId({ client, worldDeploy, reconciliation })),
    ])
  ).filter(isDefined);

  if (hashes.length > 0) {
    await waitForTransactions({ client, hashes, debugLabel: "function registrations and System ID reconciliation" });
  }

  const latestWorldDeploy = await getLatestWorldDeploy({ client, worldDeploy });
  const finalPlan = await getFunctionPlan({ client, worldDeploy: latestWorldDeploy, functions });
  assertFunctionPlanApplied(finalPlan);
  if (plan.toReconcile.length > 0) {
    await assertReconciliationTargetsActive({
      client,
      worldDeploy: latestWorldDeploy,
      reconciliations: plan.toReconcile,
    });
  }

  return hashes;
}
