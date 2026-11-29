/**
 * Browser entry for the studio benchmark: mounts the real rail + agent dock into
 * a DOM and replays the studio's update pattern (streamed appends and periodic
 * snapshot churn) so *incremental* render cost is what gets measured.
 *
 * Bundled by `run.ts` and executed inside Chromium; exposes `window.__studioBench`.
 */
import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { AgentDock, type LocalAgentMessage } from "../../apps/web/src/components/AgentDock.js";
import { ProjectRail } from "../../apps/web/src/components/ProjectRail.js";
import { buildStudioFixture, type StudioFixture, type StudioFixtureOptions } from "./fixture.js";

const noop = (): void => {};

type RailProps = React.ComponentProps<typeof ProjectRail>;
type AgentProps = React.ComponentProps<typeof AgentDock>;

interface BenchOptions {
  fixture: Partial<StudioFixtureOptions>;
  steps: number;
  warmup: number;
  /** Every N steps the daemon pushes a new snapshot whose job array is rebuilt. */
  snapshotChurnEvery: number;
  /** Every N steps one more assistant message arrives. */
  messageAppendEvery: number;
}

interface BenchResult {
  mountMs: number;
  updates: number[];
  guard: {
    assetCards: number;
    jobCards: number;
    messageRows: number;
    hasLatestMessage: boolean;
    hasOldestSettled: boolean;
    hasNewestSettled: boolean;
    latestMessage: string;
  };
}

function railProps(fx: StudioFixture): RailProps {
  return {
    width: 268,
    focused: true,
    onFocus: noop,
    connected: true,
    status: "已连接",
    projects: fx.railProjects,
    snapshot: fx.snapshot,
    newTitle: "",
    onNewTitleChange: noop,
    onCreateProject: noop,
    onSelectProject: noop,
    selectedAssetId: fx.snapshot.assets[0]!.assetId,
    onSelectAsset: noop,
    assetMetadataMap: fx.metadata,
    uploading: false,
    uploadProgress: "",
    onUploadFile: noop,
    onAnalyzeCuts: noop,
    onAnalyzeWaveform: noop,
    analyzingMedia: false,
  };
}

function agentProps(
  fx: StudioFixture,
  queue: AgentProps["queue"],
  snapshot: AgentProps["snapshot"],
  runEvents: AgentProps["runEvents"],
  messages: LocalAgentMessage[],
): AgentProps {
  return {
    width: 380,
    focused: false,
    onFocus: noop,
    tab: "stream",
    onTabChange: noop,
    client: null,
    snapshot,
    selectedAsset: fx.snapshot.assets[0],
    startSec: "0",
    durSec: "2",
    queue,
    onDecideApproval: noop,
    onRevokeApproval: noop,
    onCancelJob: noop,
    onRetryJob: noop,
    onSaveJobArtifact: noop,
    onDownloadJobArtifact: noop,
    onInspectQa: noop,
    messages,
    runId: "run-bench",
    runState: "running",
    runStartedAt: 1_700_000_000_000,
    runEvents,
    runQuestions: [],
    onAnswerQuestion: noop,
    onStopRun: noop,
    onSteerRun: noop,
    queuedMessages: [],
    onQueueFollowUp: noop,
    onSendQueuedNow: noop,
    onRemoveQueued: noop,
    onSendComposer: noop,
    policies: null,
    onSavePolicy: async () => {},
    onRemovePolicy: async () => {},
    onToggleCloudModels: async () => {},
  };
}

// Mirrors the approval-queue filter in App.tsx (objectEdits cross-check).
function approvalQueue(fx: StudioFixture): AgentProps["queue"] {
  return fx.snapshot.approvals.filter(
    (a) =>
      !fx.objectEdits.some(
        (wf) =>
          wf.maskApprovalId !== undefined &&
          (wf.maskApprovalId === a.approvalId ||
            a.requiredInputs.some(
              (input) => input.type === "anchor_approval" && input.id === wf.maskApprovalId,
            )),
      ),
  );
}

function run(options: BenchOptions): BenchResult {
  const fx = buildStudioFixture(options.fixture);
  const queue = approvalQueue(fx);
  const baseRail = railProps(fx);
  const container = document.getElementById("root")!;
  const root: Root = createRoot(container);

  const mountStart = performance.now();
  flushSync(() => {
    root.render(
      React.createElement(Studio, {
        rail: baseRail,
        agent: agentProps(fx, queue, fx.snapshot, [], fx.messages.slice(0, 60)),
      }),
    );
  });
  const mountMs = performance.now() - mountStart;

  const updates: number[] = [];
  const churnedJob = fx.snapshot.jobs[7]!;
  let snapshot: AgentProps["snapshot"] = fx.snapshot;
  let messages = fx.messages.slice(0, Math.max(1, fx.messages.length - 10));
  let eventCount = Math.max(1, fx.events.length - options.steps);
  for (let step = 1; step <= options.steps; step += 1) {
    eventCount = Math.min(fx.events.length, eventCount + 1);
    if (step % options.messageAppendEvery === 0) messages = fx.messages.slice(0, messages.length + 1);
    if (step % options.snapshotChurnEvery === 0) {
      snapshot = {
        ...fx.snapshot,
        revision: String(step),
        jobs: fx.snapshot.jobs.map((j) =>
          j.jobId === churnedJob.jobId ? { ...j, revision: String(step) } : j,
        ),
      };
    }
    const nextAgent = agentProps(fx, queue, snapshot, fx.events.slice(0, eventCount), messages);
    const start = performance.now();
    flushSync(() => root.render(React.createElement(Studio, { rail: baseRail, agent: nextAgent })));
    updates.push(performance.now() - start);
  }

  const latestMessage = messages[messages.length - 1]!.text;
  const rendered = fx.events.slice(0, eventCount);
  const settled = rendered.filter((e) => e.type === "run.settled");
  const text = container.textContent ?? "";
  const guard: BenchResult["guard"] = {
    assetCards: container.querySelectorAll(".ave-asset-card").length,
    jobCards: container.querySelectorAll(".ave-stream-card.job").length,
    messageRows: container.querySelectorAll(".ave-stream-card.assistant, .ave-stream-card.user, .ave-stream-card.system").length,
    hasLatestMessage: text.includes(latestMessage),
    hasOldestSettled: settled.length > 0 && text.includes(`#${settled[0]!.seq}`),
    hasNewestSettled: settled.length > 0 && text.includes(`#${settled[settled.length - 1]!.seq}`),
    latestMessage,
  };
  root.unmount();
  return { mountMs, updates, guard };
}

function Studio({ rail, agent }: { rail: RailProps; agent: AgentProps }) {
  return React.createElement(
    "div",
    { className: "ave-studio" },
    React.createElement(ProjectRail, rail),
    React.createElement(AgentDock, agent),
  );
}

declare global {
  interface Window {
    __studioBench: { run: (options: BenchOptions) => BenchResult };
  }
}

window.__studioBench = { run };
