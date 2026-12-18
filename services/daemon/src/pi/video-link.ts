import { isStill, isVideoDelivery, pendingVideoDelivery, type ChatMessage, type Job } from "@ave/contracts";
import type { ToolContext } from "./tools.js";

export type VideoLink = Pick<ChatMessage, "preview" | "sourceVideo">;
type Selection = { action: string; target?: string; id?: string; offset?: number };

function playable(job: Job) {
  if (job.input.kind === "export") return isVideoDelivery(job) || pendingVideoDelivery(job);
  return job.input.kind === "preview" && !job.input.range &&
    (job.status === "running" || job.status === "queued" ||
      (job.status === "succeeded" && job.result?.qa && !job.result.qa.still));
}

function describe(job: Job) {
  return { id:job.id, kind:job.input.kind, version:job.version, status:job.status, createdAt:job.createdAt,
    range:job.input.kind === "export" ? job.input.options.range : undefined,
    frames:job.result?.qa?.decodedFrames, duration:job.result?.qa?.duration };
}

export async function sendVideo(ctx: ToolContext, input: Selection, signal?: AbortSignal) {
  const {project:p,studio,turn} = ctx;
  const {action,target="latest",id,offset=0} = input;
  const eligible = (job: Job) => job.project === p.id && job.branch === turn.branch && playable(job) &&
    !(job.revision === p.revision && p.captionCount && job.input.kind === "preview" && !job.input.burnCaptions);
  const sources = p.assets.filter(a => a.info.video && !isStill(a));
  if (action === "list") {
    const jobs = studio.jobs(p.id,offset);
    return { version:p.version, videos:jobs.filter(eligible).map(describe),
      sources:sources.slice(offset,offset+100).map(a => ({id:a.id,name:a.name})),
      nextOffset:jobs.length === 100 || sources.length > offset+100 ? offset+100 : null };
  }
  if (action !== "send") return {error:"Use list or send."};
  signal?.throwIfAborted();
  if (target === "source") {
    const asset = id ? sources.find(a => a.id === id) : sources.length === 1 ? sources[0] : undefined;
    if (!asset) return {error:"Choose a video asset ID from list."};
    ctx.attachVideo({sourceVideo:{asset:asset.id, revision:p.revision, name:asset.name}});
    return {attached:true, kind:"source", name:asset.name};
  }

  let selected: Job | undefined;
  if (id || target === "job") {
    if (!id) return {error:"Choose a job ID from list."};
    try { selected = studio.job(id); } catch { return {error:"Video unavailable in this conversation."}; }
    if (!eligible(selected) || (target === "export" && selected.input.kind !== "export") ||
      (target === "preview" && selected.input.kind !== "preview"))
      return {error:"Video unavailable in this conversation."};
  } else if (target === "current") {
    if (!p.timeline.frames || ctx.needsReview) return {error:"No current timeline ready for preview."};
    selected = await studio.preview(p.id,p.version);
    if (selected.revision !== p.revision || !playable(selected)) return {error:"Preview unavailable."};
  } else {
    for (let page=0; ; page+=100) {
      const jobs=studio.jobs(p.id,page);
      selected=jobs.find(j => eligible(j) && (target === "latest" || j.input.kind === target));
      if (selected || jobs.length < 100) break;
    }
  }
  if (!selected) return {error:"No matching video. List sources or use current for the current timeline."};
  signal?.throwIfAborted();
  ctx.attachVideo({preview:{job:selected.id,version:selected.version,revision:selected.revision,
    delivery:selected.input.kind === "export" ? true : undefined}});
  return {attached:true, ...describe(selected), scope:"AVE chat only"};
}
