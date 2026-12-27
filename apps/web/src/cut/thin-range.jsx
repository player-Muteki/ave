import {useRef,useState} from "react";
import "./thin-range.css";

export function ThinRange({label,value,valueText,min,max,step,set}){
  const gesture=useRef(null);
  const [phase,animate]=useState("idle");
  const ratio=max>min ? Math.max(0,Math.min(1,(value-min)/(max-min))) : 1;
  function release(){
    gesture.current=null;
    const motion=window.matchMedia("(prefers-reduced-motion:no-preference)").matches;
    animate(state=>state==="drag" && motion?"release":"idle");
  }
  return <label className="studio-range">{label}
    <span className="liquid-track" data-phase={phase} style={{"--level":ratio*100+"%"}}>
      <input type="range" aria-label={label} aria-valuetext={valueText} {...{min,max,step,value}}
        onPointerDown={e=>{
          if(e.button!==0||!e.isPrimary)return;
          e.currentTarget.setPointerCapture(e.pointerId);
          gesture.current=Symbol();
          animate("drag");
        }}
        onLostPointerCapture={release} onPointerCancel={release} onBlur={release}
        onChange={e=>set(+e.target.value,gesture.current)}/>
      <span className="liquid-bed" aria-hidden="true">
        <span className="liquid-fill"/>
        <span className="liquid-drop" onAnimationEnd={()=>animate(state=>state==="release"?"idle":state)}/>
      </span>
    </span>
    <output>{valueText}</output>
  </label>;
}
