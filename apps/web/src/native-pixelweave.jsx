import { useCallback, useEffect, useState } from "react";
import { newRequestId } from "./native-export.js";
import {
  pixelweaveAssetForSha,
  pixelweaveEvidenceText,
  pixelweaveLayerRequest,
  pixelweaveMediaRequest,
  pixelweaveNextOrder,
  pixelweaveObserveRequest,
  pixelweavePrepareRequest,
} from "./native-pixelweave.js";

const EMPTY = { x: 0, y: 0, width: 0, height: 0 };
const REGION = { x: 0, y: 0, width: 64, height: 48 };

function RegionFields({ label, value, onChange }) {
  return <fieldset className="pixelweave-region">
    <legend>{label}</legend>
    {["x", "y", "width", "height"].map(key => <label key={key}>{key}
      <input type="number" min="0" max="1024" value={value[key]} onChange={event =>
        onChange({ ...value, [key]: Number(event.target.value) })}/>
    </label>)}
  </fieldset>;
}

/** Daemon-mediated Pixelweave work; no renderer-side paths or command strings. */
export function NativePixelweave({ call, projectId, syncKey = 0, onChanged }) {
  const [capabilities, setCapabilities] = useState(null);
  const [candidates, setCandidates] = useState([]);
  const [candidateId, setCandidateId] = useState("");
  const [snapshot, setSnapshot] = useState(null);
  const [sourceSha, setSourceSha] = useState("");
  const [referenceSha, setReferenceSha] = useState("");
  const [trackId, setTrackId] = useState("");
  const [frames, setFrames] = useState([0, 1]);
  const [zoom, setZoom] = useState(1);
  const [bounds, setBounds] = useState(REGION);
  const [protect, setProtect] = useState(EMPTY);
  const [intent, setIntent] = useState("");
  const [svg, setSvg] = useState("");
  const [opacity, setOpacity] = useState(1);
  const [featherPx, setFeatherPx] = useState(0);
  const [matchCamera, setMatchCamera] = useState(false);
  const [prepared, setPrepared] = useState(null);
  const [produced, setProduced] = useState(null);
  const [evidence, setEvidence] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const candidate = candidates.find(row => row.id === candidateId);
  const refresh = useCallback(async () => {
    const [caps, rows] = await Promise.all([
      call("native.pixelweave.capabilities", {}),
      call("native.candidate.list", { project: projectId }),
    ]);
    setCapabilities(caps);
    setCandidates(rows);
    setCandidateId(current => rows.some(row => row.id === current && row.status === "open")
      ? current : rows.find(row => row.status === "open")?.id ?? "");
  }, [call, projectId]);

  useEffect(() => {
    let live = true;
    setError("");
    Promise.all([
      call("native.pixelweave.capabilities", {}),
      call("native.candidate.list", { project: projectId }),
    ]).then(([caps, rows]) => {
      if (!live) return;
      setCapabilities(caps);
      setCandidates(rows);
      setCandidateId(current => rows.some(row => row.id === current && row.status === "open")
        ? current : rows.find(row => row.status === "open")?.id ?? "");
    }, cause => { if (live) setError(cause instanceof Error ? cause.message : "同步失败"); });
    return () => { live = false; };
  }, [call, projectId, syncKey]);

  useEffect(() => {
    let live = true;
    if (!candidate) { setSnapshot(null); return () => { live = false; }; }
    call("native.candidate.snapshot", { project: projectId, candidate: candidate.id }).then(text => {
      if (!live) return;
      const next = JSON.parse(text);
      setSnapshot(next);
      setSourceSha(current => next.assets.some(asset => asset.sha256 === current)
        ? current : next.assets[0]?.sha256 ?? "");
      setReferenceSha(current => next.assets.some(asset => asset.sha256 === current)
        ? current : next.assets[0]?.sha256 ?? "");
      const graphics = next.sequence.tracks.filter(track => track.kind === "graphic");
      setTrackId(current => graphics.some(track => track.id === current)
        ? current : graphics[0]?.id ?? "");
      setError("");
    }, cause => { if (live) setError(cause instanceof Error ? cause.message : "候选快照同步失败"); });
    return () => { live = false; };
  }, [call, projectId, candidateId, candidate?.head, candidate?.version, syncKey]);

  async function run(action) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "操作未完成"); }
    finally { setBusy(false); }
  }

  function requireCandidate() {
    if (!candidate || !snapshot || !sourceSha) throw new Error("请先选择开放候选和源素材");
    return candidate;
  }

  const assets = [];
  const seen = new Set();
  for (const asset of snapshot?.assets ?? []) {
    if (!seen.has(asset.sha256)) { seen.add(asset.sha256); assets.push(asset); }
  }
  const graphics = snapshot?.sequence.tracks.filter(track => track.kind === "graphic") ?? [];
  const producedAsset = produced ? snapshot?.assets.find(asset => asset.sha256 === produced.sha256) : null;
  const rawSize = produced?.size ?? producedAsset?.geometry?.codedSize;
  const producedSize = Array.isArray(rawSize) ? rawSize.map(Number) : null;
  const preparedCurrent = prepared && candidate &&
    prepared.request.expectedVersion === candidate.version && prepared.request.revision === candidate.head;
  const ready = capabilities?.available && candidate && snapshot && sourceSha && trackId;

  return <section className="cut-export pixelweave-panel" aria-label="PixelWeave 精修">
    <div className="cut-form">
      <label>候选<select value={candidateId} onChange={event => {
        setCandidateId(event.target.value); setPrepared(null); setProduced(null); setEvidence(null);
      }}>{candidates.filter(row => row.status === "open").map(row =>
        <option key={row.id} value={row.id}>{row.name} · v{row.version}</option>)}</select></label>
      <label>源素材<select value={sourceSha} onChange={event => setSourceSha(event.target.value)}>
        {assets.map(asset => <option key={asset.sha256} value={asset.sha256}>{asset.id} · {asset.sha256.slice(0, 12)}</option>)}
      </select></label>
      <label>独立参考<select value={referenceSha} onChange={event => setReferenceSha(event.target.value)}>
        {assets.map(asset => <option key={asset.sha256} value={asset.sha256}>{asset.id} · {asset.sha256.slice(0, 12)}</option>)}
      </select></label>
      <label>图层轨道<select value={trackId} onChange={event => setTrackId(event.target.value)}>
        {graphics.map(track => <option key={track.id} value={track.id}>{track.id}</option>)}
      </select></label>
      <label>起始帧<input type="number" min="0" value={frames[0]} onChange={event =>
        setFrames([Number(event.target.value), frames[1]])}/></label>
      <label>结束帧<input type="number" min="1" value={frames[1]} onChange={event =>
        setFrames([frames[0], Number(event.target.value)])}/></label>
      <label>观察缩放<input type="number" min="1" max="4" step="0.5" value={zoom} onChange={event =>
        setZoom(Number(event.target.value))}/></label>
      <button type="button" disabled={busy} onClick={() => void run(refresh)}>同步</button>
    </div>

    <p className="muted">{capabilities?.available
      ? `${capabilities.capabilities?.packageVersion ?? "PixelWeave"} · 已实测边长上限 ${capabilities.capabilities?.maxDimension ?? "未知"} · 当前候选 v${candidate?.version ?? "—"}`
      : capabilities?.reason ?? "正在探测私有 PixelWeave 运行时…"}</p>
    <p className="muted">所有作业只使用 Daemon 分配的暂存目录。prepare 不修改候选；convert/render 只绑定候选素材；主线只有显式采纳才会改变。</p>
    {error && <div className="banner" role="alert">{error}</div>}
    {notice && <div className="banner" role="status">{notice}</div>}

    <div className="cut-form">
      <button type="button" disabled={busy || !ready} onClick={() => void run(async () => {
        const current = requireCandidate();
        const result = await call("native.pixelweave.observe", pixelweaveObserveRequest(
          projectId, current, sourceSha, { zoom, sampleMetrics: true },
        ));
        setEvidence(result);
        setNotice("observe 已完成；候选、主线和 CAS 均未改变。");
      })}>只读 observe</button>
      <span className="muted">verify / audit 是 commit 与 render 的强制证据，不开放任意路径调用。</span>
    </div>

    <form className="cut-form" onSubmit={event => {
      event.preventDefault();
      void run(async () => {
        const current = requireCandidate();
        const request = pixelweavePrepareRequest({
          projectId, candidate: current, sourceSha256: sourceSha, requestId: newRequestId(),
          bounds, protect, frames, trackId, intent,
          changes: [{ id: "vector-1", kind: "vector", guide: { svg, opacity, featherPx, matchCamera } }],
          observe: { zoom, sampleMetrics: true },
        });
        const result = await call("native.pixelweave.prepare", request);
        setPrepared({ request, result });
        setEvidence(result);
        setNotice("已准备审批摘要；候选尚未改变。请核对区域、摘要和诊断后显式提交。");
      });
    }}>
      <RegionFields label="授权区域" value={bounds} onChange={setBounds}/>
      <RegionFields label="保护区域（可全零）" value={protect} onChange={setProtect}/>
      <label>目的<input value={intent} maxLength={512} required placeholder="例如：给人物添加标记"
        onChange={event => setIntent(event.target.value)}/></label>
      <label>不透明度<input type="number" min="0" max="1" step="0.05" value={opacity}
        onChange={event => setOpacity(Number(event.target.value))}/></label>
      <label>边缘羽化像素<input type="number" min="0" max="32" step="0.5" value={featherPx}
        onChange={event => setFeatherPx(Number(event.target.value))}/></label>
      <label className="pixelweave-check"><input type="checkbox" checked={matchCamera}
        onChange={event => setMatchCamera(event.target.checked)}/>匹配相机锐度与颗粒</label>
      <label className="pixelweave-svg">矢量 SVG（宽高和坐标须与源图一致）<textarea value={svg} required maxLength={262144}
        placeholder={'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"><rect x="8" y="8" width="16" height="16" fill="#ff0000"/></svg>'}
        onChange={event => setSvg(event.target.value)}/></label>
      <button type="submit" disabled={busy || !ready}>准备精修摘要</button>
      <button type="button" disabled={busy || !preparedCurrent} onClick={() => void run(async () => {
        const result = await call("native.pixelweave.commit", {
          ...prepared.request, approvalDigest: prepared.result.approvalDigest,
        });
        setProduced({ sha256: result.asset.sha256 });
        setPrepared(null);
        setEvidence(result);
        setNotice("owner 已核准并提交；verify、project audit 和区域像素检查通过，结果仅进入候选。");
        await refresh();
        onChanged?.();
      })}>核准并提交到候选</button>
      {prepared && !preparedCurrent && <small role="alert">候选已变化，旧摘要不能提交；请重新准备。</small>}
      {preparedCurrent && <small>待核准摘要：{prepared.result.approvalDigest}</small>}
    </form>

    <div className="cut-form">
      <button type="button" disabled={busy || !ready} onClick={() => void run(async () => {
        const current = requireCandidate();
        const previousReference = referenceSha || sourceSha;
        const result = await call("native.pixelweave.convert", pixelweaveMediaRequest("convert", {
          projectId, candidate: current, sourceSha256: sourceSha, requestId: newRequestId(),
        }));
        setProduced({ sha256: result.asset.sha256 });
        setReferenceSha(previousReference);
        setSourceSha(result.asset.sha256);
        setEvidence(result);
        setNotice("spans SVG 已绑定候选，但未放置图层。它现在被选为 render 输入，原图保留为独立参考。");
        await refresh();
        onChanged?.();
      })}>convert → SVG</button>
      <button type="button" disabled={busy || !ready || !referenceSha} onClick={() => void run(async () => {
        const current = requireCandidate();
        const result = await call("native.pixelweave.render", pixelweaveMediaRequest("render", {
          projectId, candidate: current, sourceSha256: sourceSha,
          referenceSha256: referenceSha, requestId: newRequestId(),
        }));
        setProduced({ sha256: result.asset.sha256, size: result.size });
        setSourceSha(result.asset.sha256);
        setEvidence(result);
        setNotice("PNG 已通过独立参考 audit 并绑定候选；尚未放置图层，可显式放置或继续精修。");
        await refresh();
        onChanged?.();
      })}>render → PNG + audit</button>
      <button type="button" disabled={busy || !ready || !producedAsset || !producedSize} onClick={() => void run(async () => {
        const current = requireCandidate();
        const asset = pixelweaveAssetForSha(snapshot, produced.sha256);
        await call("native.candidate.edit", pixelweaveLayerRequest({
          projectId, candidate: current, assetId: asset.id, trackId, frames,
          size: producedSize, order: pixelweaveNextOrder(snapshot), requestId: newRequestId(),
        }));
        setProduced(null);
        setNotice("PNG 已显式放置到候选图层；主线仍未改变，可继续检查冲突或采纳。");
        await refresh();
        onChanged?.();
      })}>放置到候选图层</button>
    </div>
    {produced && !producedSize && <p className="muted">SVG 是中间资产，先 render 成有独立审计的 PNG，才能放置图层。</p>}
    {evidence && <details className="pixelweave-evidence">
      <summary>最近一次作业的脱敏证据</summary>
      <pre>{pixelweaveEvidenceText(evidence)}</pre>
    </details>}
  </section>;
}
