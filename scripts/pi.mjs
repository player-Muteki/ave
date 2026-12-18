import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { produceArtifactSet, readArtifactSet } from "../third_party/pi/scripts/package-artifacts.mjs";
import { installConsumer, smokeTestNpmConsumer } from "../third_party/pi/scripts/local-package-install.mjs";
import { smokeTestCodingAgent } from "../third_party/pi/scripts/coding-agent-smoke.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const piRoot = join(root, "third_party/pi");
const source = JSON.parse(readFileSync(join(piRoot, "source.json"), "utf8"));
const [command = "build", ...args] = process.argv.slice(2);
const skipBuild = args.includes("--skip-build");

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd: root, stdio: "inherit", timeout: options.timeout ?? 1_800_000,
    env: { ...process.env, PI_OFFLINE: "1", NODE_USE_ENV_PROXY: "0" }, ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !options.allowFailure)
    throw new Error(`${command} ${commandArgs.join(" ")} failed`);
  return result;
}

function npm(args, options = {}) {
  return run(process.platform === "win32" ? "npm.cmd" : "npm", args, options);
}

function build() {
  for (const pkg of source.packages) npm(["run", "clean", "--workspace", pkg.name]);
  for (const pkg of source.packages) npm(["run", pkg.build, "--workspace", pkg.name]);
  const native = { darwin: "build:native:darwin", linux: "build:native:linux", win32: "build:native:win32" }[process.platform];
  if (native) npm(["run", native, "--workspace=@earendil-works/pi-tui"]);
}

function test() {
  if (!skipBuild) build();
  const isolatedHome = mkdtempSync(join(tmpdir(), "ave-pi-test-home-"));
  const failures = [];
  try {
    for (const pkg of source.packages) {
      const args = ["test", "--workspace", pkg.name];
      if (pkg.name !== "@earendil-works/pi-tui")
        args.push("--", "--maxWorkers=1", "--no-file-parallelism");
      const result = npm(args, { env: { ...process.env, HOME: isolatedHome, USERPROFILE: isolatedHome,
        PI_OFFLINE: "1", NODE_USE_ENV_PROXY: "0" }, allowFailure: true });
      if (result.status !== 0) failures.push(pkg.name);
    }
  } finally {
    rmSync(isolatedHome, { recursive: true, force: true });
  }
  if (failures.length) throw new Error(`Pi test packages failed: ${failures.join(", ")}`);
}

function verify(artifactSet) {
  const temporary = mkdtempSync(join(realpathSync(tmpdir()), "ave-pi-artifacts-"));
  try {
    const consumer = join(temporary, "consumer");
    installConsumer({ artifactSet, directory: consumer, packageNames: source.packages.map(pkg => pkg.name) });
    for (const pkg of artifactSet.packages) smokeTestNpmConsumer({ artifactSet, directory: consumer, packageName: pkg.name });
    smokeTestCodingAgent(consumer);
    if (!existsSync(join(consumer, "node_modules/@earendil-works/pi-ai/dist/providers/data/.manifest.json")))
      throw new Error("Installed pi-ai model data is missing");
    const platform = { darwin: "darwin", linux: "linux", win32: "win32" }[process.platform];
    const arch = { x64: "x64", arm64: "arm64" }[process.arch];
    const suffix = platform === "linux" ? "-x11" : "";
    const helper = join(consumer, "node_modules/@earendil-works/pi-tui/native", platform, "prebuilds",
      `${platform}-${arch}`, `${platform}-platform${suffix}.node`);
    if (!platform || !arch || !existsSync(helper)) throw new Error(`Installed native helper is missing: ${helper}`);
    console.log(`Verified ${artifactSet.packages.length} local Pi packages in ${consumer}`);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

if (command === "build") build();
else if (command === "test") test();
else if (command === "pack") {
  if (!skipBuild) build();
  const artifactSet = produceArtifactSet({
    repoRoot: piRoot,
    outDir: join(root, ".artifacts/pi"),
    build: false,
    force: true,
    source: { baseline: source.upstream, packageVersion: source.packageVersion },
  });
  verify(artifactSet);
  console.log(`Pi artifact manifest: ${artifactSet.manifestPath}`);
} else if (command === "verify") {
  verify(readArtifactSet(join(root, ".artifacts/pi/manifest.json")));
} else {
  throw new Error(`Usage: node scripts/pi.mjs build|test|pack|verify [--skip-build]`);
}
