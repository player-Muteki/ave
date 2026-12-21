import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, Check, ChevronRight, Copy, SquareTerminal } from "lucide-react";
import { statusText } from "@ave/client-sdk/status";
import { Modal } from "./ui.js";
import { parseReply, timestamps, webLink } from "./markdown.js";
import { chatRows, duration, failed, summary, title } from "./steps.js";
import { renderNativePreview } from "./cut/native-preview.js";
import { nativePreviewUrl } from "./native-data.js";
import "./chat-render.css";

function CopyText({ text, label }) {
  const [state, set] = useState("");
  useEffect(() => {
    if (!state) return;
    const timer = setTimeout(() => set(""), 1600);
    return () => clearTimeout(timer);
  }, [state]);
  return <button type="button" className="pi-copy" aria-label={label} title={state || label}
    onClick={async () => {
      try { await navigator.clipboard.writeText(text); set("已复制"); }
      catch { set("复制失败"); }
    }}>{state === "已复制" ? <Check/> : <Copy/>}<span role="status">{state}</span></button>;
}

function Code({ label, text, shell }) {
  return <section className="pi-code">
    <header>{label}<CopyText text={text} label={"复制" + label}/></header>
    <pre tabIndex={0}><code>{shell && <span aria-hidden="true">$ </span>}{text}</code></pre>
  </section>;
}

function Steps({ steps }) {
  return <details className="pi-steps">
    <summary className={steps.some(failed) ? "failed" : ""}><BookOpen/>{summary(steps)}<ChevronRight/></summary>
    <div>{steps.map(step => {
      const { command, parameters, output } = step.trace ?? {};
      const detail = step.text !== step.tool ? step.text : "";
      return <details key={step.id}>
        <summary><SquareTerminal/><span className={failed(step) ? "failed" : ""}>{statusText[step.status]}</span>
          <span className="truncate">{command || detail || title(step)}</span>
          {step.elapsedMs != null && <time>{duration(step.elapsedMs)}</time>}<ChevronRight/></summary>
        <div className="pi-detail">
          <small>{title(step)} · {step.tool}</small>
          {command && <Code label="Shell" shell text={command}/>}
          {parameters && <Code label="参数 · JSON" text={parameters}/>}
          {detail && !parameters && !command && <Code label="调用摘要" text={detail}/>}
          {output && <Code label={failed(step) ? "错误信息" : "输出"} text={output}/>}
          {!!step.frames?.length && <small>查看帧 {step.frames.join(" · ")}</small>}
          {!command && !parameters && !output && <small>此记录没有更多执行详情</small>}
        </div>
      </details>;
    })}</div>
  </details>;
}

// Only create React elements. Treat raw HTML as text and never fetch model-supplied images.
function tokens(nodes, nav, depth = 0) {
  if (depth > 16) return nodes.map(t => t.raw).join("");
  return nodes.map((t,i) => {
    const child = (list = t.tokens) => tokens(list ?? [], nav, depth + 1);
    switch (t.type) {
      case "def": case "space": return null;
      case "br": return <br key={i}/>;
      case "hr": return <hr key={i}/>;
      case "heading": {
        const Heading = "h" + t.depth;
        return <Heading key={i}>{child()}</Heading>;
      }
      case "paragraph": return <p key={i}>{child()}</p>;
      case "blockquote": return <blockquote key={i}>{child()}</blockquote>;
      case "codespan": return <code key={i}>{t.text}</code>;
      case "code": return <Code key={i} label={t.lang || "代码"} text={t.text}/>;
      case "strong": case "em": case "del": {
        const Tag = t.type;
        return <Tag key={i}>{child()}</Tag>;
      }
      case "checkbox": return t.checked ? "☑ " : "☐ ";
      case "list": {
        const List = t.ordered ? "ol" : "ul";
        return <List key={i} start={t.ordered ? t.start : undefined}>
          {t.items.map((item,j) => <li key={j}>{child(item.tokens)}</li>)}</List>;
      }
      case "table": {
        const row = (cells, Tag, key) => <tr key={key}>{cells.map((cell,c) =>
          <Tag key={c} style={{textAlign:cell.align || "left"}}>{child(cell.tokens)}</Tag>)}</tr>;
        return <div key={i} className="pi-table" tabIndex={0}><table>
          <thead>{row(t.header,"th",0)}</thead><tbody>{t.rows.map((cells,r) => row(cells,"td",r))}</tbody>
        </table></div>;
      }
      case "link": {
        const url = webLink(t.href);
        return url ? <button type="button" className="pi-link" key={i} title={url}
          onClick={() => nav.link(url)}>{tokens(t.tokens, {}, depth+1)}</button> : child();
      }
      case "image": return t.text || "图片";
      case "text":
        if (t.tokens) return child();
        if (!nav.frames) return t.text;
        return timestamps(t.text,nav.rate,nav.frames).map(({text,frame},j) => frame === undefined ? text :
          <button key={i+"-"+j} className="pi-link" type="button" title="查看此处的候选画面"
            onClick={() => nav.jump(frame,text)}>{text}</button>);
      default: return t.text ?? t.raw;
    }
  });
}

