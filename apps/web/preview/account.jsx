import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CircleUserRound, Ellipsis, LogOut, Palette, Send, Settings } from "lucide-react";
import { Preferences, HelpMenu } from "../src/preferences.tsx";
import { Modal } from "../src/ui.tsx";


const photo = import.meta.glob("./account-local.png", { eager: true, import: "default" })["./account-local.png"];
const key = "ave.preview.profile";
function initial() {
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (saved?.name) return saved;
  } catch {}
  return { name: import.meta.env.VITE_AVE_PREVIEW_NAME || "Ave" };
}

function Avatar({ profile }) {
  if (profile.image) return <img className="account-photo" alt="" src={profile.image}/>;
  return photo ? <span aria-hidden className="account-photo" style={{ backgroundImage: 'url("' + photo + '")' }}/>
    : <CircleUserRound aria-hidden/>;
}

function Profile({ profile, save }) {
  const [draft, setDraft] = useState(profile);
  const [error, setError] = useState("");
  const file = useRef(null);
  function choose(e) {
    const image = e.target.files[0];
    if (!image) return;
    e.target.value = "";
    if (!/^image\/(jpeg|png|webp)$/.test(image.type) || image.size > 2 * 1024 ** 2) {
      setError("请选用 2 MB 以内的 JPG、PNG 或 WebP 图片。");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => { setDraft(old => ({ ...old, image: reader.result })); setError(""); };
    reader.onerror = () => setError("无法读取图片");
    reader.readAsDataURL(image);
  }
  return <form className="form" onSubmit={e => {
    e.preventDefault();
    try { save({ ...draft, name: draft.name.trim() }); }
    catch { setError("浏览器存储空间不足，请换一张较小的图片。"); }
  }}>
    <div className="account-edit">
      <Avatar profile={draft}/>
      <input type="file" hidden ref={file} accept="image/jpeg,image/png,image/webp" onChange={choose}/>
      <button type="button" className="outline" onClick={() => file.current.click()}>更换头像</button>
      {draft.image && <button type="button" onClick={() => setDraft({name:draft.name})}>恢复默认</button>}
    </div>
    <label>显示名称<input data-focus maxLength={48} value={draft.name} onChange={e => setDraft({...draft,name:e.target.value})}/></label>
    {error && <span role="alert" className="error">{error}</span>}
    <footer><button className="primary" disabled={!draft.name.trim()}>保存</button></footer>
  </form>;
}

export function Account({ preferences, page, setPage, light, setLight, signedIn, sign, remote }) {
  const [profile, setProfile] = useState(initial);
  const [panel, show] = useState("");
  const [invited, invite] = useState(false);
  const menu = useRef(null);
  const trigger = useRef(null);
  function close() { show(""); if (!page) trigger.current?.focus(); }
  function pick(name) {
    menu.current?.hidePopover();
    trigger.current?.focus();
    if (name === "设置") setPage("账户");
    else if (name === "个性化") setPage("外观");
    else if (name === "键盘快捷键") setPage(name);
    else if (name === "设置远程连接") remote();
    else { invite(false); show(name); }
  }
  useEffect(() => {
    function shortcut(e) {
      if (!signedIn || document.querySelector("dialog[open]")) return;
      if ((e.metaKey || e.ctrlKey) && e.key === ",") { e.preventDefault(); pick("设置"); }
      if ((e.metaKey || e.ctrlKey) && e.key === "/") { e.preventDefault(); pick("键盘快捷键"); }
    }
    window.addEventListener("keydown", shortcut, true);
    return () => window.removeEventListener("keydown", shortcut, true);
  }, [signedIn, remote]);
  if (!signedIn && !page) return <button className="nav-settings" data-stay onClick={() => sign(true)}><CircleUserRound/>登录</button>;
  return <>
    <button className="nav-settings account-trigger" data-stay ref={trigger} popoverTarget="account-menu"
      onClick={e => {
        const box = e.currentTarget.getBoundingClientRect();
        const style = menu.current.style;
        style.left = Math.max(4,box.left-4)+"px";
        style.bottom = (innerHeight-box.top+5)+"px";
        style.width = (box.width+8)+"px";
        style.maxHeight = Math.max(100,box.top-12)+"px";
      }}>
      <Avatar profile={profile}/><span className="truncate">{profile.name}</span><Ellipsis aria-hidden/>
    </button>
    <div id="account-menu" ref={menu} popover="auto" onKeyDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
      <button className="account-identity" onClick={() => pick("个人资料")}>
        <Avatar profile={profile}/><span className="truncate">{profile.name}<small>Pro</small></span>
      </button>
      <hr/>
      <button onClick={() => pick("邀请好友")}><Send/>邀请好友</button>
      <button onClick={() => pick("个性化")}><Palette/>个性化</button>
      <button onClick={() => pick("个人资料")}><CircleUserRound/>个人资料</button>
      <button onClick={() => pick("设置")}><Settings/>设置<kbd aria-hidden="true">⌘,</kbd></button>
      <hr/>
      <HelpMenu pick={pick}/>
      <button onClick={() => pick("退出登录")}><LogOut/>退出登录</button>
    </div>
    {page && createPortal(<Preferences {...preferences} plan="Pro" profile={profile} avatar={<Avatar profile={profile}/>}
      edit={()=>show("个人资料")} initial={page} light={light} setLight={setLight}
      close={()=>{setPage(""); trigger.current?.focus();}}/>, document.body)}
    {panel && createPortal(<div onClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
      <Modal title={panel} close={close}>
        {panel === "个人资料" && <Profile profile={profile} save={next => {
          localStorage.setItem(key, JSON.stringify(next)); setProfile(next); close();
        }}/>}
        {panel === "邀请好友" && (invited ? <p role="status">已模拟邀请</p> :
          <form className="form" onSubmit={e=>{e.preventDefault();invite(true);}}>
            <label>好友邮箱<input data-focus required type="email"/></label>
            <footer><button className="primary">邀请</button></footer>
          </form>)}
        {panel === "新功能" && <div className="form"><h3>视频批注</h3><p>在监看中点选画面或拖框，批注可以发到项目中的已有对话或新聊天。</p></div>}
        {panel === "用户指南" && <div className="form">
          <details><summary>如何新建项目？</summary>点击侧栏「项目」右侧的加号。</details>
          <details><summary>如何导入素材？</summary>点击输入框左下角的加号选择文件。</details>
          <details><summary>如何查看任务？</summary>点击侧栏「任务」，选择任务可回到对应会话。</details>
        </div>}
        {panel === "退出登录" && <div className="form"><p>退出 {profile.name}？</p>
          <footer><button data-focus onClick={close}>取消</button><button className="danger" onClick={()=>{close();sign(false);}}>退出登录</button></footer>
        </div>}
      </Modal>
    </div>, document.body)}
  </>;
}
