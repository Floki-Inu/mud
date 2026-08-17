import { getAddress, type Address, type Hex } from "viem";
import { hexToResource, resourceToHex } from "@latticexyz/common";

export type SystemAccess = { readonly resourceId: Hex; readonly address: Address };

export function getSystemNamespaceId(systemId: Hex): Hex {
  return resourceToHex({ type: "namespace", namespace: hexToResource(systemId).namespace, name: "" });
}

export function hasSystemNamespaceGrant({
  systemId,
  systemAddress,
  worldAccess,
}: {
  readonly systemId: Hex;
  readonly systemAddress: Address;
  readonly worldAccess: readonly SystemAccess[];
}): boolean {
  const namespaceId = getSystemNamespaceId(systemId);
  return worldAccess.some(
    ({ resourceId, address }) =>
      resourceId.toLowerCase() === namespaceId.toLowerCase() && getAddress(address) === getAddress(systemAddress),
  );
}
