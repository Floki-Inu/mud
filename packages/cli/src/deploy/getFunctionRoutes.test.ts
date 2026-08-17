import { describe, expect, it } from "vitest";
import type { CommonDeployOptions } from "./common";
import { getFunctionDiscoveryOptions } from "./getFunctionRoutes";

const common = {
  client: {} as CommonDeployOptions["client"],
  worldDeploy: {
    address: "0x1111111111111111111111111111111111111111",
    worldVersion: "2.1.0",
    storeVersion: "2.0.2",
    deployBlock: 10n,
    stateBlock: 20n,
  },
  indexerUrl: "https://indexer.invalid",
  chainId: 31337,
} satisfies CommonDeployOptions;

describe("getFunctionDiscoveryOptions", () => {
  it("omits indexer options for an authoritative retirement inventory", () => {
    const options = getFunctionDiscoveryOptions({ ...common, authoritative: true });

    expect(options).not.toHaveProperty("indexerUrl");
    expect(options).not.toHaveProperty("chainId");
    expect(options).toMatchObject({ fromBlock: 10n, toBlock: 20n });
  });

  it("retains indexer options for non-destructive discovery", () => {
    expect(getFunctionDiscoveryOptions({ ...common, authoritative: false })).toMatchObject({
      indexerUrl: common.indexerUrl,
      chainId: common.chainId,
    });
  });
});
