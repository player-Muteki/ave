import {
  StartPlanningRunInputSchema,
  DesktopWorkspaceProjectInputSchema,
  ProjectRequestSchema,
  describeEditorError,
} from "@ave/contracts";
import { randomUUID } from "node:crypto";
import { AveDaemon } from "./daemon.js";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "gc") {
    const dryRun = argv.includes("--dry-run");
    const homeIdx = argv.indexOf("--ave-home");
    const aveHome = homeIdx >= 0 && argv[homeIdx + 1] ? argv[homeIdx + 1] : process.env.AVE_HOME;
    const daemon = await AveDaemon.create({ aveHome, casGcIntervalMs: 0 });
    try {
      const result = await daemon.runCasGarbageCollection({ dryRun });
      process.stdout.write(
        `${JSON.stringify({
          ok: true,
          dryRun,
          referencedBlobs: result.referencedBlobs,
          removedBlobs: result.removedBlobs,
          reclaimedBytes: result.reclaimedBytes.toString(),
          removedTempFiles: result.removedTempFiles,
        })}
`,
      );
    } finally {
      daemon.store.close();
    }
    return;
  }

  const daemon = await AveDaemon.create({
    aveHome: process.env.AVE_HOME,
    desktopWorkspaceMode: process.env.AVE_DESKTOP_WORKSPACE === "1",
    host: process.env.AVE_HOST ?? "127.0.0.1",
    port: process.env.AVE_PORT ? Number(process.env.AVE_PORT) : 0,
    ownerToken: process.env.AVE_OWNER_TOKEN,
  });

  const addr = await daemon.start();
  process.stdout.write(
    `${JSON.stringify({
      ready: true,
      aveHome: addr.aveHome,
      wsUrl: addr.wsUrl,
      healthUrl: addr.healthUrl,
      port: addr.port,
    })}\n`,
  );

  if (process.send) {
    const waiting = new Map<string, (token?: string) => void>();
    process.on("disconnect", () => {
      void daemon.stop().finally(() => process.exit(0));
    });
    process.on(
      "message",
      async (msg: {
        kind?: string;
        id?: string;
        input?: unknown;
        token?: string;
      }) => {
        if (msg?.kind === "desktop-logout") {
          for (const finish of waiting.values()) finish();
          await daemon.planner.stopDesktopRuns();
          return;
        }
        if (!msg || typeof msg.id !== "string") return;
        if (msg.kind === "credential") {
          waiting.get(msg.id)?.(msg.token);
          return;
        }
        if (
          msg.kind === "desktop-workspace-create" ||
          msg.kind === "desktop-workspace-directory"
        ) {
          try {
            let result: unknown;
            if (msg.kind === "desktop-workspace-create") {
              const input = DesktopWorkspaceProjectInputSchema.parse(msg.input);
              // Resolve and validate the native-picked directory before creating a project.
              const { realpath, stat } = await import("node:fs/promises");
              const directory = await realpath(input.directory);
              if (!(await stat(directory)).isDirectory())
                throw new Error("请选择工作文件夹");
              const project = daemon.store.projects.createProject({
                requestId: input.requestId,
                title: input.title,
                automaticExecution: true,
                principal: daemon.ownerPrincipal(),
              });
              const previous = daemon.store.projects.workspace(
                project.projectId,
              )?.directory;
              if (previous && previous !== directory)
                throw new Error("该项目已经绑定其他工作文件夹");
              await daemon.workspaces.prepareProject(
                project.projectId,
                daemon.ownerPrincipal(),
                directory,
              );
              result = daemon.store.projects.getProjectSnapshot(
                project.projectId,
                daemon.ownerPrincipal(),
              );
            } else {
              const { projectId } = ProjectRequestSchema.parse(msg.input);
              daemon.store.devices.authorizeProject(
                projectId,
                daemon.ownerPrincipal(),
                "owner",
              );
              result =
                daemon.store.projects.workspace(projectId)?.directory ?? null;
            }
            process.send?.({
              kind: "desktop-workspace-result",
              id: msg.id,
              result,
            });
          } catch (error) {
            process.send?.({
              kind: "desktop-workspace-result",
              id: msg.id,
              error: describeEditorError(error).sanitizedDetail,
            });
          }
          return;
        }
        if (msg.kind !== "desktop-start") return;
        const id = msg.id;
        try {
          const input = StartPlanningRunInputSchema.parse(msg.input);
          if (input.model?.provider !== "chatgpt")
            throw new Error("Unknown desktop provider");
          const result = await daemon.planner.startRun(
            input,
            daemon.ownerPrincipal(),
            () =>
              new Promise((resolve, reject) => {
                const exchange = randomUUID();
                const finish = (token?: string) => {
                  clearTimeout(timer);
                  waiting.delete(exchange);
                  if (token) resolve(token);
                  else reject(new Error("ChatGPT 授权不可用"));
                };
                const timer = setTimeout(finish, 30000);
                waiting.set(exchange, finish);
                process.send?.({ kind: "need-credential", id, exchange });
              }),
          );
          process.send?.({ kind: "desktop-result", id, result });
        } catch (err) {
          process.send?.({
            kind: "desktop-result",
            id,
            error: describeEditorError(err).sanitizedDetail,
          });
        }
      },
    );
  }

  const shutdown = async () => {
    await daemon.stop();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

void main();
