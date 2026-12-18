import {expect,it,vi} from "vitest";
import {cutSession} from "../src/cut/cut-session.js";
import {connectVersions} from "../src/cut/version-sync.js";

it("restores a project layer by asset reference and stages from the selected parent",async()=>{
  const reference={asset:"source",revision:"r"};
  const clip={reference,id:"source",url:"ave://source",name:"sample"};
  const saved={parts:[[0,2,{reference}]],layers:[[0,1,{reference:{asset:"overlay",revision:"r"}}]],duration:2};
  const panel={base:"original",number:1,latest:"cut",history:[
    {id:"cut",number:2,document:JSON.stringify(saved)}
  ]};
  const call=vi.fn(async(method:string)=>{
    if(method==="version.panel")return panel;
    if(method==="project.get")return {activeBranch:"branch",version:3};
    if(method==="version.capture")return {node:{id:"next",number:3},project:{id:"p"}};
    if(method==="version.draft")return null;
    throw Error(method);
  });
  vi.stubGlobal("window",{ave:{capture:true,call,media:({asset}:{asset:string})=>"ave://"+asset}});
  try{
    const session=cutSession("branch",clip,2);
    connectVersions(session,"p","branch",{current:{}});
    await vi.waitFor(()=>expect(session.read().loading).toBe(false));
    expect(session.current().layers[0][2].url).toBe("ave://overlay");
    const original=session.read().versions.at(-1);
    session.set({history:[original],cursor:0});
    session.save({parts:[[0,2,{...original.parts[0][2],contrast:120}]]},"contrast");
    expect(await session.persist(session.current(),"custom")).toBe(true);
    expect(call).toHaveBeenCalledWith("version.capture",expect.objectContaining({
      parent:"original",expected:"cut",label:"custom"
    }));
    expect(session.current().number).toBe(3);
  }finally{vi.unstubAllGlobals();}
});
