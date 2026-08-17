import { readFileSync } from "node:fs";

export type CliPackageInfo = {
  readonly name: string;
  readonly version: string;
};

/**
 * Read package metadata at runtime so staged release manifests and the CLI's
 * reported version cannot drift apart after the bundle is built.
 */
export const cliPackageInfo = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as CliPackageInfo;
