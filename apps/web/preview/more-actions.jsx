import { useEffect, useState } from "react";
import { CalendarClock, MonitorSmartphone, Trash2 } from "lucide-react";
import { createPortal } from "react-dom";
import { IconButton, Modal } from "../src/ui.tsx";
import { library } from "../src/library.ts";
import { runScheduled } from "./mock.js";

export function MoreActions({ remote }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState([]);
  const close = () => setOpen(false);
  const project = library.get().project;
  useEffect(() => {
    if (!items.some(item => !item.status)) return;
    const timer = setInterval(() => {
      if (!items.some(item => !item.status && item.at <= Date.now())) return;
      setItems(items.map(item => item.status || item.at > Date.now() ? item :
        { ...item, status: runScheduled(item) }));
    }, 1000);
    return () => clearInterval(timer);
  }, [items]);
  function add(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const text = form.elements.prompt.value.trim();
    const at = new Date(form.elements.time.value).getTime();
    if (!text || !project || !(at > Date.now())) return;
    setItems(old => [...old, { id: crypto.randomUUID(), project: project.id, branch: project.activeBranch,
      name: project.name, text, at }].sort((a,b) => a.at - b.at));
    form.reset();
  }
  const next = new Date(Date.now() + 60000);
  const minimum = new Date(next.getTime() - next.getTimezoneOffset() * 60000).toISOString().slice(0,16);
  return <>
    <button aria-haspopup="dialog" onClick={remote}><MonitorSmartphone/>远程</button>
    <button aria-haspopup="dialog" onClick={() => setOpen(true)}><CalendarClock/>定时任务</button>
    {open && createPortal(<Modal title="定时任务" close={close}>
      <form className="form" onSubmit={add}>
        {items.map(item => <div key={item.id} className="scheduled-row">
          <div className="truncate">{item.text}
            <small className="truncate">{item.name} · {new Date(item.at).toLocaleString()} {item.status}</small>
          </div>
          <IconButton icon={Trash2} label="删除定时任务" onClick={() => setItems(old => old.filter(t => t !== item))}/>
        </div>)}
        <label>任务内容<input data-focus name="prompt" required pattern=".*\S.*" maxLength={1000}/></label>
        <label>执行时间<input type="datetime-local" name="time" min={minimum} required/></label>
        <footer><button type="submit" className="primary" disabled={!project}>创建任务</button></footer>
      </form>
    </Modal>, document.body)}
  </>;
}
