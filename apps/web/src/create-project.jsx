import { useRef, useState } from "react";
import { ChevronDown, Folder, FolderOpen, FolderPlus, X } from "lucide-react";
import { IconButton, Modal } from "./ui.js";
export function CreateProject({ close, submit, initial }) {
    const [name, setName] = useState(initial?.name ?? "");
    const [folders, setFolders] = useState(initial?.folders ?? []);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const picker = useRef(null);
    const names = useRef(new Map(Object.entries(initial?.names ?? {})));
    function addFolder(folder) {
        if (!folder)
            return;
        setFolders(old => old.includes(folder) ? old : [...old, folder]);
        if (!name.trim())
            setName(folder.slice(0, 180));
    }
    async function pick() {
        setError("");
        if (window.ave.chooseSource) {
            try {
                const entry = await window.ave.chooseSource();
                if (entry) {
                    names.current.set(entry.token, entry.name);
                    setFolders(old => [...old, entry.token]);
                    if (!name.trim())
                        setName(entry.name.slice(0, 180));
                }
            }
            catch {
                setError("无法选择文件夹");
            }
            return;
        }
        const browser = window;
        if (!browser.showDirectoryPicker)
            return picker.current?.click();
        try {
            addFolder((await browser.showDirectoryPicker()).name);
        }
        catch (e) {
            if (!(e instanceof DOMException && e.name === "AbortError"))
                picker.current?.click();
        }
    }
    async function create(event) {
        event.preventDefault();
        if (!name.trim() || saving)
            return;
        const data = new FormData(event.currentTarget);
        folders.forEach(folder => data.append("folder", folder));
        setSaving(true);
        try {
            await submit(data);
        }
        catch (e) {
            setSaving(false);
            setError(e instanceof Error ? e.message : "创建失败");
        }
    }
    return <Modal title={initial ? "项目设置" : "创建项目"} close={saving ? () => { } : close}>
    <form className="create-project" onSubmit={create}>
      <label htmlFor="project-name">项目名称</label>
      <div className="project-input">
        <Folder aria-hidden size={19}/>
        <input data-focus id="project-name" name="name" autoComplete="off" required maxLength={180} value={name} placeholder="哥本哈根之旅" onChange={e => setName(e.target.value)}/>
      </div>
      <div id="source-label">源文件夹</div>
      <div className="source-folders" role="group" aria-labelledby="source-label">
        <input type="file" hidden multiple ref={picker} {...{ webkitdirectory: "" }} onChange={e => {
            addFolder(e.target.files?.[0]?.webkitRelativePath.split("/")[0] ?? "");
            e.target.value = "";
        }}/>
        {!folders.length && <button type="button" className="source-pick" onClick={pick}>
          在此电脑上添加文件夹<ChevronDown />
        </button>}
        {folders.map(folder => <div key={folder} className="source-row">
          <FolderOpen size={17}/><span className="truncate">{names.current.get(folder) ?? folder}</span>
          <IconButton icon={X} label={"移除 " + (names.current.get(folder) ?? folder)} onClick={() => setFolders(old => old.filter(f => f !== folder))}/>
        </div>)}
        <button type="button" className="add-folder" onClick={pick}><FolderPlus />添加</button>
      </div>
      {error && <p role="alert" className="error">{error}</p>}
      <footer>
        <select aria-label="记忆范围" name="memory" defaultValue={initial?.memory}>
          <option value="default">默认记忆</option>
          <option value="project">仅项目记忆</option>
        </select>
        <button type="submit" disabled={!name.trim() || saving}>{initial ? "保存" : "创建项目"}</button>
      </footer>
    </form>
  </Modal>;
}
