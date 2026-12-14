const { getDefaultConfig } = require("expo/metro-config");
const path = require("node:path");
const fs = require("node:fs");

const config = getDefaultConfig(__dirname);
const root = path.resolve(__dirname, "../..");
const excluded = ["paseo", "pi", "filmcraft", "vendor", "references", ".tools", ".git"];
const nativePath = file => file.replace(/[.*+?^\x24{}()|[\]\\]/g, "\\$&");
const skip = new RegExp("^" + nativePath(root + path.sep) + "(?:" + excluded.map(nativePath).join("|") + ")(?:[/\\\\]|$)");
const existing = config.resolver.blockList;
config.resolver.blockList = [skip, ...[].concat(existing || [])];

// The SDK targets NodeNext and uses .js specifiers even in the TypeScript sources.
const local = ["apps/mobile/src", "packages/contracts/src", "packages/protocol/src", "packages/client-sdk/src"]
  .map(folder => path.resolve(root, folder) + path.sep);
const fallback = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, name, platform) => {
  if (name.startsWith(".") && name.endsWith(".js") && local.some(dir => context.originModulePath.startsWith(dir))) {
    const base = path.resolve(path.dirname(context.originModulePath), name.slice(0, -3));
    for (const suffix of [".ts", ".tsx"]) {
      if (fs.existsSync(base + suffix)) return { type: "sourceFile", filePath: base + suffix };
    }
  }
  return (fallback || context.resolveRequest)(context, name, platform);
};
module.exports = config;
