import {filterAt} from "./cut-session.js";

export const clamp=(x,a,b)=>Math.max(a,Math.min(x,b));
export function sourceTime([a,b,m],time) {
  const u=clamp((time-a)/(b-a),0,1);
  const p=m.curve==="贝塞尔"?3*(1-u)**2*u*(m.p1??.1)+3*(1-u)*u*u*(m.p2??.9)+u**3:m.curve==="加速"?u*u:m.curve==="减速"?1-(1-u)**2:m.curve==="缓入缓出"?u*u*(3-2*u):u;
  return m.freeze ? m.from : m.from+(m.reverse?1-p:p)*(m.to-m.from);
}
export function slicePart(part,a,b) {
  const m=part[2];
  if(!m || (a===part[0] && b===part[1]))return [a,b,m];
  const x=sourceTime(part,a),y=sourceTime(part,b);
  return [a,b,{...m,from:Math.min(x,y),to:Math.max(x,y),curve:"线性"}];
}
export function pack(parts) {
  let at=0;
  return parts.map(([a,b,m])=>[at,at+=b-a,m]);
}
export function media(file) {
  return new Promise((resolve,reject)=>{
    const url=URL.createObjectURL(file);
    const kind=file.type.split("/")[0];
    const el=document.createElement(kind==="image"?"img":kind==="audio"?"audio":"video");
    el.onerror=()=>{URL.revokeObjectURL(url);reject(Error("无法读取 "+file.name));};
    el.onload=el.onloadedmetadata=()=>{
      const length=kind==="image"?3:el.duration;
      if (!Number.isFinite(length)||!length) return el.onerror();
      resolve({url,file,name:file.name,kind,from:0,to:length,length});
    };
    el.src=url;
  });
}
export function tween(m,t){
  const keys=m.keys??[];
  if(!keys.length)return m;
  const left=keys.findLast(k=>k.t<=t)??keys[0],right=keys.find(k=>k.t>=t)??keys.at(-1);
  const u=(t-left.t)/(right.t-left.t||1);
  const result={...m};
  for(const prop of ["x","y","scale","rotate","opacity"]) result[prop]=left[prop]+u*(right[prop]-left[prop]);
  return result;
}
export function envelope([a,b,m],t) {
  return Math.max(0,Math.min(1,m.fadeIn?(t-a)/m.fadeIn:1,m.fadeOut?(b-t)/m.fadeOut:1));
}
function drawCaption(ctx,c,w,h){
  const size=w*c.size/100;
  ctx.save();ctx.font="600 "+size+"px sans-serif";ctx.textAlign="center";ctx.textBaseline="middle";
  const lines=[""];
  for(const char of c.text){
    if(ctx.measureText(lines.at(-1)+char).width>w*.92)lines.push("");
    lines[lines.length-1]+=char;
  }
  const first=clamp(h*c.position/100-(lines.length-1)*size*.65,size*.65,Math.max(size*.65,h-size*.65-(lines.length-1)*size*1.3));
  lines.forEach((text,i)=>{
    const y=first+i*size*1.3,width=ctx.measureText(text).width;
    if(c.back){ctx.fillStyle="#000b";ctx.fillRect((w-width)/2-size*.25,y-size*.62,width+size*.5,size*1.24);}
    if(c.stroke){ctx.strokeStyle="black";ctx.lineWidth=size*.12;ctx.strokeText(text,w/2,y);}
    ctx.fillStyle=c.color;ctx.shadowColor="black";ctx.shadowBlur=3;ctx.fillText(text,w/2,y);
  });
  ctx.restore();
}

