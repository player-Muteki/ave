import {slicePart} from "./sequence.js";

function insert(doc,m,t){
  const shift=x=>x>=t?x+m.length:x;
  const parts=[[t,t+m.length,m]];
  for(const p of doc.parts){
    const [a,b,item]=p;
    if(b<=t)parts.push(p);
    else if(a>=t)parts.push([shift(a),shift(b),item]);
    else parts.push(slicePart(p,a,t),[shift(t),shift(b),slicePart(p,t,b)[2]]);
  }
  const interval=([a,b,...rest])=>[shift(a),b>t?shift(b):b,...rest];
  return {parts:parts.sort((a,b)=>a[0]-b[0]),duration:doc.duration+m.length,
    layers:doc.layers.map(([a,b,item])=>[shift(a),shift(a)+b-a,item]),
    captions:doc.captions.map(c=>({...c,start:shift(c.start),end:c.end>t?shift(c.end):c.end})),
    markers:doc.markers.map(shift),locks:doc.locks.map(interval),
    transitions:doc.transitions.filter(v=>Math.abs(v.at-t)>v.seconds).map(v=>({...v,at:shift(v.at),before:shift(v.before)}))};
}
export function placement(doc,item,mode,at,{selection,snapWindow=0,playhead}={}){
  let t=Math.max(0,Math.min(at,doc.duration)),end,reason="",note="",snapped=false;
  const main=["拼接","插入","替换"].includes(mode);
  if(mode==="拼接")t=doc.duration;
  else if(mode==="替换"){
    const hit=selection??doc.parts.find(([a,b])=>a<=t&&t<b)??(t===doc.duration?doc.parts.at(-1):null);
    if(!hit||hit[1]<=hit[0]||hit[1]>doc.duration)reason="请选中要替换的片段";
    else {
      [t,end]=hit;
      if(item.kind!=="image"&&Math.abs(item.length-(end-t))>.001)
        note=item.length>end-t?"截取前段":"末帧补齐";
    }
  }else{
    const points=[0,doc.duration,...doc.parts.flatMap(([a,b])=>[a,b]),...doc.markers,playhead];
    const nearest=points.reduce((best,x)=>Math.abs(x-t)<Math.abs(best-t)?x:best);
    if(snapWindow&&Math.abs(nearest-t)<=snapWindow){t=nearest;snapped=true}
    else if(snapWindow)t=Math.min(doc.duration,Math.round(t*doc.fps)/doc.fps);
    if(!main)t=Math.min(t,Math.max(0,doc.duration-1/doc.fps));
  }
  if(main&&doc.locked)reason="主轨已锁定";
  if(main&&doc.locks.some(([a,b])=>mode==="替换"?a<end&&b>t:a<t&&t<b))reason="选区已保护";
  if(main&&item.kind==="audio")reason="音频请放到音频轨";
  if(mode==="音频"&&!item.audio)reason="素材没有音轨";
  if(!Number.isFinite(item.length)||item.length<=0)reason="无法读取时长";
  return {mode,t,end:end??(main?t+item.length:Math.min(doc.duration,t+item.length)),reason,note,snapped,main};
}

export function applyPlacement(doc,m,{mode,t,end,reason,main}){
  if(reason)throw Error(reason);
  if(!main)return {layers:[...doc.layers,[t,end,{...m,kind:mode==="音频"?"audio":m.kind,scale:35,x:25,y:-25}]]};
  if(mode==="拼接")return {parts:[...doc.parts,[t,end,m]],duration:end};
  if(mode==="插入")return insert(doc,m,t);
  const parts=[];
  for(const part of doc.parts){
    const [a,b]=part;
    if(b<=t||a>=end)parts.push(part);
    else {
      if(a<t)parts.push(slicePart(part,a,t));
      if(b>end)parts.push(slicePart(part,end,b));
    }
  }
  const stop=m.kind==="image"?end:Math.min(end,t+m.length);
  parts.push([t,stop,{...m,to:stop-t}]);
  if(stop<end)parts.push([stop,end,{...m,freeze:true,from:Math.max(0,m.length-1/doc.fps),mute:true}]);
  return {parts:parts.sort((a,b)=>a[0]-b[0]),transitions:doc.transitions.filter(v=>v.at<t||v.at>end)};
}
