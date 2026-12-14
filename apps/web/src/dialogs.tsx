import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Check, Download, QrCode, Smartphone, TriangleAlert, X } from "lucide-react";
import QRCode from "qrcode";
import { audioExport, linkedDocument, terminal, type Device, type Job, type Project, type Result } from "@ave/contracts";
import { qualityDetails, type LibraryState, type Status } from "@ave/client-sdk";
import { Approval } from "./chat.js";
import { clock, formatBytes, IconButton, message, Modal, StatusLabel, type Run } from "./ui.js";
import { library } from "./library.js";
import { interchangeFormats, subtitleFormats } from "./export-options.js";

export type Dialog = "new" | "branch" | "tasks" | "settings" | "export" | "revise" | "discard" | "quit";
export type Catalog = Result<"model.catalog">;
export type FileActions = {
  busy: boolean;
  saved?: { job: string; part?: "captions" };
  save(job: string, part?: "captions"): void;
};

function Settings({ status, catalog, update, run }: {
  status: Status; catalog?: Catalog; update(catalog: Catalog): void; run: Run;
}) {
  const [tab, setTab] = useState<"models" | "devices">("models");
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
    <div className="segment">
      {(Object.keys(titles) as (keyof typeof titles)[]).map(t => <button key={t} aria-pressed={t === tab} onClick={() => setTab(t)}>{titles[t]}</button>)}
    </div>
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
      <div className="setting">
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
      </div>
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

function Task({ job, p, run, files }: { job: Job; p: Project; run: Run; files: FileActions }) {
  const detail = job.result?.qa && qualityDetails(job.result.qa);
  const report = job.result?.document;
  return <article className="task">
    <div className="actions"><strong>{job.label}</strong><small>v{job.version} · {clock(job.createdAt)}</small>
      <span className="grow"/><StatusLabel value={job.status}/>
      {!terminal(job.status) && job.status !== "waiting" && <IconButton icon={X} label="取消任务"
        onClick={() => run(() => window.ave.call("job.cancel", { job: job.id }))}/>}
    </div>
    {job.status === "waiting" ? <Approval job={job} stale={p.version !== job.version} run={run}/>
      : job.status !== "succeeded" && !job.error && <p>{job.step}</p>}
    {job.error && <p className="error">{job.error}</p>}
    {detail && <div className="actions">
      {detail.lines.length ? <details className="quality">
        <summary>{detail.summary}</summary>
        {detail.lines.map(line => <p key={line}>{line}</p>)}
      </details> : <small>{detail.summary}</small>}
      <small>{formatBytes(Number(job.result!.blob.bytes))}</small>
      {job.input.kind === "export" && job.input.options.burnCaptions !== undefined &&
        <small>{job.input.options.burnCaptions ? "嵌入字幕" : "不嵌入字幕"}</small>}
      <span className="grow"/>
      {job.input.kind === "export" && <button disabled={files.busy} onClick={() => files.save(job.id)}>
        <Download/>{job.result?.qa?.still ? "保存单帧" : "保存成片"}</button>}
      {job.input.kind === "export" && job.result?.sidecar && <>
        <small>{job.result.sidecar.format.toUpperCase()} · {job.result.sidecar.cues} 条</small>
        <button disabled={files.busy} onClick={() => files.save(job.id, "captions")}><Download/>保存字幕</button>
      </>}</div>}
    {report && job.status === "succeeded" && job.approval?.granted && <>
      <div className="actions">
        <small>文件结构已检查 · {formatBytes(Number(job.result!.blob.bytes))}{report.records ? " · " + report.records + " 条" : ""}</small>
        <span className="grow"/>
        <button disabled={files.busy} onClick={() => files.save(job.id)}><Download/>保存 {report.format.toUpperCase()}</button>
      </div>
      {linkedDocument(report.format) && <p>文件不含原片。请在接收端重连素材，引用目录为 ../media/。</p>}
      {report.warnings.length > 0 && <details className="quality">
        <summary>转换提示（{report.warnings.length}）</summary>
        {report.warnings.map((warning, index) => <p key={index}>{warning}</p>)}
      </details>}
    </>}
    {files.saved?.job === job.id && <p role="status">
      {report ? report.format.toUpperCase() + " 已保存" : files.saved.part ? "字幕已保存" : job.result?.qa?.still ? "单帧已保存" : "成片已保存"}
    </p>}
  </article>;
}

const labels: Record<Dialog, string> = {
  new: "新建项目", branch: "新建剪辑分支", tasks: "后台任务", export: "导出成片",
  settings: "工作站设置", revise: "回炉重修", discard: "放弃未保存的精剪改动？", quit: "退出工作站？",
};
export function Dialogs({ name, state, status, catalog, update, close, submit, run, error, quitReason, outputFrame, files, transfer }: {
  name: Dialog; state: LibraryState; status: Status; catalog?: Catalog; update(catalog: Catalog): void;
  quitReason: string; outputFrame: number; files: FileActions; transfer: ReactNode;
  close(): void; submit(data: FormData): Promise<void>; run: Run; error?: string;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState("");
  const [format, setFormat] = useState("h264");
  const lossy = format === "h264" || format === "hevc";
  const still = format === "png";
  const subtitles = subtitleFormats.includes(format);
  const interchange = interchangeFormats.includes(format);
  const document = subtitles || interchange || format === "csv";
  const program = !document && !still;
  const p = state.project;
  function send(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true); setFailure("");
    void submit(new FormData(e.currentTarget)).catch(error => setFailure(message(error))).finally(() => setSubmitting(false));
  }
  const destructive = name === "discard" || name === "quit";
  const action = { new: "创建项目", branch: "创建分支", export: "提交审批", revise: "发送修改意见", discard: "放弃改动", quit: "退出" } as const;
  return <Modal wide={name === "tasks"} title={name === "export" && document ? "导出文件" : labels[name]} close={submitting ? () => {} : close}>
    {name === "settings" ? <Settings status={status} catalog={catalog} update={update} run={run}/>
      : name === "tasks" ? <>
        <h3>{p?.name}</h3>
        {transfer}
        {p && [...state.jobs].sort((a, b) => Number(b.status === "waiting") - Number(a.status === "waiting"))
          .map(job => <Task job={job} key={job.id} run={run} p={p} files={files}/>)}
        {!state.jobs.length && <p className="muted">当前项目还没有后台任务。</p>}
        {state.moreJobs && <button onClick={() => run(() => library.more("jobs"))}>加载较早的任务</button>}
      </> : <form onSubmit={send} className="form">
        {(name === "new" || name === "branch") && <label>{name === "new" ? "项目名称" : "分支名称"}
          <input data-focus name="name" required maxLength={180} pattern=".*\S.*" autoComplete="off"/></label>}
        {name === "new" && <div className="fields">
          <label>画幅<select name="size"><option>1920×1080</option><option>1080×1920</option><option>3840×2160</option>
            <option>2160×3840</option><option>1080×1080</option><option>1280×720</option></select></label>
          <label>帧率<select name="fps" defaultValue="24">{[23.976, 24, 25, 29.97, 30, 50, 59.94, 60].map(n =>
            <option key={n} value={n}>{n} fps</option>)}</select></label>
        </div>}
        {name === "branch" && <p>从当前工程和会话节点分叉，保留原分支。</p>}
        {name === "revise" && <label>希望怎么改？<textarea data-focus name="feedback" rows={5} required maxLength={16000}/></label>}
        {name === "export" && <><p>{p?.name} · 版本 {p?.version} · {p?.timeline.frames} 帧</p>
          <div className={interchange || format === "csv" ? undefined : "fields"}>
            <label>格式<select name="format" data-focus value={format} onChange={e => setFormat(e.currentTarget.value)}>
              <option value="h264">H.264 · MP4</option><option value="hevc">HEVC · MP4</option>
              <option value="prores">ProRes · MOV</option><option value="wav">WAV</option><option value="flac">FLAC</option>
              <option value="png">单帧 · PNG</option>
              <optgroup label="时间线交换">
                {interchangeFormats.map(f => <option key={f} value={f}>{f === "xml" ? "Final Cut Pro 7 · XML" : f.toUpperCase()}</option>)}
                <option value="csv">标记 · CSV</option>
              </optgroup>
              {!!p?.captionCount && <optgroup label="独立字幕">
                {subtitleFormats.map(f => <option key={f} value={f}>字幕 · {f.toUpperCase()}</option>)}
              </optgroup>}
            </select></label>
            {subtitles && <label>字幕轨编号<input name="track" type="number" min="1" max="999999" defaultValue="1" required/></label>}
            {still && <label>颜色位深<select name="depth" defaultValue="16">
              <option value="16">16 位</option><option value="8">8 位</option>
            </select></label>}
            {program && <label>响度目标 (LUFS)
              <input name="lufs" type="number" min="-50" max="-5" step="0.5" placeholder="保留原响度"/>
            </label>}
          </div>
          {p && still && <label>时间线帧号（0–{p.timeline.frames - 1}）
            <input name="frame" type="number" min="0" max={p.timeline.frames - 1} defaultValue={outputFrame} required/>
          </label>}
          {p && program && <details className="export-settings">
            <summary>{lossy ? "帧范围与画质" : "帧范围"}</summary>
            <div className="fields">
              <label>起始帧<input type="number" name="first" min="0" max={p.timeline.frames - 1} placeholder="0"/></label>
              <label>结束帧（含）<input type="number" name="last" min="0" max={p.timeline.frames - 1}
                placeholder={String(p.timeline.frames - 1)}/></label>
            </div>
            <p>从第 0 帧算起。留空时导出整个序列。</p>
            {lossy && <label>编码质量（0–100）<input name="quality" type="number" min="0" max="100"
              placeholder="使用编码器默认值"/></label>}
          </details>}
          {!!p?.captionCount && program && !audioExport(format) && <label>字幕（{p.captionCount} 条）
            <select name="burnCaptions">
              <option value="yes">嵌入可见字幕，与审片预览一致</option>
              <option value="no">不嵌入字幕，导出无字幕版</option>
            </select>
          </label>}
          {!!p?.captionCount && program && <label>另存首条字幕轨
            <select name="captionSidecar">
              <option value="">不另存</option>
              <option value="srt">SRT · SubRip</option>
              <option value="vtt">VTT · WebVTT</option>
            </select>
          </label>}
          {interchange && <p>导出完整序列，文件不含素材。接收端需要重连 ../media/ 下的文件。部分效果和轨道可能无法保留，请查看转换提示。</p>}
          {format === "csv" && <p>导出当前序列的标记、时间码、名称和备注。</p>}
          {subtitles && <p>导出所选字幕轨的全部字幕。SRT 和 VTT 会由 FFmpeg 再次核对时间码。</p>}
          {still && <p>保留可见字幕。审批通过后核对原尺寸单帧的帧号、分辨率和位深。</p>}
          {program && <p>审批通过后由本机编码，FFmpeg 复查所有音视频流和所选字幕。</p>}
          <p>检查通过后可在后台任务里保存。</p></>}
        {destructive && <p><TriangleAlert/> {name === "discard"
          ? "将关闭精剪窗口，回到最近一次保存的版本。" : quitReason + "。退出将中断任务和手机连接。最小化后工作站继续运行。"}</p>}
        {failure && <p className="error" role="alert">{failure}</p>}
        <footer><button type="button" disabled={submitting} onClick={close}>取消</button>
          <button type="submit" className={destructive ? "danger outline" : "primary"} disabled={submitting}>{action[name]}</button>
          {name === "quit" && <button type="button" data-focus className="primary" disabled={submitting}
            onClick={() => run(async () => { await window.ave.minimize(); close(); })}>最小化并继续</button>}
        </footer>
      </form>}
    {error && <p className="error" role="alert">{error}</p>}
  </Modal>;
}
