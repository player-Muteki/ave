import { useState } from "react";
import { Mic, Paperclip, Plus, X } from "lucide-react";
import { IconButton, type Run } from "./ui.js";
import { versionOf } from "@ave/client-sdk";
import type { Project } from "@ave/contracts";
import { library } from "./library.js";

type Attachment = { token: string; name: string };
const drafts = new Map<string, Attachment[]>();
const levels = { low: "低", medium: "中", high: "高" };

export function useComposerFiles(p: Project, run: Run, disabled: boolean) {
  const key = p.activeBranch;
  const [files, setFiles] = useState(() => drafts.get(key) ?? []);
  const [strength, setStrength] = useState<keyof typeof levels>("medium");
  function change(next: Attachment[]) {
    if (next.length) drafts.set(key, next);
    else drafts.delete(key);
    setFiles(next);
  }
  const add = (audio: boolean) => run(async () => {
    const selected = await window.ave.selectMedia(p.id, audio);
    change([...(drafts.get(key) ?? []), ...selected]);
  });
  return {
    hasFiles: files.length > 0,
    text: (draft: string) => [...files.map(f => "📎 " + f.name), draft].filter(Boolean).join("\n"),
    clear: () => change([]),
    async prepare() {
      let project = p;
      for (const file of files) {
        if (library.get().project?.activeBranch !== key) throw new Error("会话已切换，已停止导入");
        const next = await window.ave.attach(versionOf(project), file.token);
        if (!next) throw new Error("未导入素材");
        project = next;
        change((drafts.get(key) ?? []).filter(f => f.token !== file.token));
        if (library.get().project?.activeBranch !== key) throw new Error("会话已切换，素材已导入原会话");
        library.adopt(next);
      }
      return project;
    },
    attachments: files.length > 0 && <div className="attachments">
      {files.map(file => <div key={file.token} title={file.name}>
        <Paperclip size={15}/><span className="truncate">{file.name}</span>
        <IconButton disabled={disabled} label={"移除 " + file.name} icon={X} onClick={() => change(files.filter(f => f !== file))}/>
      </div>)}
    </div>,
    picker: <IconButton className="add-file" label="上传文件" icon={Plus} disabled={disabled} onClick={() => add(false)}/>,
    voice: <IconButton icon={Mic} label="添加语音" disabled={disabled} onClick={() => add(true)}/>,
    strength: levels[strength], thinking: strength,
    extra: <div className="strength" role="group" aria-label="思考强度">
      {(Object.keys(levels) as (keyof typeof levels)[]).map(level =>
        <button key={level} type="button" aria-pressed={level === strength} onClick={() => setStrength(level)}>{levels[level]}</button>)}
    </div>,
  };
}
