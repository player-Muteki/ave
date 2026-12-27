import { useEffect, useState } from "react";
import { Check, QrCode, Smartphone } from "lucide-react";
import QRCode from "qrcode";
import { clock, message, type Run } from "./ui.js";
import type {NativeV4Result as Result} from "@ave/contracts";
import type { Status } from "@ave/client-sdk";
type Device = Result<"device.list">[number];
export type Catalog = Result<"model.catalog">;
export function Settings({ status, catalog, update, run, remote, devicesOnly }: {
  devicesOnly?: boolean;
  remote?: boolean;
  status: Status; catalog?: Catalog; update(catalog: Catalog): void; run: Run;
}) {
  const [tab, setTab] = useState<"models" | "devices">(remote ? "devices" : "models");
  const [workers, setWorkers] = useState<Result<"worker.list">>([]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [invite, setInvite] = useState<{ qr: string; expires: number }>();
  const [role, setRole] = useState<Device["role"]>("viewer");
  const [changing, setChanging] = useState(false);
  const signing = status.signing;
  const missing = catalog?.preferred && !catalog.models.some(m => m.id === catalog.preferred);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!status.connected) return;
    const refresh = () => void window.ave.call("device.list", {}).then(setDevices).catch(e => setError(message(e)));
    refresh();
    void window.ave.call("worker.list", {}).then(setWorkers).catch(e => setError(message(e)));
    return window.ave.onEvent(e => {
      if (e.kind === "devices") { refresh(); setInvite(undefined); }
    });
  }, [status.connected]);
  useEffect(() => {
    if (!invite) return;
    const expiry = setTimeout(() => setInvite(undefined), Math.max(0, invite.expires - Date.now()));
    return () => clearTimeout(expiry);
  }, [invite]);

  function login(method: "browser" | "device_code") {
    setError("");
    void window.ave.call("model.login", { method }).then(update).catch(e => setError(message(e)));
  }
  const titles = { models: "模型与登录", devices: "手机与设备" } as const;
  return <>
    {!remote && <div className="segment">
      {(Object.keys(titles) as (keyof typeof titles)[]).map(t => <button key={t} aria-pressed={t === tab} onClick={() => setTab(t)}>{titles[t]}</button>)}
    </div>}
    {tab === "models" ? <>
      <div className="setting">
        <h3>ChatGPT 套餐</h3>
        <p>通过 Pi 登录。账号凭据仅保存在这台电脑的系统凭据库。</p>
        {catalog?.subscription ? <div className="actions"><Check/>已登录<span className="grow"/>
          <button className="outline" onClick={() => run(async () => update(await window.ave.call("model.logout", {})))}>退出登录</button></div>
        : signing ? <div className="actions">等待登录完成 <button onClick={() => run(() => window.ave.call("model.cancel", {}))}>取消登录</button></div>
          : <div className="actions"><button className="primary" onClick={() => login("browser")}>在浏览器登录</button>
            <button className="outline" onClick={() => login("device_code")}>使用设备码</button></div>}
      </div>
      <div className="setting">
        <h3>工作站默认模型</h3>
        {catalog && (catalog.models.length > 0 || catalog.preferred) ? <>
          <p>手机发起的新对话和桌面的默认选择使用此模型。指定模型不可用时会停止请求。</p>
          <select aria-label="工作站默认模型" value={catalog.preferred ?? ""} disabled={changing || signing || !status.connected}
            onChange={event => {
              const preferred = event.target.value || null;
              setChanging(true);
              run(async () => {
                try { update(await window.ave.call("model.prefer", { preferred })); }
                finally { setChanging(false); }
              });
            }}>
            <option value="">自动选择 · {catalog.automatic ?? "不可用"}</option>
            {missing && <option value={catalog.preferred!} disabled>已指定的模型不可用</option>}
            {catalog.models.map(m => <option key={m.id} value={m.id}>
              {m.provider === "ave-local" ? "本机" : m.provider} · {m.label}{m.vision ? " · 视觉" : ""}
            </option>)}
          </select>
          {missing && <p className="error">请恢复原有配置或重新选择。切换前不会向其他模型发送请求。</p>}
        </> : <p>{catalog ? "尚未配置。也可通过本机命令行添加 API 密钥或本地模型。" : "无法读取模型目录，请检查系统凭据库。"}</p>}
      </div>
      <div className="setting"><h3>视觉与音频</h3>
        {!workers.length && <p>未配置处理模型。</p>}
        {workers.map(w => <div className="setting-row" key={w.id}>
          <span>{w.label}<small>{w.scope === "local" ? "本机" : w.destination}</small></span>
          <span>{w.verified ? "本次启动已实测" : "尚未实测"}</span>
        </div>)}
      </div>
    </> : <>
      {!devicesOnly && <div className="setting">
        <label className="toggle"><input type="checkbox" checked={status.lan} disabled={changing}
          onChange={e => {
            const value = e.target.checked; setInvite(undefined); setChanging(true);
            run(() => window.ave.lan(value).finally(() => setChanging(false)));
          }}/>
          允许同一局域网内的设备连接</label>
        <p>仅在可信网络开启。{status.relayConfigured ? "已配置跨网加密中继。" : "当前没有配置跨网中继。"}</p>
        <div className="actions"><select value={role} aria-label="手机权限" onChange={e => {
          setInvite(undefined); setRole(e.target.value as Device["role"]);
        }}>
          <option value="viewer">只读审片</option><option value="operator">指挥与审批</option>
        </select>
          <button disabled={changing || (!status.lan && !status.relayConfigured)} className="primary" onClick={() => run(async () => {
            const ticket = await window.ave.call("device.invite", { role });
            const qr = await QRCode.toDataURL(JSON.stringify(ticket), { margin: 4, width: 320, errorCorrectionLevel: "M" });
            setInvite({ qr, expires: ticket.expiresAt });
          })}><QrCode/>{invite ? "刷新配对码" : "生成配对码"}</button>
        </div>
        {invite && <figure><img width={268} height={268} src={invite.qr} alt="手机端扫描一次性配对码"/>
          <figcaption>请用 AVE 手机端扫码。仅可使用一次，{clock(invite.expires)} 失效。</figcaption></figure>}
      </div>}
      <div className="setting"><h3>已配对设备</h3>
        {!devices.length && <p>暂无设备。</p>}
        {devices.map(device => <div className="setting-row" key={device.id}><Smartphone/>
          <span>{device.name}<small>{device.role === "operator" ? "指挥与审批" : "只读审片"}</small></span>
          <span className="grow"/><button className="danger" onClick={() => run(() => window.ave.call("device.revoke", { device: device.id }))}>吊销权限</button>
        </div>)}
      </div>
    </>}
    {error && <p className="error" role="alert">{error}</p>}
  </>;
}

