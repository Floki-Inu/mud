import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  baseVersion,
  packageTarballName,
  parseArguments,
  stageManifest,
  validateStagedManifest,
  worldReleaseAssetUrl,
} from "./package-fork-release.mjs";

const version = "2.2.24-floki.1";
const tag = `v${version}`;
const repository = "Floki-Inu/mud";
const worldAssetUrl =
  "https://github.com/Floki-Inu/mud/releases/download/v2.2.24-floki.1/latticexyz-world-2.2.24-floki.1.tgz";

describe("fork release packaging", () => {
  it("parses and validates the required release arguments", () => {
    assert.deepEqual(
      parseArguments(["--", "--version", version, "--tag", tag, "--output", "release"], {
        GITHUB_REPOSITORY: repository,
      }),
      {
        help: false,
        version,
        tag,
        output: new URL("../release", import.meta.url).pathname,
        repository,
      },
    );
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

  it("uses stable package filenames and a tag-specific World URL", () => {
    assert.equal(packageTarballName("@latticexyz/world", version), `latticexyz-world-${version}.tgz`);
    assert.equal(worldReleaseAssetUrl({ repository, tag, version }), worldAssetUrl);
  });

  it("stages only World as a fork dependency and pins every other internal dependency", () => {
    const staged = stageManifest({
      manifest: {
        name: "@latticexyz/cli",
        version: baseVersion,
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
      worldAssetUrl,
    });

    assert.equal(staged.version, version);
    assert.equal(staged.dependencies["@latticexyz/world"], worldAssetUrl);
    assert.equal(staged.dependencies["@latticexyz/common"], baseVersion);
    assert.equal(staged.devDependencies["@latticexyz/abi-ts"], baseVersion);
    assert.equal(staged.dependencies.viem, "2.35.1");
    assert.deepEqual(Object.keys(staged.dependencies), ["@latticexyz/common", "@latticexyz/world", "viem"]);
    assert.doesNotThrow(() =>
      validateStagedManifest({
        manifest: staged,
        packageName: "@latticexyz/cli",
        version,
        worldAssetUrl,
      }),
    );
  });

  it("fails closed on the wrong base version or unresolved internal dependency", () => {
    assert.throws(
      () =>
        stageManifest({
          manifest: { name: "@latticexyz/world", version: "2.2.22" },
          packageName: "@latticexyz/world",
          version,
          worldAssetUrl,
        }),
      /Expected @latticexyz\/world raw package version 2\.2\.23/,
    );
    assert.throws(
      () =>
        validateStagedManifest({
          manifest: {
            name: "@latticexyz/world",
            version,
            dependencies: { "@latticexyz/store": "workspace:*" },
          },
          packageName: "@latticexyz/world",
          version,
          worldAssetUrl,
        }),
      /still uses a workspace dependency/,
    );
  });
});