// A decoder per active source, shared by the canvas preview and range recorder.
export function compositor(canvas,refresh,output) {
  const ctx=canvas.getContext("2d"), pool=new Map();
  let audio;
  const w=canvas.width,h=canvas.height;
  function decoder(m,slot){
    const key=slot+m.url;
    if(!pool.has(key)){
      const el=document.createElement(m.kind==="image"?"img":m.kind==="audio"?"audio":"video");
      el.playsInline=true;el.preload="auto";el.muted=true;
      el.onloadeddata=el.onload=el.onseeked=refresh;
      el.src=m.url;
      const item={el};
      if(m.kind!=="image" && !/^https?:/i.test(m.url)){
        const context=output?.context??(audio??=new AudioContext());
        item.gain=context.createGain();
        context.createMediaElementSource(el).connect(item.gain).connect(output??context.destination);
      }
      pool.set(key,item);
    }
    return pool.get(key);
  }
  function paint(doc,t,playing,muted,speed=1){
    const active=new Set();
    ctx.fillStyle="black";ctx.fillRect(0,0,w,h);
    function layer(part,slot,alpha=1,shift=0,wipe=1,when=t,audio=1){
      const [a,b,raw]=part,m=tween(raw,when-a);
      const {el,gain}=decoder(m,slot);
      active.add(el);
      const fade=envelope(part,when);
      if(m.kind!=="image"){
        const target=sourceTime(part,when);
        const rate=(m.to-m.from)/(b-a)*speed;
        const linear=playing && !m.reverse && !m.freeze && (!m.curve || m.curve==="线性") && rate>=.25 && rate<=4;
        el.muted=muted||!!m.mute||!linear;
        const volume=(m.volume??1)*fade*audio;
        if(gain)gain.gain.value=volume;
        else el.volume=clamp(volume,0,1);
        if(el.readyState>=1 && !el.seeking && Math.abs(el.currentTime-target)>(linear ? .085 : .012))el.currentTime=target;
        if(linear){
          el.playbackRate=rate;
          if(el.paused && !el.ended)el.play().catch(()=>{});
        }else if(!el.paused) el.pause();
        if(m.kind==="audio"||el.readyState<2)return;
      }
      const sw=el.videoWidth||el.naturalWidth,sh=el.videoHeight||el.naturalHeight;
      if(!sw||!sh)return;
      ctx.save();
      ctx.beginPath();ctx.rect(0,0,w*wipe,h);ctx.clip();
      const f=when-a;
      const motion=m.motion?.[Math.min(m.motion.length-1,Math.max(0,Math.round(f*m.motionRate)))]??[0,0];
      ctx.translate(w*(.5+(m.x||0)/100+shift+motion[0]),h*(.5+(m.y||0)/100+motion[1]));
      ctx.rotate((m.rotate||0)*Math.PI/180);
      const crop=m.crop || sw/sh,cw=Math.min(sw,sh*crop),ch=cw/crop;
      const scale=Math.min(w/cw,h/ch)*(m.scale??100)/100;
      const dw=cw*scale,dh=ch*scale;
      if(m.mask==="圆形"){ctx.beginPath();ctx.arc(0,0,Math.min(dw,dh)/2,0,Math.PI*2);ctx.clip();}
      if(m.mask==="椭圆"){ctx.beginPath();ctx.ellipse(0,0,dw/2,dh/2,0,0,Math.PI*2);ctx.clip();}
      ctx.globalAlpha=alpha*fade*(m.opacity??100)/100;
      const look=filterAt(doc.looks,t,m.filter);
      ctx.filter=(look==="none"?"":look+" ")+"brightness("+(m.light??100)+"%) contrast("+(m.contrast??100)+"%) saturate("+(m.saturation??100)+"%) hue-rotate("+(m.hue??0)+"deg)";
      ctx.drawImage(el,(sw-cw)/2,(sh-ch)/2,cw,ch,-dw/2,-dh/2,dw,dh);
      ctx.restore();
    }
    const index=doc.parts.findIndex(([a,b])=>t>=a&&t<b);
    const current=doc.parts[index]??doc.parts.at(-1);
    const tr=doc.transitions.find(j=>t>=j.before-j.seconds/2 && t<j.at+j.seconds/2);
    const i=tr?doc.parts.findIndex(([a])=>a===tr.at):-1;
    if(i>0){
      const p=clamp(.5+(t<tr.at?t-tr.before:t-tr.at)/tr.seconds,0,1);
      const cross=["叠化","擦除","滑动"].includes(tr.kind);
      const gain=x=>tr.power?Math.sqrt(x):x;
      const prev=doc.parts[i-1],next=doc.parts[i];
      layer(prev,"a"+((i-1)%2),1,tr.kind==="滑动"?-p:0,1,Math.min(t,tr.before-.001),gain(1-p));
      layer(next,"a"+i%2,cross?(tr.kind==="叠化"?p:1):+(p>=.5),tr.kind==="滑动"?1-p:0,tr.kind==="擦除"?p:1,Math.max(tr.at,t),gain(p));
      if(!cross){
        ctx.save();const amount=1-Math.abs(p*2-1);
        if(tr.kind==="模糊"){ctx.filter="blur("+amount*18+"px)";ctx.drawImage(canvas,0,0);}
        else {ctx.globalAlpha=amount;ctx.fillStyle=tr.kind==="淡白"?"white":"black";ctx.fillRect(0,0,w,h);}
        ctx.restore();
      }
    }else if(index>=0 || t>=current[1])layer(current,"a"+(index<0?(doc.parts.length-1)%2:index%2));
    for(const track of doc.layers)if(t>=track[0]&&t<track[1])layer(track,track[2].id);
    for(const {el} of pool.values())if(!active.has(el))el.pause?.();
    for(const c of doc.captions)if(t>=c.start&&t<c.end)drawCaption(ctx,c,w,h);
  }
  function dispose(){audio?.close();for(const {el} of pool.values()){el.onloadeddata=el.onload=el.onseeked=null;el.pause?.();el.removeAttribute("src");el.load?.();}pool.clear();}
  async function prepare(doc,t,signal){
    for(let i=0;i<200;i++){
      signal.throwIfAborted();
      paint(doc,t,false,true);
      const elements=Array.from(pool.values(),item=>item.el);
      if(elements.some(el=>el.error))throw Error("素材解码失败");
      if(elements.every(el=>el.tagName==="IMG"?el.complete:el.readyState>=2&&!el.seeking))return;
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    throw Error("素材读取超时");
  }
  return {paint,dispose,prepare,resume:()=>audio?.resume()};
}
