import { library } from "../library.js";
import { renderRange } from "./range-export.js";

// Blob URLs expire with the window. Keep a local copy for re-editing added layers.
const mediaKeys = new Map();
function nativeGrade(doc,clip) {
  if(!clip.reference.asset || doc.parts.length!==1 || doc.layers.length || doc.looks.length ||
      doc.transitions.length || doc.captions.length || doc.fps!==30)return false;
  const [a,b,m]=doc.parts[0];
  const allowed=["name","url","reference","kind","id","length","from","to","light","contrast"];
  return a===0 && b===m.length && m.from===0 && m.to===m.length && m.url===clip.url &&
    Object.keys(m).every(key=>allowed.includes(key));
}
async function mediaFile(key, blob) {
  const db = await new Promise((resolve,reject)=>{
    const open = indexedDB.open("ave-cut-media",1);
    open.onupgradeneeded=()=>open.result.createObjectStore("files");
    open.onsuccess=()=>resolve(open.result);
    open.onerror=()=>reject(open.error);
  });
  try {
    return await new Promise((resolve,reject)=>{
      const tx=db.transaction("files",blob?"readwrite":"readonly");
      const store=tx.objectStore("files");
      const request=blob?store.put(blob,key):store.get(key);
      tx.oncomplete=()=>resolve(request.result);
      tx.onabort=()=>reject(tx.error);
    });
  } finally { db.close(); }
}

async function serialize(doc, clip) {
  const copy=structuredClone(doc);
  for(const [,,m] of [...copy.parts,...copy.layers]){
    if(m.url!==clip.url && !m.reference?.asset){
      if(!m.url.startsWith("blob:"))throw Error("无法暂存外部媒体");
      if(!mediaKeys.has(m.url)){
        const key=crypto.randomUUID();
        await mediaFile(key,m.file??await (await fetch(m.url)).blob());
        mediaKeys.set(m.url,key);
      }
      m.localFile=mediaKeys.get(m.url);
    }
    delete m.file;
    delete m.url;
  }
  return JSON.stringify(copy);
}

async function restore(text,clip,project) {
  const doc=JSON.parse(text);
  for(const [,,m] of [...doc.parts,...doc.layers]){
    m.url=m.reference?.asset ? window.ave.media({kind:"source",project,asset:m.reference.asset,revision:m.reference.revision,rendition:"edit"}) : clip.url;
    if(m.localFile){
      const blob=await mediaFile(m.localFile);
      if(!blob)throw Error("附加素材已不可用");
      m.url=URL.createObjectURL(blob);
      mediaKeys.set(m.url,m.localFile);
    }
  }
  return doc;
}

export function connectVersions(session, project, branch, player) {
  const {clip}=session;
  session.player=player;
  if(!window.ave.capture || !clip.reference || session.connected)return;
  session.connected=true;
  session.set({loading:true});
  const ref={project,branch,source:clip.reference};
  const initial=session.read().versions[0];
  let parent, expected, timer, writing=Promise.resolve();
  const report=e=>session.set({warning:e.message});
  const ready=(async()=>{
    let page=await window.ave.call("version.panel",ref);
    const {base,number,latest,draft}=page;
    const versions=[];
    for(;;){
      for(const item of page.history) versions.push({...await restore(item.document,clip,project),node:item.id,number:item.number});
      if(page.next==null)break;
      page=await window.ave.call("version.panel",{...ref,offset:page.next});
      if(page.latest!==latest)throw Error("请重新打开视频");
    }
    Object.assign(initial,{node:base,number});
    versions.push(initial);
    parent=latest??base;
    expected=latest;
    const restored=draft?await restore(draft,clip,project):versions[0];
    const current=versions.find(v=>v.node===restored.activeNode)??restored;
    parent=current.node??parent;
    if(current!==initial)session.previewed=true;
    if(session.current()===initial)session.set({versions,history:[current],cursor:0});
    else session.set({versions});
  })();
  ready.catch(report).finally(()=>session.set({loading:false}));
  const saveDraft=()=>{
    clearTimeout(timer);
    timer=setTimeout(()=>{
      writing=writing.then(async()=>{
        await ready;
        if(session.read().saving)return;
        const current=session.current();
        parent=current.node??parent;
        const activeNode=session.read().versions.includes(current)?current.node:undefined;
        const selected=activeNode===(expected??initial.node)?activeNode:undefined;
        await window.ave.call("version.draft",{...ref,parent,expected,document:await serialize({...current,selected,activeNode},clip)});
      }).catch(report);
    },300);
  };
  session.changed=saveDraft;
  session.checkout=async node=>{
    session.set({saving:true,warning:""});
    try{
      await ready;
      await writing;
      const p=await window.ave.call("project.get",{project});
      if(p.activeBranch!==branch)throw Error("当前会话已切换");
      const result=await window.ave.call("version.checkout",{project,version:p.version,node:node.node});
      if(library.get().project?.activeBranch===branch)library.adopt(result);
      return true;
    }catch(e){report(e);return false;}
    finally{session.set({saving:false});}
  };
  session.persist=async (current,label=current.label)=>{
    if(session.read().saving)return;
    session.set({saving:true,warning:""});
    clearTimeout(timer);
    try {
      await ready;
      await writing;
      const p=await window.ave.call("project.get",{project});
      if(p.activeBranch!==branch)throw Error("当前会话已切换");
      parent=current.node??parent;
      const snapshot={...current,label,parentNumber:current.number??initial.number,created:new Date().toLocaleString()};
      const document=await serialize(snapshot,clip);
      const params={...ref,parent,expected,document};
      await window.ave.call("version.draft",params);
      const source=session.player.current;
      const capture={...params,version:p.version,label};
      const result=nativeGrade(current,clip) ? await window.ave.call("version.capture",capture) :
        await window.ave.capture(capture,new Uint8Array(await (
          await renderRange(clip,current,[0,current.duration],new AbortController().signal,source)
        ).arrayBuffer()));
      expected=parent=result.node.id;
      const saved={...snapshot,node:parent,number:result.node.number};
      const state=session.read();
      session.set({versions:[saved,...state.versions],history:state.history.map(v=>v===current?saved:v)});
      const live=library.get().project;
      if(live?.id===project && live.activeBranch===branch && live.version<=result.project.version)library.adopt(result.project);
      return true;
    }catch(e){report(e);}
    finally{
      session.set({saving:false});
      if(!session.read().versions.includes(session.current()))saveDraft();
    }
  };
}
