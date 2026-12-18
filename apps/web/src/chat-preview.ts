import type { ChatMessage, Job, Project, Review } from "@ave/contracts";

export type PreviewRef = { delivery?: true; job?: string; version: number; revision: string };

// Older conversations predate persisted preview references. Match them only
// through a passed review on that turn, never by filename or job recency.
export function previousPreviews(project: Project, messages: ChatMessage[], reviews: Review[], jobs: Job[]) {
  const results = new Map<string, PreviewRef>();
  const seen = new Set<string>();
  const passed = new Map<string, Review>();
  for (const review of reviews) {
    if (review.project !== project.id || review.branch !== project.activeBranch) continue;
    if ((passed.get(review.turn)?.round ?? 0) < review.round) passed.set(review.turn, review);
  }
  for (const item of [...messages].reverse()) {
    if (item.kind !== "assistant" || seen.has(item.turn)) continue;
    seen.add(item.turn);
    const review = passed.get(item.turn);
    if (item.preview || item.status !== "succeeded" || review?.verdict !== "pass" || review.at > item.at) continue;
    const job = jobs.find(j => j.project === project.id && j.revision === review.revision &&
      j.input.kind === "preview" && !j.input.range && j.status === "succeeded" && j.result?.qa &&
      (project.revision !== j.revision || !project.captionCount || j.input.burnCaptions));
    if (job) results.set(item.id, {job: job.id, revision: job.revision, version: job.version});
    else if (project.revision === review.revision)
      results.set(item.id, {revision: project.revision, version: project.version});
  }
  return results;
}
