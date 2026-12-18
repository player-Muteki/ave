import {useLayoutEffect,useRef} from "react";
import {createPortal} from "react-dom";
import {compositor,clamp} from "./sequence.js";

export function Program({player,transport,doc,duration,time,speed,muted,tick,play,session}){
  const canvas=useRef(null),latest=useRef();
  latest.current={doc,duration,speed,muted};
  useLayoutEffect(()=>{
    const source=player.current;
    source.pause();
    const node=canvas.current;
    const ratio=Math.min(1,1280/Math.max(source.videoWidth,source.videoHeight));
    node.width=Math.round(source.videoWidth*ratio);node.height=Math.round(source.videoHeight*ratio);
    let current=clamp(session.time??time,0,duration),playing=false,stop=Infinity,frame,last,painted=-1;
    const renderer=compositor(node,()=>{if(!playing)draw();});
    function draw(){
      const {doc,muted,speed}=latest.current;
      renderer.paint(doc,current,playing,muted,speed);
      painted=current;
    }
    function pause(){playing=false;play(false);cancelAnimationFrame(frame);draw();}
    function seek(t){current=clamp(t,0,latest.current.duration);pause();tick(current);}
    function step(now){
      const {doc,duration,speed}=latest.current;
      current+=Math.max(0,now-last)*speed/1000;last=now;
      const next=doc.parts.find(([,end])=>end>current);
      if(next)current=Math.max(next[0],current);
      if(!next||current>=Math.min(duration,stop))return seek(Math.min(stop,doc.parts.at(-1)[1]));
      if(current-painted>=1/doc.fps || current<painted){draw();tick(current);}
      frame=requestAnimationFrame(step);
    }
    function start(from,to=Infinity){
      cancelAnimationFrame(frame);
      if(from!=null)current=from;
      else if(current>=latest.current.doc.parts.at(-1)[1]-.001)current=0;
      renderer.resume();stop=to;playing=true;play(true);last=performance.now();draw();frame=requestAnimationFrame(step);
    }
    transport.current={time:()=>current,seek,pause,start,toggle:()=>playing?pause():start(),draw:()=>{if(!playing)draw();},node};
    seek(current);
    return ()=>{
      session.time=current;transport.current=null;cancelAnimationFrame(frame);renderer.dispose();
      play(false);tick(source.currentTime);
    };
  },[session]);
  useLayoutEffect(()=>{if(transport.current.time()>duration)transport.current.seek(duration);else transport.current?.draw();},[doc,muted]);
  return createPortal(<canvas className="program-screen" ref={canvas} onClick={()=>transport.current.toggle()}/>,player.current.parentElement);
}
