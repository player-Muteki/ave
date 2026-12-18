import { useLayoutEffect, useRef } from "react";

const key = "ave.sidebar.width";
const minWidth = 224;
const maxWidth = 460;

export function SidebarDivider() {
  const divider = useRef<HTMLDivElement>(null);
  const offset = useRef(0);
  function resize(px: number) {
    const el = divider.current!;
    const limit = Math.min(maxWidth, Math.floor(innerWidth * 0.84));
    const width = Math.min(limit, Math.max(minWidth, Math.round(px)));
    el.parentElement!.style.setProperty("--preferred-width", width+"px");
    return width;
  }
  useLayoutEffect(()=>{
    const el = divider.current!;
    const nav = el.previousElementSibling!;
    const saved = Number(localStorage.getItem(key));
    if (saved >= minWidth && saved <= maxWidth)
      el.parentElement!.style.setProperty("--preferred-width", saved+"px");
    const observer = new ResizeObserver(()=>{
      el.setAttribute("aria-valuenow", String(nav.clientWidth + 1));
    });
    observer.observe(nav);
    return ()=>observer.disconnect();
  },[]);
  return <div ref={divider} role="separator" aria-orientation="vertical" aria-controls="sidebar"
    aria-label="工作区侧栏宽度" aria-valuemin={minWidth} aria-valuemax={maxWidth}
    title="拖动调整宽度，双击恢复默认" tabIndex={0} className="sidebar-divider"
    onPointerDown={e=>{
      if (e.button!==0 || !e.isPrimary) return;
      const el = e.currentTarget;
      offset.current = e.clientX - el.previousElementSibling!.getBoundingClientRect().width;
      el.setPointerCapture(e.pointerId);
    }}
    onPointerMove={e=>{
      if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(e.clientX-offset.current);
    }}
    onLostPointerCapture={e=>{
      const width = e.currentTarget.parentElement!.style.getPropertyValue("--preferred-width");
      if (width) localStorage.setItem(key,String(parseInt(width,10)));
    }}
    onDoubleClick={e=>{
      e.currentTarget.parentElement!.style.removeProperty("--preferred-width");
      localStorage.removeItem(key);
    }}
    onKeyDown={e=>{
      if (e.key!=="ArrowLeft" && e.key!=="ArrowRight") return;
      e.preventDefault();
      const current = e.currentTarget.previousElementSibling!.getBoundingClientRect().width;
      localStorage.setItem(key,String(resize(current+(e.key==="ArrowLeft"?-12:12))));
    }}/>;
}
