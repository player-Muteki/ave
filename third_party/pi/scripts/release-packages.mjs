import { readFileSync } from "node:fs";
import { join } from "node:path";

export function getPublicWorkspacePackages(root = "packages", sourcePath) {
  const source = JSON.parse(readFileSync(sourcePath ?? join(root, "..", "source.json"), "utf8"));
  return source.packages.map(pkg => {
    const directory = join(root, "..", pkg.directory);
    const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    if (manifest.name !== pkg.name || manifest.private !== true)
      throw new Error(`Invalid vendored package manifest: ${directory}`);
    return { directory, name: manifest.name, version: manifest.version };
  });
}
