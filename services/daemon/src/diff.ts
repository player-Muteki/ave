import { ticksPerSecond, type Annotation, type Change, type Revision, type Timeline } from "@ave/contracts";
import { sha256Json } from "@ave/cas";
import { z } from "zod";

const span = z.looseObject({ id: z.int(), start: z.int(), duration: z.int() });
const track = z.object({ name: z.string(), transitions: z.array(span.extend({ effect: z.string() })) });
const sequence = z.object({
  audio: z.array(track), video: z.array(track),
  markers: z.array(span.extend({ name: z.string() })),
});
const captions = z.object({ tracks: z.array(z.looseObject({
  id: z.int(), label: z.string(), captions: z.array(z.looseObject({
    id: z.int(), text: z.string(), start: z.int(), end: z.int(),
  })),
})) });

export function annotations(current: Timeline, inspect: unknown, subtitles: unknown): Annotation[] {
  const { audio, video, markers } = sequence.parse(inspect);
  const { num, den } = current.fps;
  const frame = (tick: number) => Math.max(0, Math.round(tick / ticksPerSecond * num / den));
  const result: Annotation[] = [];
  for (const t of [...video, ...audio]) {
    for (const fx of t.transitions) result.push({
      key: "transition/" + fx.id, name: fx.effect, track: "转场 " + t.name, signature: sha256Json(fx),
      start: frame(fx.start), end: frame(fx.start + fx.duration),
    });
  }
  for (const m of markers) result.push({
    key: "marker/" + m.id, name: m.name || "未命名标记", track: "标记", signature: sha256Json(m),
    start: frame(m.start), end: frame(m.start + m.duration),
  });
  for (const { captions: items, ...settings } of captions.parse(subtitles).tracks) {
    const style = sha256Json(settings);
    for (const entry of items) result.push({
      key: "caption/" + entry.id, name: entry.text.slice(0, 240) || "空字幕",
      track: "字幕 " + settings.label, signature: sha256Json({ style, entry }),
      start: frame(entry.start), end: frame(entry.end),
    });
  }
  return result;
}

export function timelineChanges(parent: Revision, after: Timeline, elements: Annotation[], label: string): Change[] {
  const before = parent.timeline;
  const collect = (timeline: Timeline) => new Map(timeline.tracks.flatMap(t =>
    t.clips.map(c => [c.id, { clip: c, track: t }] as const)));
  const previous = collect(before);
  const current = collect(after);
  const changes: Change[] = [];
  for (const [id, { clip, track }] of current) {
    const old = previous.get(id);
    if (old && old.clip.signature === clip.signature && old.track.id === track.id) continue;
    changes.push({ type: old ? "modify" : "add", name: clip.name, track: track.name, start: clip.start, end: clip.end });
  }
  for (const [id, { clip, track }] of previous) {
    if (!current.has(id)) changes.push({ type: "remove", name: clip.name, track: track.name, start: clip.start, end: clip.end });
  }
  for (const t of after.tracks) {
    const old = before.tracks.find(previous => previous.id === t.id);
    if (!old || old.muted !== t.muted || old.locked !== t.locked || old.name !== t.name ||
        (old.signature && old.signature !== t.signature))
      changes.push({ type: "track", name: label, track: t.name, start: 0, end: after.frames });
  }
  for (const t of before.tracks) {
    if (!after.tracks.some(now => now.id === t.id))
      changes.push({ type: "track", name: "删除轨道", track: t.name, start: 0, end: before.frames });
  }
  const prior = new Map(parent.annotations.map(entry => [entry.key, entry]));
  for (const { key, signature, ...value } of elements) {
    const old = prior.get(key);
    if (old?.signature !== signature || old.track !== value.track)
      changes.push({ type: old ? "modify" : "add", ...value });
    prior.delete(key);
  }
  for (const { name, track, start, end } of prior.values())
    changes.push({ type: "remove", name, track, start, end });
  if (!changes.length) changes.push({ type: "sequence", name: label, track: "序列", start: 0, end: after.frames });
  return changes;
}
