import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const version = process.argv[2];
if (!/^\d+\.\d+\.\d+-ave\.[1-9]\d*$/.test(version ?? ""))
  throw new Error("Usage: npm run pi:version -- <major.minor.patch-ave.N>");

const sourcePath = join(root, "third_party/pi/source.json");
const source = JSON.parse(readFileSync(sourcePath, "utf8"));
const names = new Set(source.packages.map(pkg => pkg.name));
const updates = new Map();
const update = (path, value) => updates.set(path, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);

const sourceText = readFileSync(sourcePath, "utf8");
const updatedSourceText = sourceText.replace(
  /("packageVersion"\s*:\s*")[^"]+(")/,
  `$1${version}$2`,
);
if (updatedSourceText === sourceText) throw new Error("Unable to update source.json packageVersion");
update(sourcePath, updatedSourceText);
for (const entry of source.packages) {
  const path = join(root, "third_party/pi", entry.directory, "package.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  if (manifest.name !== entry.name) throw new Error(`Package name mismatch: ${path}`);
  manifest.version = version;
  for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    for (const name of Object.keys(manifest[section] ?? {})) {
      if (names.has(name)) manifest[section][name] = version;
    }
  }
  update(path, `${JSON.stringify(manifest, null, "\t")}\n`);
}
const daemonPath = join(root, "services/daemon/package.json");
const daemon = JSON.parse(readFileSync(daemonPath, "utf8"));
for (const name of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai"]) daemon.dependencies[name] = version;
update(daemonPath, daemon);
const versionPath = join(root, "third_party/pi/packages/ai/src/utils/version.ts");
const versionSource = readFileSync(versionPath, "utf8");
const updatedVersionSource = versionSource.replace(
  /(export const PI_AI_VERSION = ")[^"]+(";)/,
  `$1${version}$2`,
);
if (updatedVersionSource === versionSource) throw new Error("Unable to update PI_AI_VERSION");
update(versionPath, updatedVersionSource);

const lockPath = join(root, "package-lock.json");
const previous = new Map([...updates.keys(), lockPath].map(path => [path, readFileSync(path)]));
try {
  for (const [path, contents] of updates) writeFileSync(path, contents);
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(npm, ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: root, stdio: "inherit", timeout: 900_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("npm lockfile update failed");
} catch (error) {
  for (const [path, contents] of previous) writeFileSync(path, contents);
  throw error;
}
console.log(`Pi packages and npm lockfile updated to ${version}`);
