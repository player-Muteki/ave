/**
 * Driver for the AVE studio incremental-render benchmark.
 *
 * Bundles `page.tsx` with esbuild, executes it in headless Chromium (the real
 * surface: DOM + React commit), and replays the studio update pattern:
 * streamed agent events append every step, messages append periodically, and the
 * daemon pushes a rebuilt snapshot every `snapshotChurnEvery` steps.
 *
 * Emits `METRIC <name>=<value>` lines; exits non-zero when the DOM guards fail
 * (every fixture asset card, job card and the oldest/newest run markers must be
 * present, i.e. the measured render is complete).
 */
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const distDir = path.join(here, "dist");
const bundlePath = path.join(distDir, "studio-bench.js");

const num = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  return Math.floor(value);
};

const fixture = {
  assets: num("BENCH_ASSETS", 600),
  events: num("BENCH_EVENTS", 4000),
  jobs: num("BENCH_JOBS", 1500),
  approvals: num("BENCH_APPROVALS", 400),
  objectEdits: num("BENCH_OBJECT_EDITS", 8),
  scrubSamples: num("BENCH_SCRUB_SAMPLES", 600),
  cuts: num("BENCH_CUTS", 64),
  waveformBuckets: num("BENCH_WAVEFORM_BUCKETS", 1200),
  markers: num("BENCH_MARKERS", 20),
  messages: num("BENCH_MESSAGES", 300),
};
const steps = num("BENCH_STEPS", 40);
const warmup = num("BENCH_WARMUP", 5);
const snapshotChurnEvery = num("BENCH_SNAPSHOT_CHURN_EVERY", 8);
const messageAppendEvery = num("BENCH_MESSAGE_EVERY", 4);

interface ScrollProbe {
  found: boolean;
  overflows: boolean;
  lastCardHeight: number;
  lastCardVisible: boolean;
  lastCardClass: string;
  extent: number;
}

interface BenchResult {
  mountMs: number;
  mountMedianMs: number;
  liveMountMs: number;
  updates: number[];
  seekIndices: number[];
  appendIndices: number[];
  churnIndices: number[];
  guard: {
    assetCards: number;
    jobCards: number;
    messageRows: number;
    hasLatestMessage: boolean;
    hasOldestSettled: boolean;
    hasNewestSettled: boolean;
    hasJobTotalText: boolean;
    hasActionableJobs: boolean;
    approvalCards: number;
    suggestionItems: number;
    suggestionHidden: number;
    insertionWorked: boolean;
    probeDebug: string[];
    streamScroll: ScrollProbe;
    stickyFollow: { found: boolean; visible: boolean };
    extentBeforeWalk: number;
    streamCvTop: { withCv: string[]; withoutCv: string[]; same: boolean };
    streamCvBottom: { withCv: string[]; withoutCv: string[]; same: boolean };
    streamExtentAfterWalk: number;
    railScroll: ScrollProbe;
    railCardsAfterLoad: number;
    railCv: { withCv: string[]; withoutCv: string[]; same: boolean };
    railClicks: number;
    oldestMessageReachable: boolean;
    messageClicks: number;
    cutMarkers: number;
    waveformBars: number;
    expandedRows: number;
    fullJobCards: number;
    fullJobCardsInitial: number;
    jobsTabClicks: number;
    jobsTabMs: number;
    approvalsTabMs: number;
    fullApprovalCards: number;
    refreshedCutMarkers: number;
    refreshedWaveformBars: number;
    refreshedCutTarget: number;
    refreshedBarTarget: number;
    latestMessage: string;
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))));
  return sorted[idx]!;
}

