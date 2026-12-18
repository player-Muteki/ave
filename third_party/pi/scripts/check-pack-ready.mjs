import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = JSON.parse(readFileSync(join(root, "source.json"), "utf8"));
const manifest = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8"));
const entry = source.packages.find(pkg => pkg.name === manifest.name);
const fail = message => { throw new Error(`${manifest.name}: ${message}`); };

if (!entry) fail("package is not listed in source.json");
if (manifest.private !== true) fail("package must be private");
if (manifest.version !== source.packageVersion) fail("version differs from source.json");
if (!existsSync(join(process.cwd(), "LICENSE"))) fail("LICENSE is missing");
if (!existsSync(join(process.cwd(), "dist"))) fail("dist is missing; run npm run build:pi");
for (const field of ["main", "types"]) {
  if (manifest[field] && !existsSync(join(process.cwd(), manifest[field]))) fail(`${field} target is missing`);
}
for (const target of Object.values(manifest.bin ?? {})) {
  if (!existsSync(join(process.cwd(), target))) fail(`bin target ${target} is missing`);
}
for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
  for (const [name, version] of Object.entries(manifest[section] ?? {})) {
    if (source.packages.some(pkg => pkg.name === name) && version !== source.packageVersion)
      fail(`${name} has wrong ${section} version ${version}`);
  }
}
if (manifest.name === "@earendil-works/pi-ai" &&
    !existsSync(join(process.cwd(), "dist/providers/data/.manifest.json")))
  fail("compiled provider model data is missing");
if (manifest.name === "@earendil-works/pi-coding-agent" &&
    !existsSync(join(process.cwd(), "dist/bundle/cli.js")))
  fail("coding-agent bundle is missing");
if (lstatSync(join(process.cwd(), "dist")).isSymbolicLink()) fail("dist must not be a symlink");
if (manifest.name === "@earendil-works/pi-tui") {
  const platform = { darwin: "darwin", linux: "linux", win32: "win32" }[process.platform];
  const arch = { x64: "x64", arm64: "arm64" }[process.arch];
  if (!platform || !arch) fail("unsupported native platform");
  const suffix = platform === "linux" ? "-x11" : "";
  const helper = join(process.cwd(), "native", platform, "prebuilds", `${platform}-${arch}`,
    `${platform}-platform${suffix}.node`);
  if (!existsSync(helper)) fail(`native helper is missing: ${helper}; run the platform build`);
  if (lstatSync(helper).isSymbolicLink()) fail("native helper must not be a symlink");
}