export const Reply = memo(function Reply({ text, running, nav }) {
  const deferred = useDeferredValue(text);
  const source = running ? deferred : text;
  return useMemo(() => <div className="pi-prose">{tokens(parseReply(source),nav)}</div>,[source,nav]);
});

export function ChatFeed({ messages, call, project, revision }) {
  const [timeline, setTimeline] = useState(null);
  const [preview, show] = useState(null);
  const [url, link] = useState("");
  const [linkError, setLinkError] = useState(false);
  useEffect(() => setLinkError(false), [url]);
  const feed = useRef(null);
  const follow = useRef(true);
  useEffect(() => {
    let live = true;
    show(null);
    if (revision) call("native.project.snapshot",{project,revision}).then(raw => {
      const {sequence} = JSON.parse(raw);
      const [num,den] = sequence.fps;
      let frames = 0;
      for (const track of sequence.tracks) for (const item of track.clips ?? track.cues ?? track.layers ?? [])
        frames = Math.max(frames, Number(item.frames[1]));
      if (live) setTimeline({revision,rate:{num,den},frames});
    }).catch(() => { if (live) setTimeline(null); });
    return () => { live = false; };
  },[project,revision,call]);
  const nav = useMemo(() => {
    if (!timeline || timeline.revision !== revision) return {link};
    return {...timeline, link, jump(frame, stamp) {
      const request = {frame, stamp, revision};
      show(request);
      renderNativePreview(call,nativePreviewUrl,{projectId:project,revision,frame,format:"png",
        fps:timeline.rate.num/timeline.rate.den,durationFrames:timeline.frames})
        .then(result => show(old => old === request ? {...request,src:result.url} : old))
        .catch(e => show(old => old === request ? {...request,error:e.message} : old));
    }};
  },[timeline,revision,project,call]);
  useEffect(() => {
    const node = feed.current;
    const observer = new ResizeObserver(() => { if (follow.current) node.scrollTop = node.scrollHeight; });
    observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  },[]);
  return <div className="pi-feed" ref={feed} onScroll={e => {
    const node = e.currentTarget;
    follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
  }}>
    <div onClickCapture={e => { if (e.target.closest("summary")) follow.current = false; }}>
      {chatRows(messages).map(row => "steps" in row ? <Steps key={row.id} steps={row.steps}/> :
        <article key={row.id} className={"pi-message pi-" + row.kind}>
          {row.kind === "assistant" ? <Reply text={row.text} running={row.status==="running"} nav={nav}/> :
            <div className="pi-plain">{row.text}</div>}
          {row.status === "failed" && <small className="failed">执行失败</small>}
          {row.text && row.status !== "running" && <CopyText text={row.text} label="复制整条消息"/>}
        </article>)}
    </div>
    {preview && preview.revision === revision && <Modal title={"候选预览 · " + preview.stamp} close={() => show(null)} wide>
      {preview.src ? <img style={{maxWidth:"100%",maxHeight:"68vh"}} src={preview.src} alt="候选画面"/> :
        <p>{preview.error || "正在渲染当前帧…"}</p>}
    </Modal>}
    {url && <Modal title="在浏览器中打开链接？" close={() => link("")}>
      <p style={{overflowWrap:"anywhere"}}>{url}</p>
      <button type="button" onClick={() => link("")}>取消</button>
      <button type="button" className="primary" onClick={() => window.ave.openWeb(url).then(() => link("")).catch(() => setLinkError(true))}>打开链接</button>
      {linkError && <p role="alert">无法打开链接</p>}
    </Modal>}
  </div>;
}
