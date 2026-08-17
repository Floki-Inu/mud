#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const baseVersion = "2.2.23";
export const defaultRepository = "Floki-Inu/mud";

const dependencySections = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const packageDefinitions = [
  {
    name: "@latticexyz/world",
    sourceDirectory: "packages/world",
    requiredFiles: [
      "dist/index.js",
      "dist/internal.js",
      "dist/mud.config.js",
      "dist/node.js",
      "out/IBaseWorld.sol/IBaseWorld.abi.json",
      "out/World.sol/World.json",
      "src/World.sol",
      "test/MudTest.t.sol",
    ],
  },
  {
    name: "@latticexyz/cli",
    sourceDirectory: "packages/cli",
    requiredFiles: ["bin/mud.js", "dist/index.js", "dist/mud.js", "dist/version.js"],
  },
];
const lifecycleFunctions = [
  { name: "replaceFunctionRoute", inputs: ["bytes4", "bytes32", "bytes4", "bytes32", "string"] },
  { name: "unregisterFunctionSelector", inputs: ["bytes4", "bytes32", "bytes4"] },
  { name: "retireSystem", inputs: ["bytes32", "address", "bool"] },
  { name: "replaceSystem", inputs: ["bytes32", "address", "bool", "address", "bool"] },
];

const semverPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const safeTagPattern = /^[0-9A-Za-z][0-9A-Za-z._-]*$/;
const repositoryPattern = /^[0-9A-Za-z_.-]+\/[0-9A-Za-z_.-]+$/;

function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function usage() {
  return `Usage:
  pnpm release:pack-fork -- --version <semver> --tag <git-tag> --output <directory>

Options:
  --version      Fork package version, for example 2.2.24-floki.1
  --tag          GitHub Release tag; must equal v<version>
  --output       New or existing output directory (target assets must not exist)
  --repository   GitHub owner/repository used in the CLI's World tarball URL
                 (default: $GITHUB_REPOSITORY or ${defaultRepository})
  --help         Show this help
`;
}

export function parseArguments(argv, environment = process.env) {
  const values = {};
  const allowed = new Set(["version", "tag", "output", "repository"]);

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--") continue;
    if (argument === "--help" || argument === "-h") return { help: true };
    if (!argument.startsWith("--")) throw new Error(`Unexpected argument: ${argument}`);

    const separatorIndex = argument.indexOf("=");
    const key = argument.slice(2, separatorIndex === -1 ? undefined : separatorIndex);
    if (!allowed.has(key)) throw new Error(`Unknown option: --${key}`);
    if (values[key] != null) throw new Error(`Option --${key} was provided more than once.`);

    const value = separatorIndex === -1 ? argv[++index] : argument.slice(separatorIndex + 1);
    if (value == null || value === "" || value.startsWith("--")) {
      throw new Error(`Option --${key} requires a value.`);
    }
    values[key] = value;
  }

  for (const required of ["version", "tag", "output"]) {
    if (values[required] == null) throw new Error(`Missing required option: --${required}`);
  }

  const repository = values.repository ?? environment.GITHUB_REPOSITORY ?? defaultRepository;
  if (!semverPattern.test(values.version)) throw new Error(`Invalid semantic version: ${values.version}`);
  if (!values.version.includes("-floki.")) {
    throw new Error(`Fork version must include the "-floki." prerelease identifier: ${values.version}`);
  }
  if (!safeTagPattern.test(values.tag)) throw new Error(`Unsafe GitHub Release tag: ${values.tag}`);
  if (values.tag !== `v${values.version}`) {
    throw new Error(`GitHub Release tag must be exactly v${values.version}; received ${values.tag}.`);
  }
  if (!repositoryPattern.test(repository)) throw new Error(`Invalid GitHub repository: ${repository}`);

  return {
    help: false,
    version: values.version,
    tag: values.tag,
    output: resolve(values.output),
    repository,
  };
}

export function packageTarballName(packageName, version) {
  return `${packageName.replace(/^@/, "").replaceAll("/", "-")}-${version}.tgz`;
}

export function worldReleaseAssetUrl({ repository, tag, version }) {
  const filename = packageTarballName("@latticexyz/world", version);
  return `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${filename}`;
}

export function stageManifest({ manifest, packageName, version, worldAssetUrl }) {
  if (manifest.name !== packageName) {
    throw new Error(`Expected raw package ${packageName}, received ${String(manifest.name)}.`);
  }
  if (manifest.version !== baseVersion) {
    throw new Error(
      `Expected ${packageName} raw package version ${baseVersion}, received ${String(manifest.version)}. ` +
        "Update the fork packaging baseVersion deliberately when rebasing.",
    );
  }

  const staged = structuredClone(manifest);
  staged.version = version;
  for (const section of dependencySections) {
    if (staged[section] == null) continue;
    for (const dependencyName of Object.keys(staged[section])) {
      if (!dependencyName.startsWith("@latticexyz/")) continue;
      staged[section][dependencyName] =
        packageName === "@latticexyz/cli" && dependencyName === "@latticexyz/world" ? worldAssetUrl : baseVersion;
    }
    staged[section] = Object.fromEntries(
      Object.entries(staged[section]).sort(([left], [right]) => compareStrings(left, right)),
    );
  }
  return staged;
}

