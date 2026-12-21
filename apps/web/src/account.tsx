import { type ChangeEvent, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CircleUserRound, Ellipsis, LogOut, Palette, Send, Settings } from "lucide-react";
import { Modal } from "./ui.js";
import { Preferences, HelpMenu, type PreferencesData } from "./preferences.js";
import "./account.css";

type ProfileData = { name: string; image?: string; photo?: string };
const key = "ave.local.profile";
function initial(): ProfileData {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    if (saved?.name) return saved;
  } catch {}
  return { name: "Ave" };
}

function Avatar({ profile }: { profile: ProfileData }) {
  const photo = profile.photo;
  if (profile.image) return <img className="account-photo" alt="" src={profile.image}/>;
  return photo ? <span aria-hidden className="account-photo" style={{ backgroundImage: 'url("' + photo + '")' }}/>
    : <CircleUserRound aria-hidden/>;
}

function Profile({ profile, save }: { profile: ProfileData; save(value: ProfileData): void }) {
  const [draft, setDraft] = useState(profile);
  const [error, setError] = useState("");
  const file = useRef<HTMLInputElement>(null);
  function choose(e: ChangeEvent<HTMLInputElement>) {
    const image = e.target.files?.[0];
    if (!image) return;
    e.target.value = "";
    if (!/^image\/(jpeg|png|webp)$/.test(image.type) || image.size > 2 * 1024 ** 2) {
      setError("请选用 2 MB 以内的 JPG、PNG 或 WebP 图片。");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => { setDraft(old => ({ ...old, image: String(reader.result) })); setError(""); };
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
      <button type="button" className="outline" onClick={() => file.current?.click()}>更换头像</button>
      {draft.image && <button type="button" onClick={() => setDraft({...draft,image:undefined})}>恢复默认</button>}
    </div>
    <label>显示名称<input data-focus maxLength={48} value={draft.name} onChange={e => setDraft({...draft,name:e.target.value})}/></label>
    {error && <span role="alert" className="error">{error}</span>}
    <footer><button className="primary" disabled={!draft.name.trim()}>保存</button></footer>
  </form>;
}

export function DesktopAccount({ preferences, page, setPage, light, setLight, signedIn, sign, remote }: {
  preferences: PreferencesData; page: string; setPage(page:string): void; light: boolean; setLight(light: boolean): void; signedIn: boolean;
  sign(value: boolean): void; remote(): void;
}) {
  const [profile, setProfile] = useState(initial);
  useEffect(() => {
    const desktop = window.ave as typeof window.ave & { profileName?(): Promise<string> };
    desktop.profileName?.().then(name => {
      if (!localStorage.getItem(key)) setProfile({ name });
    }).catch(() => {});
  }, []);
  const [panel, show] = useState("");
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  function close() { show(""); if (!page) trigger.current?.focus(); }
  function pick(name: string) {
    menu.current?.hidePopover();
    trigger.current?.focus();
    if (name === "设置") setPage("账户");
    else if (name === "个性化") setPage("外观");
    else if (name === "键盘快捷键") setPage(name);
    else if (name === "设置远程连接") setPage("远程连接");
    else if (name === "邀请好友") remote();
    else show(name);
  }
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (document.querySelector("dialog[open]")) return;
      if ((e.metaKey || e.ctrlKey) && e.key === ",") { e.preventDefault(); pick("设置"); }
      if ((e.metaKey || e.ctrlKey) && e.key === "/") { e.preventDefault(); pick("键盘快捷键"); }
    }
    window.addEventListener("keydown", shortcut, true);
    return () => window.removeEventListener("keydown", shortcut, true);
  }, [remote, setPage]);

  return <>
    <div className="nav-settings">
      <button className="account-trigger" data-stay title="设置" aria-label="打开设置" onClick={()=>setPage("常规")}>
        <Avatar profile={profile}/><span className="truncate">{profile.name}</span>
      </button>
      <button data-stay ref={trigger} aria-label="账户菜单" popoverTarget="account-menu"
      onClick={e => {
        const box = e.currentTarget.parentElement!.getBoundingClientRect();
        const style = menu.current!.style;
        style.left = Math.max(4,box.left-4)+"px";
        style.bottom = (innerHeight-box.top+5)+"px";
        style.width = Math.max(230,box.width+8)+"px";
        style.maxHeight = Math.max(100,box.top-12)+"px";
      }}>
        <Ellipsis aria-hidden/>
      </button>
    </div>
    <div id="account-menu" ref={menu} popover="auto" onKeyDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
      <button className="account-identity" onClick={() => pick("个人资料")}>
        <Avatar profile={profile}/><span className="truncate">{profile.name}<small>{signedIn ? "ChatGPT" : "本机"}</small></span>
      </button>
      <hr/>
      <button onClick={() => pick("邀请好友")}><Send/>邀请好友</button>
      <button onClick={() => pick("个性化")}><Palette/>个性化</button>
      <button onClick={() => pick("个人资料")}><CircleUserRound/>个人资料</button>
      <button onClick={() => pick("设置")}><Settings/>设置<kbd aria-hidden="true">⌘,</kbd></button>
      <hr/>
      <HelpMenu pick={pick}/>
      {signedIn ? <button onClick={() => pick("退出登录")}><LogOut/>退出登录</button>
        : <button onClick={() => pick("设置")}><CircleUserRound/>登录</button>}
    </div>
    {page && createPortal(<Preferences {...preferences} profile={profile} avatar={<Avatar profile={profile}/>}
      edit={()=>show("个人资料")} initial={page} light={light} setLight={setLight}
      close={()=>setPage("")}/>, document.body)}
    {panel && createPortal(<div onClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
      <Modal title={panel} close={close}>
        {panel === "个人资料" && <Profile profile={profile} save={next => {
          localStorage.setItem(key, JSON.stringify({name: next.name, image: next.image})); setProfile(next); close();
        }}/>}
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
