import {ThinRange} from "./thin-range.jsx";
import { Check, Trash2, X, Play } from "lucide-react";
import { IconButton } from "../ui.js";

export function joins(parts) {
  return parts.slice(1).map(([at,end],i)=>{
    const [start,before] = parts[i];
    return {at,before,limit:Math.min(before-start,end-at,3)};
  });
}

export function EffectForm({draft,edit,save,remove,preview,duration,captions,seek}) {
  const sub=draft.type==="subtitle";
  const valid=sub ? draft.text.trim() && draft.start!=="" && draft.start>=0 && draft.end>draft.start && draft.end<=duration &&
    !captions.some(c=>c.id!==draft.id && c.start<draft.end && c.end>draft.start) : draft.seconds>0;
  function field(key,value) { edit({...draft,[key]:value}); }
  return <form className="cut-form" onSubmit={e=>{e.preventDefault();if(valid)save();}}
    onKeyDown={e=>{if(e.key==="Escape"){e.stopPropagation();edit(null);}}}>
    {sub ? <>
      <input autoFocus aria-label="字幕文字" placeholder="输入字幕…" maxLength={120} value={draft.text}
        onChange={e=>field("text",e.target.value)}/>
      <div className="cut-style">
        <select aria-label="字幕位置" value={draft.position} onChange={e=>field("position",+e.target.value)}>
          <option value={14}>顶部</option><option value={50}>居中</option><option value={84}>底部</option>
        </select>
        <select aria-label="字幕字号" value={draft.size} onChange={e=>field("size",+e.target.value)}>
          <option value={3}>小号</option><option value={4.5}>中号</option><option value={6}>大号</option>
        </select>
        <button type="button" aria-pressed={!!draft.stroke} onClick={()=>field("stroke",!draft.stroke)}>描边</button>
        <button type="button" aria-pressed={!!draft.back} onClick={()=>field("back",!draft.back)}>底色</button>
        <input type="color" title="字幕颜色" aria-label="字幕颜色" value={draft.color} onChange={e=>field("color",e.target.value)}/>
      </div>
      <div className="cut-times">
        {["start","end"].map((key,i)=><label key={key}>{i?"至":"从"}
          <input type="number" step="any" min={0} max={duration} aria-label={i?"结束秒数":"开始秒数"} value={draft[key]}
            onChange={e=>field(key,e.target.value===""?"":+e.target.value)}
            onBlur={e=>{if(e.target.value && draft.start<draft.end)seek(+draft.start);}}/>
        </label>)} 秒
      </div>
      {!valid && draft.text.trim() && <small>请检查时间范围，字幕不能重叠</small>}
    </> : <>
      <select aria-label="转场效果" value={draft.kind} onChange={e=>field("kind",e.target.value)}>
        {["淡黑","淡白","模糊","叠化","擦除","滑动"].map(k=><option key={k}>{k}</option>)}
      </select>
      <button type="button" aria-pressed={!!draft.power} onClick={()=>field("power",!draft.power)}>{draft.power?"等功率":"等增益"}</button>
      <IconButton label="预览转场" icon={Play} onClick={preview}/>
      <ThinRange label="转场时长" min={Math.min(.1,draft.limit)} max={draft.limit} step="any"
        value={draft.seconds} valueText={draft.seconds.toFixed(2)+" s"} set={value=>field("seconds",value)}/>
    </>}
    <div className="cut-actions">
      {draft.existing && <IconButton label={sub?"删除字幕":"移除转场"} icon={Trash2} onClick={remove}/>}
      <IconButton label="取消编辑" icon={X} onClick={()=>edit(null)}/>
      <button className="primary" disabled={!valid} aria-label={sub?"保存字幕":"应用转场"}><Check/>{sub?"保存":draft.insert?"分割并应用":"应用"}</button>
    </div>
  </form>;
}
