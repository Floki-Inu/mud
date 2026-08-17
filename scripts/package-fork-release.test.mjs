import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  baseVersion,
  forkRepository,
  packageTarballName,
  parseArguments,
  stageManifest,
  validateStagedManifest,
} from "./package-fork-release.mjs";

const version = "2.2.24-floki.1";
const tag = `v${version}`;

describe("fork release packaging", () => {
  it("parses and validates the required release arguments", () => {
    assert.deepEqual(parseArguments(["--", "--version", version, "--tag", tag, "--output", "release"]), {
      help: false,
      version,
      tag,
      output: new URL("../release", import.meta.url).pathname,
    });
    assert.throws(() => parseArguments(["--version", "2.2.24", "--tag", "v2.2.24", "--output", "release"]), /-floki\./);
    assert.throws(
      () => parseArguments(["--version", version, "--tag", "refs/tags/unsafe", "--output", "release"]),
      /Unsafe GitHub Release tag/,
    );
    assert.throws(
      () => parseArguments(["--version", version, "--tag", "v2.2.24-floki.2", "--output", "release"]),
      /must be exactly v2\.2\.24-floki\.1/,
    );
  });

  it("uses a stable CLI package filename", () => {
    assert.equal(packageTarballName("@latticexyz/cli", version), `latticexyz-cli-${version}.tgz`);
  });

  it("pins every internal dependency, including World, to the official base version", () => {
    const staged = stageManifest({
      manifest: {
        name: "@latticexyz/cli",
        version: baseVersion,
        repository: {
          type: "git",
          url: "https://github.com/latticexyz/mud.git",
          directory: "packages/cli",
        },
        dependencies: {
          "@latticexyz/common": "workspace:*",
          "@latticexyz/world": "workspace:*",
          viem: "2.35.1",
        },
        devDependencies: {
          "@latticexyz/abi-ts": "workspace:^",
        },
      },
      packageName: "@latticexyz/cli",
      version,
    });

    assert.equal(staged.version, version);
    assert.deepEqual(staged.repository, forkRepository);
    assert.equal(staged.dependencies["@latticexyz/world"], baseVersion);
    assert.equal(staged.dependencies["@latticexyz/common"], baseVersion);
    assert.equal(staged.devDependencies["@latticexyz/abi-ts"], baseVersion);
    assert.equal(staged.dependencies.viem, "2.35.1");
    assert.deepEqual(Object.keys(staged.dependencies), ["@latticexyz/common", "@latticexyz/world", "viem"]);
    assert.doesNotThrow(() =>
      validateStagedManifest({
        manifest: staged,
        packageName: "@latticexyz/cli",
        version,
      }),
    );
  });

  it("fails closed on the wrong base version or unresolved internal dependency", () => {
    assert.throws(
      () =>
        stageManifest({
          manifest: { name: "@latticexyz/cli", version: "2.2.22" },
          packageName: "@latticexyz/cli",
          version,
        }),
      /Expected @latticexyz\/cli raw package version 2\.2\.23/,
    );
    assert.throws(
      () =>
        validateStagedManifest({
          manifest: {
            name: "@latticexyz/cli",
            version,
            dependencies: {
              "@latticexyz/store": "workspace:*",
              "@latticexyz/world": baseVersion,
            },
          },
          packageName: "@latticexyz/cli",
          version,
        }),
      /still uses a workspace dependency/,
    );
    assert.throws(
      () =>
        validateStagedManifest({
          manifest: {
            name: "@latticexyz/cli",
            version,
            dependencies: { "@latticexyz/world": version },
          },
          packageName: "@latticexyz/cli",
          version,
        }),
      /@latticexyz\/world must be exactly 2\.2\.23/,
    );
    assert.throws(
      () =>
        validateStagedManifest({
          manifest: {
            name: "@latticexyz/cli",
            version,
            repository: {
              type: "git",
              url: "https://github.com/latticexyz/mud.git",
              directory: "packages/cli",
            },
            dependencies: { "@latticexyz/world": baseVersion },
          },
          packageName: "@latticexyz/cli",
          version,
        }),
      /repository must be https:\/\/github\.com\/Floki-Inu\/mud\.git/,
    );
  });
});
