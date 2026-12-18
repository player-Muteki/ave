// Desktop sessions synchronize with the daemon. Each conversation and source keeps its own immutable edit snapshots.
import {slicePart} from "./sequence.js";
const sessions = new Map();
const recent = new Map();
export function cutSession(branch, clip, duration) {
  const key = JSON.stringify([branch,clip.id ?? clip.url]);
  if (!sessions.has(key)) {
    const initial = {parts:[[0,duration,{...clip,kind:"video",from:0,to:duration,length:duration}]],duration,markers:[],layers:[],fps:30,locked:false, captions:[], transitions:[], locks:[], looks:[], label:"初始版本"};
    let state = {history:[initial],cursor:0,versions:[initial],candidate:null,compare:false};
    const listeners = new Set();
    const set = patch => {
      state={...state,...patch};
      listeners.forEach(fn=>fn());
    };
    const session = {
      clip, duration, selection:[0,duration],
      subscribe(fn) { listeners.add(fn); return ()=>listeners.delete(fn); },
      read:()=>state,
      set,
      current:()=>state.history[state.cursor],
      activate(){ recent.set(branch,session); },
      // Undo steps and explicit checkpoints share immutable snapshots.
      save(data,label,gesture) {
        const current=session.current();
        const merge=gesture && gesture===session.lastGesture && current===session.lastEdit;
        const next={...current,...data,label};
        session.lastGesture=gesture;
        session.lastEdit=next;
        const history=[...state.history.slice(0,merge ? state.cursor : state.cursor+1),next];
        set({history,cursor:history.length-1,candidate:null,compare:false});
        session.changed?.();
      },
      checkpoint() {
        const current=session.current();
        if(session.draft || state.candidate || state.versions.includes(current)) return;
        session.lastGesture=null;
        if(session.persist)return session.persist(current);
        set({versions:[current,...state.versions]});
      }
    };
    sessions.set(key,session);
  }
  return sessions.get(key);
}

export function without(ranges,blocks) {
  return blocks.reduce((result,[from,to])=>result.flatMap(([a,b])=>
    [[a,Math.min(b,from)],[Math.max(a,to),b]].filter(([x,y])=>y>x)),ranges);
}

export const looks = [
  ["黑白",/黑白|灰度/,"grayscale(1)"],
  ["暖色",/暖|黄/,"sepia(.52) saturate(1.5)"],
  ["冷色",/冷|蓝/,"hue-rotate(35deg) saturate(.8)"],
  ["提亮",/亮|曝光/,"brightness(1.28) contrast(1.08)"],
  ["暗调",/暗/,"brightness(.65)"],
  ["原色",/还原|原色|原片/,"none"]
];

export function requestCut(branch,text) {
  const session=recent.get(branch);
  if (!session) return;
  const match=text.match(/^> .* · (\d+):(\d+\.\d+) – (\d+):(\d+\.\d+)/);
  const range=match ? [+match[1]*60 + +match[2],+match[3]*60 + +match[4]] : session.selection;
  return {session,range,base:session.current()};
}
export function propose({session,range,base},prompt) {
  if (session.draft) return "请先保存或取消正在编辑的字幕或转场。";
  if (session.current()!==base) return "时间线已更新，请按当前版本重新发起修改。";
  if(base.locked)return "主轨已锁定。";
  const request=prompt.replace(/^> .*\n/gm,"").trim();
  const [from,to]=/整片|全片|整个视频/.test(request)?[0,session.duration]:range;
  const covered=base.parts.map(([a,b])=>[Math.max(a,from),Math.min(b,to)]).filter(([a,b])=>a<b);
  const spans=without(covered,base.locks);
  if (!covered.length) return "选区内没有可用片段。";
  if (!spans.length) return "选区已保护，未修改画面。";
  const skipped=base.locks.some(([a,b])=>a<to && b>from);
  const subtitle=request.match(/字幕[：:为「“"]*\s*(.+?)[」”"]?$/);
  const look=looks.find(([,pattern])=>pattern.test(request));
  let patch,label;
  if (subtitle) {
    if (base.captions.some(c=>spans.some(([a,b])=>c.start<b && c.end>a))) return "选区内已有字幕，请先调整字幕时间。";
    const added=spans.map(([start,end])=>({type:"subtitle",id:crypto.randomUUID(),text:subtitle[1],start,end,position:84,size:4.5,color:"#ffffff"}));
    patch={captions:[...base.captions,...added].sort((a,b)=>a.start-b.start)};
    label="添加字幕";
  } else if (/删除选区|剪掉这段|删掉这段|去掉选区/.test(request)) {
    const parts=base.parts.flatMap(part=>without([part],spans).map(([a,b])=>slicePart(part,a,b)));
    if(!parts.length) return "请保留至少一段画面。";
    const captions=base.captions.filter(c=>parts.some(([a,b])=>a<c.end && b>c.start));
    const transitions=base.transitions.filter(t=>parts.some(([a,b],i)=>i>0 && a===t.at && parts[i-1][1]===t.before &&
      b-a>=t.seconds/2 && parts[i-1][1]-parts[i-1][0]>=t.seconds/2));
    patch={parts,captions,transitions};
    label="删除选区";
  } else if (look) {
    const [name,,filter]=look;
    patch={looks:[...base.looks,...spans.map(([a,b])=>({a,b,filter,name}))]};
    label=name;
  } else return "网页预览可试「改成黑白」「提亮」或「添加字幕：春天来了」。";
  session.set({candidate:{patch,spans,label,skipped},compare:true});
  return "「"+label+"」候选版已就绪"+(skipped?"，已跳过保护区间":"")+"。";
}

export function filterAt(looks,time,fallback) {
  return looks.findLast(({a,b})=>time>=a && time<b)?.filter ?? fallback ?? "none";
}