function run(command, arguments_, options = {}) {
  const result = spawnSync(command, arguments_, {
    cwd: options.cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error != null) throw result.error;
  if (result.status !== 0) {
    const details = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`${command} ${arguments_.join(" ")} failed${details ? `:\n${details}` : "."}`);
  }
  return result.stdout.trim();
}

function parsePackResult(output, packageName) {
  let result;
  try {
    result = JSON.parse(output);
  } catch {
    throw new Error(`Could not parse pnpm pack output for ${packageName}.`);
  }
  const pack = Array.isArray(result) ? result[0] : result;
  if (pack?.filename == null) throw new Error(`pnpm pack did not return a filename for ${packageName}.`);
  return resolve(pack.filename);
}

function packDirectory(directory, destination, packageName) {
  mkdirSync(destination, { recursive: true });
  return parsePackResult(
    run("corepack", ["pnpm", "--dir", directory, "pack", "--pack-destination", destination, "--json"]),
    packageName,
  );
}

function extractArchive(archive, destination) {
  mkdirSync(destination, { recursive: true });
  const entries = run("tar", ["-tzf", archive]).split("\n").filter(Boolean);
  if (entries.length === 0 || entries.some((entry) => entry !== "package" && !entry.startsWith("package/"))) {
    throw new Error(`Archive ${basename(archive)} contains an unexpected path.`);
  }
  if (entries.some((entry) => entry.split("/").includes(".."))) {
    throw new Error(`Archive ${basename(archive)} contains a parent-directory path.`);
  }
  run("tar", ["-xzf", archive, "-C", destination]);
  return join(destination, "package");
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function assertFile(path, label) {
  if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`Missing ${label}: ${path}`);
}

function validateLifecycleAbi(packageRoot) {
  const abi = readJson(join(packageRoot, "out/IBaseWorld.sol/IBaseWorld.abi.json"));
  for (const expected of lifecycleFunctions) {
    const abiFunction = abi.find((item) => item.type === "function" && item.name === expected.name);
    const inputs = abiFunction?.inputs?.map((input) => input.type);
    if (abiFunction?.stateMutability !== "nonpayable" || JSON.stringify(inputs) !== JSON.stringify(expected.inputs)) {
      throw new Error(
        `World ABI is missing ${expected.name}(${expected.inputs.join(",")}) with nonpayable mutability.`,
      );
    }
  }
}

function readCliRuntimePackageInfo(packageRoot) {
  const moduleUrl = pathToFileURL(join(packageRoot, "dist/version.js")).href;
  const output = run(process.execPath, [
    "--input-type=module",
    "--eval",
    `const { cliPackageInfo } = await import(${JSON.stringify(moduleUrl)}); process.stdout.write(JSON.stringify(cliPackageInfo));`,
  ]);
  try {
    return JSON.parse(output);
  } catch {
    throw new Error("The packaged CLI runtime did not return valid package metadata.");
  }
}

export function validateStagedManifest({ manifest, packageName, version, worldAssetUrl }) {
  if (manifest.name !== packageName) throw new Error(`Unexpected package name: ${String(manifest.name)}`);
  if (manifest.version !== version) {
    throw new Error(`${packageName} has version ${String(manifest.version)} instead of ${version}.`);
  }

  for (const section of dependencySections) {
    for (const [dependencyName, dependencyVersion] of Object.entries(manifest[section] ?? {})) {
      if (String(dependencyVersion).startsWith("workspace:")) {
        throw new Error(`${packageName} ${section}.${dependencyName} still uses a workspace dependency.`);
      }
      if (!dependencyName.startsWith("@latticexyz/")) continue;
      const expected =
        packageName === "@latticexyz/cli" && dependencyName === "@latticexyz/world" ? worldAssetUrl : baseVersion;
      if (dependencyVersion !== expected) {
        throw new Error(
          `${packageName} ${section}.${dependencyName} must be exactly ${expected}, received ${String(
            dependencyVersion,
          )}.`,
        );
      }
    }
  }

  if (packageName === "@latticexyz/cli" && manifest.dependencies?.["@latticexyz/world"] !== worldAssetUrl) {
    throw new Error("The CLI package must depend on the tag-specific World release asset URL.");
  }
}

