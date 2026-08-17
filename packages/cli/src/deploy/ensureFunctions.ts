import { encodeFunctionData, type Hex } from "viem";
import { hexToResource, writeContract } from "@latticexyz/common";
import { CommonDeployOptions, WorldFunction, worldAbi } from "./common";
import { debug } from "./debug";
import pRetry from "p-retry";
import { assertFunctionPlanApplied, FunctionRegistrationPlan, planFunctionRegistrations } from "./functionPlan";
import { getFunctionRoutes } from "./getFunctionRoutes";
import { nativeRegistrationSystemAbi, registrationSystemId, type DirectSystemCall } from "./ensureFunctionMigrations";

export function encodeFunctionRegistrationCall(func: WorldFunction): DirectSystemCall {
  const { namespace } = hexToResource(func.systemId);
  const callData =
    namespace === ""
      ? encodeFunctionData({
          abi: nativeRegistrationSystemAbi,
          functionName: "registerRootFunctionSelector",
          args: [
            func.systemId,
            // use system function signature as world signature
            func.systemFunctionSignature,
            func.systemFunctionSignature,
          ],
        })
      : encodeFunctionData({
          abi: nativeRegistrationSystemAbi,
          functionName: "registerFunctionSelector",
          args: [func.systemId, func.systemFunctionSignature],
        });
  return { systemId: registrationSystemId, callData };
}

export async function getFunctionPlan({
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

export async function verifyFunctions({
  client,
  worldDeploy,
  functions,
}: Pick<CommonDeployOptions, "client" | "worldDeploy"> & {
  readonly functions: readonly WorldFunction[];
}): Promise<void> {
  const plan = await getFunctionPlan({ client, worldDeploy, functions });
  assertFunctionPlanApplied(plan);
}

export async function ensureFunctions({
  client,
  worldDeploy,
  plan,
}: CommonDeployOptions & {
  readonly plan: FunctionRegistrationPlan;
}): Promise<readonly Hex[]> {
  if (plan.toSkip.length) {
    debug("functions already registered:", plan.toSkip.map((func) => func.signature).join(", "));
  }

  if (!plan.toAdd.length) return [];

  debug("registering functions:", plan.toAdd.map((func) => func.signature).join(", "));

  return Promise.all(
    plan.toAdd.map((func) => {
      const call = encodeFunctionRegistrationCall(func);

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
          onFailedAttempt: () => debug(`failed to register function ${func.signature}, retrying...`),
        },
      );
    }),
  );
}
