import { useEffect, useState } from "react";
import { CalendarClock, MonitorSmartphone, Trash2 } from "lucide-react";
import { createPortal } from "react-dom";
import { IconButton, Modal } from "./ui.js";
const key = "ave.scheduled.plans";
function readItems() {
    try {
        return JSON.parse(localStorage.getItem(key) ?? "[]");
    }
    catch {
        return [];
    }
}
async function runScheduled(item) {
    try {
        const c = (await window.ave.call("native.candidate.list", { project: item.project })).find(c => c.id === item.branch && c.status === "open");
        if (!c)
            return "会话已关闭";
        await window.ave.call("native.chat.ask", { project: item.project, candidate: c.id, version: c.version, prompt: { text: item.text, mode: "plan" } });
        return "已触发";
    }
    catch (e) {
        return e instanceof Error ? e.message : "未执行";
    }
}
export function DesktopMore({ remote, project }) {
    const [open, setOpen] = useState(false);
    const [items, setItems] = useState(readItems);
    const close = () => setOpen(false);
    useEffect(() => {
        localStorage.setItem(key, JSON.stringify(items));
        const next = items.find(item => !item.status);
        if (!next)
            return;
        const timer = setTimeout(() => {
            if (next.at > Date.now()) {
                setItems([...items]);
                return;
            }
            const status = Date.now() - next.at > 60000 ? "已错过" : "正在提交";
            const updated = items.map(item => item === next ? { ...item, status } : item);
            localStorage.setItem(key, JSON.stringify(updated));
            setItems(updated);
            if (status === "已错过")
                return;
            void runScheduled(next).then(result => {
                const done = readItems().map(item => item.id === next.id ? { ...item, status: result } : item);
                localStorage.setItem(key, JSON.stringify(done));
                setItems(done);
            });
        }, Math.min(2147483647, Math.max(0, next.at - Date.now())));
        return () => clearTimeout(timer);
    }, [items]);
    function add(event) {
        event.preventDefault();
        const form = event.currentTarget;
        const data = new FormData(form);
        const text = String(data.get("prompt")).trim();
        const at = new Date(String(data.get("time"))).getTime();
        if (!text || !project || !(at > Date.now()))
            return;
        setItems(old => [...old, { id: crypto.randomUUID(), project: project.id, branch: project.activeBranch,
                name: project.name, text, at }].sort((a, b) => a.at - b.at));
        form.reset();
    }
    const next = new Date(Date.now() + 60000);
    const minimum = new Date(next.getTime() - next.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    return <>
    <button title="远程" aria-haspopup="dialog" onClick={remote}><MonitorSmartphone /><span>远程</span></button>
    <button title="定时任务" aria-haspopup="dialog" onClick={() => setOpen(true)}><CalendarClock /><span>定时任务</span></button>
    {open && createPortal(<Modal title="定时任务" close={close}>
      <form onClick={e => e.stopPropagation()} className="form" onSubmit={add}>
        {items.map(item => <div key={item.id} className="scheduled-row">
          <div className="truncate">{item.text}
            <small className="truncate">{item.name} · {new Date(item.at).toLocaleString()} {item.status}</small>
          </div>
          <IconButton icon={Trash2} label="删除定时任务" onClick={() => setItems(old => old.filter(t => t !== item))}/>
        </div>)}
        <label>任务内容 · 仅生成方案<input data-focus name="prompt" required pattern=".*\S.*" maxLength={1000}/></label>
        <label>执行时间 · 需保持 AVE 运行<input type="datetime-local" name="time" min={minimum} required/></label>
        <footer><button type="submit" className="primary" disabled={!project}>创建任务</button></footer>
      </form>
    </Modal>, document.body)}
  </>;
}
