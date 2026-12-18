import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const source = (pkg, file = "index.ts") =>
  fileURLToPath(new URL(`./packages/${pkg}/src/${file}`, import.meta.url));

export const workspaceSourcePaths = {
  telemetryIndex: source("telemetry"),
  telemetryTesting: source("telemetry", "testing.ts"),
  mcpIndex: source("mcp"),
  mcpConfigSchema: source("mcp", "config-schema.ts"),
  mcpOAuth: source("mcp", "oauth/index.ts"),
  mcpTesting: source("mcp", "testing/index.ts"),
  aiIndex: source("ai"),
  aiCompat: source("ai", "compat.ts"),
  aiModels: source("ai", "models.ts"),
  aiOAuth: source("ai", "oauth.ts"),
  aiApi: source("ai", "api"),
  aiProviders: source("ai", "providers"),
  aiUtils: source("ai", "utils"),
  agentIndex: source("agent"),
  codemodeIndex: source("codemode"),
  codemodeDeclarations: source("codemode", "declarations.ts"),
  codemodeDiscovery: source("codemode", "discovery.ts"),
  codemodeSource: source("codemode", "source.ts"),
  codingAgentIndex: source("coding-agent"),
  tuiIndex: source("tui"),
} as const;

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@earendil-works\/pi-telemetry$/, replacement: workspaceSourcePaths.telemetryIndex },
      { find: /^@earendil-works\/pi-telemetry\/testing$/, replacement: workspaceSourcePaths.telemetryTesting },
      { find: /^@earendil-works\/pi-mcp$/, replacement: workspaceSourcePaths.mcpIndex },
      { find: /^@earendil-works\/pi-mcp\/config-schema$/, replacement: workspaceSourcePaths.mcpConfigSchema },
      { find: /^@earendil-works\/pi-mcp\/oauth$/, replacement: workspaceSourcePaths.mcpOAuth },
      { find: /^@earendil-works\/pi-mcp\/testing$/, replacement: workspaceSourcePaths.mcpTesting },
      { find: /^@earendil-works\/pi-ai$/, replacement: workspaceSourcePaths.aiIndex },
      { find: /^@earendil-works\/pi-ai\/compat$/, replacement: workspaceSourcePaths.aiCompat },
      { find: /^@earendil-works\/pi-ai\/models$/, replacement: workspaceSourcePaths.aiModels },
      { find: /^@earendil-works\/pi-ai\/oauth$/, replacement: workspaceSourcePaths.aiOAuth },
      {
        find: /^@earendil-works\/pi-ai\/utils\/(.+)$/,
        replacement: `${workspaceSourcePaths.aiUtils}/$1.ts`,
      },
      {
        find: /^@earendil-works\/pi-ai\/api\/(.+)$/,
        replacement: `${workspaceSourcePaths.aiApi}/$1.ts`,
      },
      {
        find: /^@earendil-works\/pi-ai\/providers\/(.+)$/,
        replacement: `${workspaceSourcePaths.aiProviders}/$1.ts`,
      },
      { find: /^@earendil-works\/pi-agent-core$/, replacement: workspaceSourcePaths.agentIndex },
      { find: /^@earendil-works\/pi-codemode$/, replacement: workspaceSourcePaths.codemodeIndex },
      { find: /^@earendil-works\/pi-codemode\/declarations$/, replacement: workspaceSourcePaths.codemodeDeclarations },
      { find: /^@earendil-works\/pi-codemode\/discovery$/, replacement: workspaceSourcePaths.codemodeDiscovery },
      { find: /^@earendil-works\/pi-codemode\/source$/, replacement: workspaceSourcePaths.codemodeSource },
      { find: /^@earendil-works\/pi-tui$/, replacement: workspaceSourcePaths.tuiIndex },
    ],
  },
});
