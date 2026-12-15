import { useRef, useState } from "react";
import { Plus, Mic, Paperclip, X } from "lucide-react";
import { IconButton } from "../src/ui.tsx";

const drafts = new Map();
export function useComposerFiles(p, run, disabled) {
  const key = p.activeBranch;
  const input = useRef(null);
  const [files, setFiles] = useState(() => drafts.get(key) ?? []);
  const [strength, setStrength] = useState("中");
  function change(next) {
    if (next.length) drafts.set(key, next);
    else drafts.delete(key);
    setFiles(next);
  }
  return {
    hasFiles: !!files.length,
    text: draft => [...files.map(file => "📎 " + file.name), draft].filter(Boolean).join("\n"),
    clear: () => change([]),
    attachments: files.length > 0 && <div className="attachments">
      {files.map((file,i) => <div key={i} title={file.name}>
        <Paperclip size={15}/><span className="truncate">{file.name}</span>
        <IconButton label={"移除 " + file.name} icon={X} onClick={() => change(files.filter((_,n) => n !== i))}/>
      </div>)}
    </div>,
    picker: <>
      <input hidden type="file" multiple ref={input} onChange={e => {
        change([...files, ...e.target.files]);
        e.target.value = "";
      }}/>
      <IconButton className="add-file" label="上传文件" icon={Plus} disabled={disabled} onClick={() => input.current.click()}/>
    </>,
    voice: <IconButton icon={Mic} label="添加语音" onClick={() => {
      const picker = document.createElement("input");
      picker.type = "file";
      picker.accept = "audio/*";
      picker.capture = "user";
      picker.onchange = () => change([...files, ...picker.files]);
      picker.click();
    }}/>,
    strength,
    extra: <div className="strength" role="group" aria-label="思考强度">
      {["低", "中", "高"].map(level => <button key={level} type="button" aria-pressed={level===strength}
        onClick={() => setStrength(level)}>{level}</button>)}
    </div>,
  };
}
