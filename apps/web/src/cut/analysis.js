import {sourceTime,clamp} from "./sequence.js";
export function saveSrt(captions){
  function stamp(n){
    const ms=Math.round(n*1000);
    return [Math.floor(ms/3600000),Math.floor(ms/60000)%60,Math.floor(ms/1000)%60]
      .map(v=>String(v).padStart(2,"0")).join(":")+","+String(ms%1000).padStart(3,"0");
  }
  const text=captions.map((c,i)=>[i+1,stamp(c.start)+" --> "+stamp(c.end),c.text].join("\n")).join("\n\n");
  const a=document.createElement("a");a.href=URL.createObjectURL(new Blob([text],{type:"text/plain;charset=utf-8"}));
  a.download="字幕.srt";a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000);
}

// Search adjacent low-resolution frames for a short translation. Global samples
// estimate camera shake; centre samples follow the subject for auto-framing.
export async function analyze(part,follow){
  const [a,b,m]=part,el=document.createElement("video");
  el.muted=true;el.src=m.url;
  const wait=event=>new Promise((resolve,reject)=>{el["on"+event]=resolve;el.onerror=()=>reject(Error("无法读取素材"));});
  const canvas=document.createElement("canvas");canvas.width=128;canvas.height=72;
  const ctx=canvas.getContext("2d",{willReadFrequently:true});
  const rate=Math.min(12,240/(b-a)),path=[[0,0]];
  try{
    await wait("loadeddata");
    let prev;
    for(let i=0;i<(b-a)*rate;i++){
      el.currentTime=sourceTime(part,a+i/rate);await wait("seeked");
      ctx.drawImage(el,0,0,128,72);
      const pixels=ctx.getImageData(0,0,128,72).data;
      if(prev){
        let best=Infinity,dx=0,dy=0;
        const [x,y]=path.at(-1),cx=64+Math.round(x),cy=36+Math.round(y);
        for(let v=-5;v<=5;v++)for(let u=-5;u<=5;u++){
          let score=(u*u+v*v)*4;
          for(let j=6;j<66;j+=2)for(let k=6;k<122;k+=2){
            if(follow&&(Math.abs(k-cx)>16||Math.abs(j-cy)>13))continue;
            score+=Math.abs(prev[(j*128+k)*4+1]-pixels[((j+v)*128+k+u)*4+1]);
          }
          if(score<best){best=score;dx=u;dy=v;}
        }
        path.push([x+dx,y+dy]);
      }
      prev=pixels;
    }
    const motion=path.map((point,i)=>point.map((n,axis)=>{
      const window=path.slice(Math.max(i-4,0),i+5);
      const target=follow?0:window.reduce((s,p)=>s+p[axis],0)/window.length;
      return (target-n)/(axis?72:128);
    }));
    return {motion,motionRate:rate,scale:Math.max(m.scale??100,110)};
  }finally{el.removeAttribute("src");el.load();}
}

let transcriber;
async function loadSpeech(){
  const desktop=location.protocol==="ave:";
  const path=desktop ? "/speech/" : "/node_modules/@huggingface/transformers/dist/";
  const {pipeline,env}=await import("./speech/transformers.min.js");
  if(desktop)env.useBrowserCache=false;
  env.allowRemoteModels=false;env.allowLocalModels=true;
  env.localModelPath=desktop ? "/speech/models/" : "/.local-models/";
  env.backends.onnx.wasm.wasmPaths=location.origin+path;
  env.backends.onnx.wasm.numThreads=1;
  return pipeline("automatic-speech-recognition","Xenova/whisper-tiny",{device:"wasm",dtype:"q8",local_files_only:true});
}
export async function recognize([a,b,m]){
  if(m.reverse||m.freeze||m.curve && m.curve!=="线性")throw Error("请先切回正向线性播放");
  let buffer;
  try{
    const bytes=await (await fetch(m.url)).arrayBuffer();
    buffer=await new OfflineAudioContext(1,1,16000).decodeAudioData(bytes);
  }catch{throw Error("没有可解码的音轨");}
  const samples=buffer.getChannelData(0).slice(Math.round(m.from*16000),Math.round(m.to*16000));
  if(!samples.length||!samples.some(v=>Math.abs(v)>.005))throw Error("这段没有可识别的声音");
  transcriber??=loadSpeech().catch(error=>{console.warn(error.message);transcriber=null;throw Error("本地语音模型未就绪");});
  const model=await transcriber;
  const result=await model(samples,{language:"chinese",task:"transcribe",return_timestamps:true,chunk_length_s:25,stride_length_s:4});
  const segments=result.chunks?.length?result.chunks:[{text:result.text,timestamp:[0,null]}];
  const map=t=>a+clamp(t/(m.to-m.from),0,1)*(b-a);
  const captions=[];
  for(const {text,timestamp:[from,to]} of segments){
    const start=Math.max(captions.at(-1)?.end??a,map(from??0)),end=to==null?b:map(to);
    if(text.trim()&&end>start)captions.push({type:"subtitle",id:crypto.randomUUID(),start,end,text:text.trim(),position:84,color:"#ffffff",size:4.5});
  }
  if(!captions.length)throw Error("未识别到人声");
  return captions;
}
