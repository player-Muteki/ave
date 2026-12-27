import {compositor} from "./sequence.js";

// Record the same composition used by the timeline, with a local audio mix.
export async function renderRange(clip,base,[from,to],signal,original) {
  const intervals=base.parts.map(([a,b])=>[Math.max(a,from),Math.min(b,to)]).filter(([a,b])=>a<b);
  if(!intervals.length) throw Error("选区没有可播放的片段");
  if(!window.MediaRecorder?.isTypeSupported("video/webm")) throw Error("浏览器不支持 WebM 导出");
  const context=new AudioContext(),mix=context.createMediaStreamDestination();
  let stream,recorder,renderer;
  try {
    await context.resume();
    const source=document.querySelector(".clip-panel .program-screen");
    const canvas=document.createElement("canvas");
    canvas.width=original?.videoWidth||source?.width||960;canvas.height=original?.videoHeight||source?.height||540;
    renderer=compositor(canvas,()=>{},mix);
    stream=canvas.captureStream(base.fps);
    stream.addTrack(mix.stream.getAudioTracks()[0]);
    recorder=new MediaRecorder(stream,{mimeType:"video/webm",...(original && {videoBitsPerSecond:Math.min(40000000,Math.max(4000000,canvas.width*canvas.height*6))})});
    const chunks=[];
    recorder.ondataavailable=e=>{if(e.data.size)chunks.push(e.data);};
    const done=new Promise(resolve=>{recorder.onstop=resolve;});
    for(const [start,end] of intervals){
      await renderer.prepare(base,start,signal);
      signal.throwIfAborted();
      if(recorder.state==="inactive")recorder.start();else recorder.resume();
      const begin=performance.now();
      for(let t=start;t<end;t=start+(performance.now()-begin)/1000){
        signal.throwIfAborted();
        renderer.paint(base,t,true,false);
        await new Promise(requestAnimationFrame);
      }
      recorder.pause();
    }
    recorder.stop();await done;
    if(!chunks.length)throw Error("未生成可用画面");
    return new Blob(chunks,{type:"video/webm"});
  } finally {
    if(recorder && recorder.state!=="inactive") recorder.stop();
    renderer?.dispose();
    stream?.getTracks().forEach(t=>t.stop());
    await context.close();
  }
}
