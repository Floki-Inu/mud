import { encodeFunctionData, type Hex } from "viem";
import { resourceToLabel, writeContract } from "@latticexyz/common";
import { CommonDeployOptions, WorldDeploy, worldAbi } from "./common";
import {
  valueSchemaToFieldLayoutHex,
  keySchemaToHex,
  valueSchemaToHex,
  getSchemaTypes,
  getValueSchema,
  getKeySchema,
} from "@latticexyz/protocol-parser/internal";
import { debug } from "./debug";
import { getTables } from "./getTables";
import pRetry from "p-retry";
import { Table } from "@latticexyz/config";
import { isDefined } from "@latticexyz/common/utils";
import { nativeRegistrationSystemAbi, registrationSystemId, type DirectSystemCall } from "./ensureFunctionMigrations";

export function encodeTableRegistrationCall({
  tableId,
  fieldLayout,
  keySchema,
  valueSchema,
  keyNames,
  fieldNames,
}: {
  readonly tableId: Hex;
  readonly fieldLayout: Hex;
  readonly keySchema: Hex;
  readonly valueSchema: Hex;
  readonly keyNames: readonly string[];
  readonly fieldNames: readonly string[];
}): DirectSystemCall {
  return {
    systemId: registrationSystemId,
    callData: encodeFunctionData({
      abi: nativeRegistrationSystemAbi,
      functionName: "registerTable",
      args: [tableId, fieldLayout, keySchema, valueSchema, [...keyNames], [...fieldNames]],
    }),
  };
}

export type TableRegistrationPlan = {
  readonly missingTables: readonly Table[];
};

/** Read and validate immutable table schemas before any core bootstrap/deployment writes. */
export async function getTablePlan({
  client,
  worldDeploy,
  tables,
}: CommonDeployOptions & {
  readonly worldDeploy: WorldDeploy;
  readonly tables: readonly Table[];
}): Promise<TableRegistrationPlan> {
  const configTables = new Map(
    tables.map((table) => {
      const keySchema = getSchemaTypes(getKeySchema(table));
      const valueSchema = getSchemaTypes(getValueSchema(table));
      const keySchemaHex = keySchemaToHex(keySchema);
      const valueSchemaHex = valueSchemaToHex(valueSchema);
      return [
        table.tableId,
        {
          ...table,
          keySchema,
          keySchemaHex,
          valueSchema,
          valueSchemaHex,
        },
      ];
    }),
  );

  // This check gates a potentially irreversible core bootstrap. Enumerate from
  // authoritative RPC logs instead of trusting an indexer that may omit a live
  // immutable table and defer its schema conflict until after bootstrap.
  const worldTables = await getTables({ client, worldDeploy });
  const existingTables = worldTables.filter(({ tableId }) => configTables.has(tableId));
  if (existingTables.length) {
    debug("existing tables:", existingTables.map(resourceToLabel).join(", "));

    const schemaErrors = existingTables
      .map((table) => {
        const configTable = configTables.get(table.tableId)!;
        if (table.keySchemaHex !== configTable.keySchemaHex || table.valueSchemaHex !== configTable.valueSchemaHex) {
          return [
            `"${resourceToLabel(table)}" table:`,
            `  Registered schema: ${JSON.stringify({ schema: getSchemaTypes(table.schema), key: table.key })}`,
            `      Config schema: ${JSON.stringify({ schema: getSchemaTypes(configTable.schema), key: configTable.key })}`,
          ].join("\n");
        }
      })
      .filter(isDefined);

    if (schemaErrors.length) {
      throw new Error(
        [
          "Table schemas are immutable, but found registered tables with a different schema than what you have configured.",
          ...schemaErrors,
          "You can either update your config with the registered schema or change the table name to register a new table.",
        ].join("\n\n") + "\n",
      );
    }
  }

  const existingTableIds = new Set(existingTables.map(({ tableId }) => tableId));
  const missingTables = tables.filter((table) => !existingTableIds.has(table.tableId));
  return { missingTables };
}

export async function ensureTables({
  client,
  worldDeploy,
  plan,
}: Pick<CommonDeployOptions, "client" | "worldDeploy"> & {
  readonly plan: TableRegistrationPlan;
}): Promise<readonly Hex[]> {
  const { missingTables } = plan;
  if (missingTables.length) {
    debug("registering tables:", missingTables.map(resourceToLabel).join(", "));
    return await Promise.all(
      missingTables.map((table) => {
        const keySchema = getSchemaTypes(getKeySchema(table));
        const valueSchema = getSchemaTypes(getValueSchema(table));
        const call = encodeTableRegistrationCall({
          tableId: table.tableId,
          fieldLayout: valueSchemaToFieldLayoutHex(valueSchema),
          keySchema: keySchemaToHex(keySchema),
          valueSchema: valueSchemaToHex(valueSchema),
          keyNames: Object.keys(keySchema),
          fieldNames: Object.keys(valueSchema),
        });
        return pRetry(
          () =>
            writeContract(client, {
              chain: client.chain ?? null,
              address: worldDeploy.address,
              abi: worldAbi,
              functionName: "call",
              args: [call.systemId, call.callData],
            }),
          {
            retries: 3,
            onFailedAttempt: () => debug(`failed to register table ${resourceToLabel(table)}, retrying...`),
          },
        );
      }),
    );
  }

  return [];
}
