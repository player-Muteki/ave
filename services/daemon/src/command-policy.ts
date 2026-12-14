import { editorFailure, type Descriptor, type FilmCommand } from "@ave/contracts";
import { z } from "zod";

const point = z.tuple([z.number(), z.number()]);
const geometry = z.union([z.array(point), z.strictObject({
  closed: z.boolean().optional(),
  vertices: z.array(z.strictObject({ p: point, in: point.optional(), out: point.optional() })),
})]);

// Read-only FilmCraft operations permitted even when the user requested a plan.
const getters = new Set([
  "project.inspect", "project.items", "project.notes", "project.columns.list", "project.view.get",
  "sequence.inspect", "source.inspect", "effects.list", "captions.list", "labels.presets",
  "mixer.inspect", "multicam.inspect", "essentialSound.inspect", "lumetri.presets", "lut.list",
  "graphics.list", "graphics.template.list", "graphics.template.controls", "graphics.fonts.used",
  "masks.list", "presets.list", "export.presets.list", "export.presets.get", "export.formats",
  "transcript.inspect", "transcript.search", "metadata.get", "tts.inspect", "script.inspect",
]);

// The engine also exposes host lifecycle and filesystem actions. They have
// dedicated daemon entry points and never pass through to a free-form batch.
const managed = [
  /^file\.(?:newProject|open|close|save|revert|recover|discardRecovery|autoSave|listAutoSaves|import(?!Demo)|mediaPropertiesFile|projectManager|projectSettings\.scratchDisks|reveal)/,
  /^(?:mediaBrowser\.|mediaCache\.|export\.queue\.|audio\.voiceover\.|history\.(?:clear|delete)|prefs\.(set|reset))/,
  /^media\.(?:linkMedia|relink|refreshChanged|replaceFootage|autoRelink|search|makeOffline|createProxies|attachProxies|reconnectFullRes)/,
  /^(?:edit\.(?:undo|redo|editOriginal|pasteMedia)|project\.ingestSettings|sequence\.(?:render|deleteRender|transcribe)|clip\.extractAudio|transcript\.(?:generate|downloadModel)|tts\.(?:downloadVoices|render|preview|create|edit))/,
  /^(?:graphics\.newFromFile|graphics\.template\.(?:apply|install|remove|thumbnail)|presets\.scan|help\.systemReport)/,
  /\.(?:import|download|install|export)/i,
];

export function describeCommand(command: Omit<Descriptor, "policy">): Descriptor {
  let params = command.params;
  switch (command.id) {
    case "captions.import":
      params = '{"text":str,"format":"srt|vtt","name":str?,"language":str?}';
      break;
    case "file.import":
      params = '{"job":str}';
      break;
    case "file.exportInterchange":
      params = '{"format":"edl|xml|fcpxml|otio|aaf|omf"?,"sequence":id?}';
      break;
    case "file.exportEdl": case "file.exportFcp7Xml": case "file.exportFcpxml": case "file.exportOtio": case "markers.exportCsv":
      params = "{}";
      break;
    case "file.exportAaf": case "file.exportOmf":
      params = '{"sequence":id?}';
      break;
    case "file.exportSelectionProject": case "file.exportAle":
      params = '{"items":[id,...]}';
      break;
    case "captions.export":
      params = '{"format":"srt|vtt|ttml|dfxp|scc|mcc|stl"?,"track":id|"C1"?,"dropFrame":bool?}';
      break;
    case "lut.export":
      params = '{"lut":"builtin:<id>"|"lib:<id>","format":"cube|3dl"?}';
      break;
    case "lumetri.exportCube":
      params = '{"clip":id,"size":17|33|65?}';
      break;
    case "graphics.template.export": case "file.exportGraphicsTemplate":
      params = '{"clip":id,"name":str,"category":str?,"description":str?}';
      break;
    case "file.exportFrame":
      params = '{"frame":int,"depth":8|16?}';
      break;
    case "export.quick":
    case "file.exportMedia":
      params = '{"format":"h264|hevc|prores|wav|flac"?,"quality":int?,"range":{"start":int,"end":int}?,"loudnessLufs":num?,"burnCaptions":bool?,"captionSidecar":"srt|vtt"?}';
  }
  return { ...command, params, policy: policy(command.id) };
}

export function policy(id: string): Descriptor["policy"] {
  if (/^(?:file\.export|export\.quick|(?:markers|captions|lut|lumetri|graphics\.template)\.export)/.test(id)) return "approval";
  if (getters.has(id)) return "inspect";
  if (id === "captions.import" || id === "script.importText") return "edit";
  return managed.some(rule => rule.test(id)) ? "managed" : "edit";
}

function safeValues(command: string, value: unknown, depth = 0): void {
  if (depth > 32) editorFailure("INVALID_ARGUMENT", "命令参数嵌套过深");
  if (value === null || typeof value === "boolean" || typeof value === "number") return;
  if (typeof value === "string") {
    if (value.includes("\0") || /[\\/]\.\.(?:[\\/]|$)/.test(value) || /^(?:[\\/]|\.{1,2}[\\/]|~[\\/]|[a-z]:[\\/]|(?:file|https?|data):)/i.test(value)) {
      editorFailure("PERMISSION_DENIED", "剪辑命令不接受本机路径或外部地址");
    }
    return;
  }
  if (typeof value !== "object") editorFailure("INVALID_ARGUMENT", "无效的命令参数");
  for (const [key, item] of Object.entries(value)) {
    if (depth === 0 && key === "path" && (command === "masks.add" || command === "masks.set") &&
        geometry.safeParse(item).success) continue;
    if (depth === 0 && key === "folder" && (command === "effects.list" || command === "lumetri.presets") &&
        typeof item === "string") {
      safeValues(command, item, depth + 1);
      continue;
    }
    if (/^(?:__proto__|constructor|prototype|paths?|dir|folder|url|destination|deleteFiles|overwrite|scriptPath|command|outputPath)$/i.test(key)) {
      editorFailure("PERMISSION_DENIED", "文件读写只能经 Daemon 执行");
    }
    safeValues(command, item, depth + 1);
  }
}

export function authorizeBatch(commands: FilmCommand[], catalog: Descriptor[], query = false) {
  const entries = new Map(catalog.map(d => [d.id, d]));
  for (const command of commands) {
    const entry = entries.get(command.id);
    if (!entry) editorFailure("INVALID_ARGUMENT", "未知 FilmCraft 命令 " + command.id);
    if (query && entry.policy !== "inspect") editorFailure("PERMISSION_DENIED", "查询只接受只读检查命令 " + command.id);
    if (entry.policy !== "edit" && entry.policy !== "inspect")
      editorFailure("PERMISSION_DENIED", "该命令需要专用通道或审批 " + command.id);
    if (command.params) safeValues(command.id, command.params);
  }
  if (!query && commands.every(c => entries.get(c.id)?.policy === "inspect"))
    editorFailure("INVALID_ARGUMENT", "纯查询请使用 filmcraft_inspect，不生成剪辑版本");
}