async function main(): Promise<void> {
  await mkdir(distDir, { recursive: true });
  const result = await build({
    entryPoints: [path.join(here, "page.tsx")],
    outfile: bundlePath,
    bundle: true,
    format: "iife",
    platform: "browser",
    target: ["es2022"],
    conditions: ["ave-source", "import", "default"],
    jsx: "automatic",
    sourcemap: false,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (result.errors.length > 0) throw new Error(result.errors.map((e) => e.text).join("; "));

  const executablePath = process.env.AVE_TEST_CHROMIUM ?? [
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    chromium.executablePath(),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].find((p) => p && existsSync(p));
  const browser = await chromium.launch({ executablePath });
  let bench: BenchResult;
  const pageErrors: string[] = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));
    await page.goto(pathToFileURL(path.join(here, "index.html")).href);
    await page.addScriptTag({ path: bundlePath });
    bench = (await page.evaluate(
      ([opts, stepCount, warmupCount, churnEvery, messageEvery]) =>
        window.__studioBench.run({
          fixture: opts as never,
          steps: stepCount,
          warmup: warmupCount,
          snapshotChurnEvery: churnEvery,
          messageAppendEvery: messageEvery,
        }),
      [fixture, steps, warmup, snapshotChurnEvery, messageAppendEvery] as const,
    )) as BenchResult;
  } catch (error) {
    if (pageErrors.length) console.error(`page errors: ${pageErrors.join(" | ")}`);
    throw error;
  } finally {
    await browser.close();
  }

  if (pageErrors.length > 0) throw new Error(`page errors: ${pageErrors.join(" | ")}`);
  const { guard } = bench;
  if (guard.assetCards !== fixture.assets) {
    throw new Error(`rail rendered ${guard.assetCards} cards, expected ${fixture.assets}`);
  }
  if (guard.jobCards > fixture.jobs) {
    throw new Error(`stream rendered ${guard.jobCards} job cards, more than the ${fixture.jobs} jobs`);
  }
  if (guard.jobCards !== 0) throw new Error("unrelated historical jobs leaked into the current request");
  if (guard.fullJobCardsInitial < 1 || guard.fullJobCardsInitial > fixture.jobs) {
    throw new Error(`jobs tab first page rendered ${guard.fullJobCardsInitial} of ${fixture.jobs} jobs`);
  }
  if (guard.fullJobCards !== fixture.jobs) {
    throw new Error(
      `the jobs tab rendered ${guard.fullJobCards} cards, expected every one of ${fixture.jobs}`,
    );
  }
  if (!guard.insertionWorked) {
    throw new Error("clicking an autocomplete suggestion did not insert it into the composer");
  }
  if (guard.suggestionItems < 1) {
    throw new Error("typing @ produced no autocomplete suggestions");
  }
  if (guard.suggestionItems + guard.suggestionHidden !== fixture.assets) {
    throw new Error(
      `autocomplete showed ${guard.suggestionItems} + ${guard.suggestionHidden} hidden, ` +
        `expected the full ${fixture.assets} matches`,
    );
  }
  if (!guard.hasActionableJobs) {
    throw new Error("the full jobs history surfaced no actionable job state");
  }
  // The App-level filter drops approvals already consumed by an object-edit
  // workflow, so the tab must show every request except those.
  if (
    guard.fullApprovalCards < fixture.approvals - fixture.objectEdits ||
    guard.fullApprovalCards > fixture.approvals
  ) {
    throw new Error(
      `the approvals tab rendered ${guard.fullApprovalCards} cards, expected ` +
        `${fixture.approvals - fixture.objectEdits}..${fixture.approvals}`,
    );
  }
  if (guard.approvalCards !== 0) {
    throw new Error(`current request inherited ${guard.approvalCards} unrelated historical approvals`);
  }

  // content-visibility sanity in a real browser: a card scrolled into view must
  // be laid out (visible box) in both panels.
  // 40px floor: a skipped/stale card reports only its padding (20px), which is how
  // the first content-visibility attempt silently crushed the stream cards.
  if (!guard.railScroll.found || guard.railScroll.lastCardHeight < 40 || !guard.railScroll.lastCardVisible) {
    throw new Error(`rail scroll sanity failed: ${JSON.stringify(guard.railScroll)}`);
  }
  // Sticky-follow: after the last append the newest stream card must be in view
  // without anyone scrolling (this is what a content-visibility scroll-extent
  // under-estimate breaks).
  if (!guard.stickyFollow.found || !guard.stickyFollow.visible) {
    throw new Error(`sticky-bottom follow failed: ${JSON.stringify(guard.stickyFollow)}`);
  }
  if (guard.streamScroll.found && guard.streamScroll.lastCardHeight < 40) {
    throw new Error(`stream scroll sanity failed: ${JSON.stringify(guard.streamScroll)}`);
  }
  if (!guard.oldestMessageReachable) {
    throw new Error("the oldest mounted message is not reachable through 载入更早");
  }
  if (!guard.hasJobTotalText) {
    throw new Error("the stream header no longer reports the true job total");
  }
  if (guard.railCardsAfterLoad !== fixture.assets) {
    throw new Error(
      `the asset bin rendered ${guard.railCardsAfterLoad} cards after ${guard.railClicks} ` +
        `载入更多 clicks, expected every one of ${fixture.assets}`,
    );
  }
  if (guard.streamCvTop.withCv.length === 0 || guard.streamCvBottom.withCv.length === 0) {
    throw new Error("the content-visibility fidelity probe saw no visible stream cards");
  }
  for (const [where, probe] of [
    ["top", guard.streamCvTop],
    ["bottom", guard.streamCvBottom],
  ] as const) {
    if (!probe.same) {
      throw new Error(
        `content-visibility changed the visible stream cards at the ${where}: ` +
          `${JSON.stringify(probe.withCv)} vs ${JSON.stringify(probe.withoutCv)}`,
      );
    }
  }
  if (!guard.railCv.same) {
    throw new Error(
      `content-visibility changed the visible asset-card boxes: ` +
        `${JSON.stringify(guard.railCv.withCv)} vs ${JSON.stringify(guard.railCv.withoutCv)}`,
    );
  }
  if (guard.cutMarkers !== fixture.cuts) {
    throw new Error(`ruler rendered ${guard.cutMarkers} cut markers, expected ${fixture.cuts}`);
  }
  if (guard.waveformBars < fixture.waveformBuckets) {
    throw new Error(`waveform rendered ${guard.waveformBars} bars, expected >= ${fixture.waveformBuckets}`);
  }
  if (guard.expandedRows === 0) {
    throw new Error("expanding a tool group rendered no event rows (stale stream chunk)");
  }
  if (
    guard.refreshedCutMarkers !== guard.refreshedCutTarget ||
    guard.refreshedWaveformBars !== guard.refreshedBarTarget
  ) {
    throw new Error(
      `stale analysis payload: refreshed rulers rendered ${guard.refreshedCutMarkers} cuts / ` +
        `${guard.refreshedWaveformBars} bars, expected ${guard.refreshedCutTarget} / ` +
        `${guard.refreshedBarTarget}`,
    );
  }
  if (!guard.hasLatestMessage || !guard.hasOldestSettled || !guard.hasNewestSettled) {
    throw new Error(
      `agent stream guard failed: latestMessage=${guard.hasLatestMessage} ` +
        `oldestSettled=${guard.hasOldestSettled} newestSettled=${guard.hasNewestSettled}`,
    );
  }

  const measured = bench.updates.slice(warmup);
  if (measured.length === 0) throw new Error("no measured update steps");

  const line = (name: string, value: number): void => {
    console.log(`METRIC ${name}=${Number(value.toFixed(3))}`);
  };
  const pick = (indices: number[]): number[] =>
    indices.map((i) => bench.updates[i]!).filter((ms) => ms !== undefined);
  const typed = pick(bench.typeIndices.filter((i) => i >= warmup));
  if (typed.length === 0) throw new Error("no measured typing steps");
  line("type_ms", median(typed));
  line("type_p95_ms", percentile(typed, 95));
  const seek = pick(bench.seekIndices.filter((i) => i >= warmup));
  const append = pick(bench.appendIndices.filter((i) => i >= warmup));
  const churn = pick(bench.churnIndices.filter((i) => i >= warmup));
  if (seek.length === 0) throw new Error("no measured seek steps");
  line("seek_ms", median(seek));
  line("seek_p95_ms", percentile(seek, 95));
  line("append_ms", append.length > 0 ? median(append) : 0);
  line("churn_ms", churn.length > 0 ? median(churn) : 0);
  line("update_ms", median(measured));
  line("update_min_ms", Math.min(...measured));
  line("update_p95_ms", percentile(measured, 95));
  line("update_max_ms", Math.max(...measured));
  line("mount_ms", bench.mountMs);
  line("mount_median_ms", bench.mountMedianMs);
  line("mount_live_ms", bench.liveMountMs);
  line("fixture_assets", fixture.assets);
  line("fixture_jobs", fixture.jobs);
  line("fixture_events", fixture.events);
  line("fixture_approvals", fixture.approvals);
  line("guard_stream_job_cards", guard.jobCards);
  line("jobs_tab_ms", guard.jobsTabMs);
  line("guard_jobs_tab_first_page", guard.fullJobCardsInitial);
  line("guard_jobs_tab_load_clicks", guard.jobsTabClicks);
  line("approvals_tab_ms", guard.approvalsTabMs);
  line("guard_full_job_cards", guard.fullJobCards);
  line("guard_full_approval_cards", guard.fullApprovalCards);
  line("guard_rail_cards_after_load", guard.railCardsAfterLoad);
  line("guard_rail_load_clicks", guard.railClicks);
  line("guard_stream_cv_top_same", guard.streamCvTop.same ? 1 : 0);
  line("guard_stream_cv_top_cards", guard.streamCvTop.withCv.length);
  line("guard_stream_cv_bottom_same", guard.streamCvBottom.same ? 1 : 0);
  line("guard_stream_cv_bottom_cards", guard.streamCvBottom.withCv.length);
  line("guard_rail_cv_same_boxes", guard.railCv.same ? 1 : 0);
  line("guard_rail_cv_boxes", guard.railCv.withCv.length);
  console.log(`# rail cv with=${JSON.stringify(guard.railCv.withCv)} without=${JSON.stringify(guard.railCv.withoutCv)}`);
  console.log(`# stream cv top with=${JSON.stringify(guard.streamCvTop.withCv)} without=${JSON.stringify(guard.streamCvTop.withoutCv)}`);
  console.log(`# stream cv bottom with=${JSON.stringify(guard.streamCvBottom.withCv)} without=${JSON.stringify(guard.streamCvBottom.withoutCv)}`);
  line("guard_rail_last_card_height", guard.railScroll.lastCardHeight);
  line("guard_rail_extent_px", guard.railScroll.extent);
  line("guard_stream_extent_px", guard.streamScroll.extent);
  line("guard_stream_extent_after_walk", guard.streamExtentAfterWalk);
  line("guard_stream_extent_before_walk", guard.extentBeforeWalk);
  line("guard_stream_last_card_height", guard.streamScroll.lastCardHeight);
  line("guard_rail_overflows", guard.railScroll.overflows ? 1 : 0);
  line("guard_stream_overflows", guard.streamScroll.overflows ? 1 : 0);
  line("guard_suggestion_items", guard.suggestionItems);
  line("guard_suggestion_hidden", guard.suggestionHidden);
  line("guard_message_rows", guard.messageRows);
  line("guard_message_load_clicks", guard.messageClicks);
  line("guard_cut_markers", guard.cutMarkers);
  line("guard_waveform_bars", guard.waveformBars);
  line("guard_expanded_rows", guard.expandedRows);
  line("guard_refreshed_cuts", guard.refreshedCutMarkers);
  line("guard_refreshed_bars", guard.refreshedWaveformBars);
  console.log(
    `# workload assets=${fixture.assets} jobs=${fixture.jobs} events=${fixture.events} ` +
      `approvals=${fixture.approvals} steps=${steps} warmup=${warmup}`,
  );
}

await main();