function validateArchive({ archive, definition, version, worldAssetUrl, verificationRoot }) {
  const packageRoot = extractArchive(archive, join(verificationRoot, definition.name.replaceAll("/", "-")));
  const manifest = readJson(join(packageRoot, "package.json"));
  validateStagedManifest({ manifest, packageName: definition.name, version, worldAssetUrl });

  for (const relativePath of definition.requiredFiles) {
    assertFile(join(packageRoot, relativePath), `${definition.name} package content ${relativePath}`);
  }

  if (definition.name === "@latticexyz/world") {
    validateLifecycleAbi(packageRoot);
  } else if (definition.name === "@latticexyz/cli") {
    if (manifest.bin?.mud !== "./bin/mud.js") throw new Error("The CLI manifest does not expose ./bin/mud.js.");
    const executable = join(packageRoot, "bin/mud.js");
    if ((statSync(executable).mode & 0o111) === 0) throw new Error("The packaged mud executable has no execute bit.");
    if (!readFileSync(executable, "utf8").startsWith("#!/usr/bin/env node\n")) {
      throw new Error("The packaged mud executable is missing its Node.js shebang.");
    }
    const runtimePackageInfo = readCliRuntimePackageInfo(packageRoot);
    if (runtimePackageInfo.name !== manifest.name || runtimePackageInfo.version !== manifest.version) {
      throw new Error(
        `The packaged CLI runtime reports ${String(runtimePackageInfo.name)}@${String(
          runtimePackageInfo.version,
        )}, but its manifest is ${manifest.name}@${manifest.version}.`,
      );
    }
  }
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function copyReleaseAssets({ archives, output }) {
  mkdirSync(output, { recursive: true });
  const checksumPath = join(output, "SHA256SUMS");
  const targets = [...archives.map((archive) => join(output, basename(archive))), checksumPath];
  const existing = targets.filter(existsSync);
  if (existing.length > 0) {
    throw new Error(`Refusing to overwrite existing release asset(s): ${existing.join(", ")}`);
  }

  for (const archive of archives) {
    copyFileSync(archive, join(output, basename(archive)), fsConstants.COPYFILE_EXCL);
  }
  const checksums = archives
    .map((archive) => ({ filename: basename(archive), digest: sha256(archive) }))
    .sort((left, right) => compareStrings(left.filename, right.filename));
  writeFileSync(checksumPath, `${checksums.map(({ digest, filename }) => `${digest}  ${filename}`).join("\n")}\n`, {
    flag: "wx",
  });
  for (const { digest, filename } of checksums) {
    if (sha256(join(output, filename)) !== digest) throw new Error(`Copied release asset failed SHA-256: ${filename}`);
  }
  return checksums;
}

function ensureBuiltPackages(repositoryRoot) {
  for (const definition of packageDefinitions) {
    const packageRoot = join(repositoryRoot, definition.sourceDirectory);
    const sourceManifest = readJson(join(packageRoot, "package.json"));
    if (sourceManifest.version !== baseVersion) {
      throw new Error(
        `${definition.name} source version must be ${baseVersion}; received ${String(sourceManifest.version)}.`,
      );
    }
    for (const relativePath of definition.requiredFiles) {
      assertFile(join(packageRoot, relativePath), `built ${definition.name} file ${relativePath}`);
    }
  }
}

export function packageForkRelease(options) {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  ensureBuiltPackages(repositoryRoot);

  const temporaryRoot = mkdtempSync(join(tmpdir(), "mud-fork-release-"));
  try {
    const rawRoot = join(temporaryRoot, "raw");
    const stagedRoot = join(temporaryRoot, "staged");
    const repackedRoot = join(temporaryRoot, "repacked");
    const verificationRoot = join(temporaryRoot, "verified");
    const worldAssetUrl = worldReleaseAssetUrl(options);
    const archives = [];

    for (const definition of packageDefinitions) {
      const rawArchive = packDirectory(join(repositoryRoot, definition.sourceDirectory), rawRoot, definition.name);
      const packageRoot = extractArchive(rawArchive, join(stagedRoot, definition.name.replaceAll("/", "-")));
      const manifestPath = join(packageRoot, "package.json");
      const manifest = stageManifest({
        manifest: readJson(manifestPath),
        packageName: definition.name,
        version: options.version,
        worldAssetUrl,
      });
      writeJson(manifestPath, manifest);

      const archive = packDirectory(packageRoot, repackedRoot, definition.name);
      const expectedFilename = packageTarballName(definition.name, options.version);
      if (basename(archive) !== expectedFilename) {
        throw new Error(`Expected ${definition.name} asset ${expectedFilename}, received ${basename(archive)}.`);
      }
      validateArchive({
        archive,
        definition,
        version: options.version,
        worldAssetUrl,
        verificationRoot,
      });
      archives.push(archive);
    }

    const checksums = copyReleaseAssets({ archives, output: options.output });
    return { archives: archives.map((archive) => join(options.output, basename(archive))), checksums, worldAssetUrl };
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage());
    return;
  }
  const result = packageForkRelease(options);
  process.stdout.write(`World dependency URL: ${result.worldAssetUrl}\n`);
  for (const { digest, filename } of result.checksums) process.stdout.write(`${digest}  ${filename}\n`);
  process.stdout.write(`Wrote ${result.archives.length} packages and SHA256SUMS to ${options.output}\n`);
}

const invokedAsScript = process.argv[1] != null && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedAsScript) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`Fork release packaging failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
