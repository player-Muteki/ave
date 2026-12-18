import { useEffect, useRef, useState, type RefObject, type ReactNode } from "react";
import { BackHandler, FlatList, Image, Modal, Keyboard, Pressable, StyleSheet, Text, TextInput, View, useWindowDimensions } from "react-native";
import { ArrowDown, ArrowUp, Check, ChevronDown, Menu, ChevronLeft, ChevronRight, Clapperboard, Clock3, ListChecks, MessageSquarePlus, Play, Wrench, X } from "lucide-react-native";
import { IconButton } from "./surface.js";
import { useEventListener } from "expo";
import { VideoView, useVideoPlayer } from "expo-video";
import {
  isVideoDelivery, linkedDocument, terminal, type Change, type ChatMessage, type Job, type Project, type Review,
} from "@ave/contracts";
import { qualityDetails, reviewEvidence, seekSeconds, timecode, versionOf, selfReviewText, type LibraryState, type ReviewEvidence } from "@ave/client-sdk";
import { Sheet, type OpenSheet } from "./sheet.js";
import { fetchMedia, saveDelivery } from "./media.js";
import { programAt, targetAt, type TargetFrame } from "./monitor.js";
import { Approval, Button, Composer, Status, type Drafts, type Run, type Session, type Transfer } from "./controls.js";
import { submitFeedback } from "./feedback.js";
import { theme, ui } from "./theme.js";

interface Props {
  autoLoad: boolean;
  drawer: boolean;
  host: string;
  leave(): void;
  drafts: Drafts;
  draftKey: string;
  p: Project;
  state: LibraryState;
  session: Session;
  operator: boolean;
  online: boolean;
  busy: boolean;
  run: Run;
  transfer: Transfer;
}

const kinds = { add: "新增", remove: "移除", modify: "修改", track: "轨道", sequence: "序列" };
const roles = { user: "你", assistant: "AVE", tool: "工具", review: "自审", notice: "工作站" };
const size = (bytes: string) => (Number(bytes) / 1024 / 1024).toFixed(1) + " MB";
const seekTime = (seconds: number) => seekSeconds(seconds, 1000);
const clamp = (p: Project, frame: number) => Math.max(0, Math.min(frame, p.timeline.frames - 1));

interface Playback {
  seek(frame: number): void;
  pauseAtFrame(): number | undefined;
}

function Monitor({ autoLoad, p, state, session, operator, online, busy, run, transfer, playback, onScreen }: Props & {
  onScreen: boolean;
  playback: RefObject<Playback | null>;
}) {
  const [frame, setFrame] = useState(clamp(p, p.cursor.frame));
  const [source, setSource] = useState(false);
  const [loaded, setLoaded] = useState<TargetFrame & { imageUri?: string }>();
  const [failure, setFailure] = useState<string>();
  const playingJob = useRef<string>(undefined);
  const alive = useRef(true);
  const player = useVideoPlayer(null, value => { value.timeUpdateEventInterval = .2; });
  const target = targetAt(p, state.jobs, frame, source, loaded?.job?.id);
  const job = target?.job;
  const failed = !!job && job.id === failure;
  const visible = !!loaded && job?.id === loaded.job?.id && loaded.clip?.id === target?.clip?.id;
  useEventListener(player, "timeUpdate", ({ currentTime }) => {
    if (loaded && visible && !loaded.still) setFrame(programAt(p, currentTime, loaded.clip, loaded.range));
  });
  useEventListener(player, "statusChange", ({ status }) => {
    if (status === "error" && playingJob.current) setFailure(playingJob.current);
  });
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    if (!visible || !online || !onScreen) player.pause();
  }, [visible, online, onScreen, player]);

  function open(next: TargetFrame) {
    const ref = next.job?.result?.blob;
    if (!next.job || !ref || busy) return;
    const id = next.job.id;
    transfer("读取预览", async flow => {
      try {
        const file = await fetchMedia(session, { kind: "job", id }, ref, flow);
        if (flow.signal?.aborted || !alive.current) return;
        setFailure(undefined);
        if (next.still && ref.mediaType === "image/jpeg") {
          player.pause();
          playingJob.current = undefined;
          await player.replaceAsync(null);
          if (!flow.signal?.aborted && alive.current) setLoaded({ ...next, imageUri: file.uri });
          return;
        }
        playingJob.current = id;
        await player.replaceAsync(file.uri);
        if (flow.signal?.aborted || !alive.current) return;
        player.currentTime = seekTime(next.seconds);
        setLoaded(next);
      } catch (error) {
        if (!flow.signal?.aborted && alive.current) setFailure(id);
        throw error;
      }
    });
  }
  function pauseAtFrame() {
    player.pause();
    if (!loaded || !visible || failed || !onScreen) return;
    if (loaded.still) return frame;
    const position = programAt(p, player.currentTime, loaded.clip, loaded.range);
    setFrame(position);
    return position;
  }
  function switchView(original: boolean, jump?: number) {
    const current = pauseAtFrame() ?? frame;
    const position = jump !== undefined ? clamp(p, jump) : current;
    const next = targetAt(p, state.jobs, position, original);
    setFrame(position);
    setSource(original);
    if (loaded && next?.job?.id === loaded.job?.id && failure !== loaded.job?.id && next) {
      if (!loaded.imageUri) player.currentTime = seekTime(next.seconds);
      setLoaded({ ...next, imageUri: loaded.imageUri });
    } else if (next?.job?.result && online && !busy) open(next);
  }
  useEffect(() => {
    playback.current = { seek: position => switchView(false, position), pauseAtFrame };
    return () => { playback.current = null; };
  });
  const attempted = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!autoLoad || !onScreen || !online || busy || visible || failed || !job?.result || !target ||
        attempted.current === job.id) return;
    attempted.current = job.id;
    open(target);
  }, [autoLoad, onScreen, online, busy, visible, failed, job?.id, job?.result]);
  const [requesting, setRequesting] = useState(false);
  function request(retry = false) {
    if (requesting) return;
    setRequesting(true);
    const asset = target?.asset;
    run(async () => {
      try {
        const response = asset ? await session.call("job.proxy", { ...versionOf(p), asset })
        : await session.call("job.preview", { ...versionOf(p), range: retry ? target?.range : undefined });
        session.library.includeJob(response);
        if (retry && response.id === job?.id && target && alive.current) open(target);
      } finally { setRequesting(false); }
    });
  }
  const lastFailure = !job && state.jobs.find(j => j.project === p.id && j.status === "failed" &&
    (source ? j.input.kind === "proxy" && j.input.asset === target?.asset :
      j.input.kind === "preview" && !j.input.range && j.revision === p.revision));
  const { height } = useWindowDimensions();
  const none = !p.timeline.frames ? "时间线为空" : !target ? "这里没有可对齐的原片" : undefined;
  const hasMedia = visible && !failed;
  return <View style={ui.monitor}>
    <View style={hasMedia ? [ui.frame, { maxHeight: Math.max(150, height * .36) }] : styles.unloaded}>
      {visible && !failed && loaded.imageUri ? <Image source={{ uri: loaded.imageUri }} resizeMode="contain"
        accessibilityLabel="原片照片" style={{ width: "100%", height: "100%" }} onError={() => setFailure(job?.id)}/>
        : visible && !failed ? <VideoView player={player} style={{ width: "100%", height: "100%" }}
        nativeControls contentFit="contain" />
        : none ? <Text style={ui.small}>{none}</Text>
        : requesting ? <Text style={ui.small}>正在请求电脑生成预览…</Text> : job?.result ? <>
          {failed && <Text style={ui.warning}>预览读取或播放失败</Text>}
          <Button icon={Play} disabled={busy || !online} onPress={() => failed && operator ? request(true) : open(target!)}>
            {(failed ? "重试" : "加载") + (source ? "原片代理" : target?.range ? "局部预览" : "成片预览") + "  ·  " + size(job.result.blob.bytes)}
          </Button>
        </> : job ? <View style={ui.row}><Status value={job.status}/><Text style={ui.small}>{job.step}</Text></View>
        : operator ? <>
          {lastFailure ? <Text accessibilityRole="alert" style={ui.error}>{lastFailure.error || "预览生成失败"}</Text>
            : <Text style={ui.small}>{source ? "电脑会生成适合手机播放的原片" : "这一版还没有预览"}</Text>}
          <Button icon={Clapperboard} disabled={busy || !online} onPress={() => request()}>{lastFailure ? "重新生成" : source ? "生成原片预览" : "生成成片预览"}</Button>
        </>
        : <Text style={ui.small}>等待工作站生成预览</Text>}
    </View>
    <View style={ui.wrap}>
      {(["成片", "原片"] as const).map(label => {
        const original = label === "原片";
        const selected = source === original;
        const disabled = busy || !p.timeline.frames;
        return <Pressable key={label} accessibilityRole="button" disabled={disabled}
          accessibilityState={{ selected, disabled }} style={styles.viewOption} onPress={() => switchView(original)}>
          <Text style={[styles.viewText, selected && styles.currentView]}>{label}</Text>
        </Pressable>;
      })}
      <View style={ui.grow}/>
      <Text style={ui.mono}>{timecode(frame, p.timeline.fps)}</Text>
    </View>
    {target?.range && <View style={ui.wrap}>
      <Text style={ui.small}>局部预览 · #{target.range.start}–{target.range.end - 1}</Text>
      {target.full?.result ? <Button kind="link" disabled={busy || !online} onPress={() => switchView(false)}>
        {"查看全片 · " + size(target.full.result.blob.bytes)}
      </Button> : target.full ? <Text style={ui.small}>全片 · {target.full.step}</Text>
        : operator && <Button kind="link" disabled={busy || !online} onPress={() => request()}>渲染全片</Button>}
    </View>}
  </View>;
}

function Decision({ state, p, session, operator, online, run, playback, onSent }: Props & {
  playback: RefObject<Playback | null>; onSent(): void;
}) {
  const [editing, edit] = useState(false);
  const [frame, mark] = useState<number>();
  const [text, change] = useState("");
  const [pending, wait] = useState(false);
  const turn = state.conversation.turn;
  const stamp = frame === undefined ? "" : timecode(frame, p.timeline.fps);
  const prefix = stamp ? "[" + stamp + " · 第 " + frame + " 帧] " : "";
  const feedback = prefix + text.trim();
  const decide = (choice: "accept" | "revise") => run(async () => {
    wait(true);
    try {
      if (choice === "accept") {
        await session.call("review.decide", { ...versionOf(p), choice, feedback: "" });
      } else {
        await submitFeedback(session, p, feedback, turn, state.decision);
        change(""); edit(false);
        onSent();
      }
    } finally { wait(false); }
  });
  if (!p.timeline.frames || !operator) return null;
  const accepted = state.decision?.choice === "accept";
  return <View style={styles.decision}>
    {editing ? <>
      <View style={ui.row}>
        {stamp ? <Pressable style={styles.pin} accessibilityRole="button" accessibilityLabel="移除时间码"
          disabled={pending} onPress={() => mark(undefined)}>
          <Clock3 size={15} color={theme.accent}/>
          <Text style={ui.mono}>{stamp}</Text>
          <X size={14} color={theme.secondary}/>
        </Pressable> : <Text style={ui.small}>整片意见</Text>}
        <View style={ui.grow}/>
        <Button kind="link" disabled={pending} onPress={() => edit(false)}>{text.trim() ? "收起" : "取消"}</Button>
      </View>
      <View style={ui.row}>
        <TextInput autoFocus style={[ui.input, ui.grow]} placeholder={stamp ? "想让 AVE 怎么改这里？" : "想让 AVE 怎么调整？"}
          placeholderTextColor={theme.secondary} multiline editable={!pending} maxLength={16_000 - prefix.length}
          value={text} onChangeText={change} accessibilityLabel="修改意见"/>
        <IconButton icon={ArrowUp} label="发送修改意见" filled
          disabled={!online || pending || !text.trim() || feedback.length > 16_000} onPress={() => decide("revise")}/>
      </View>
    </> : <View style={ui.wrap}>
      <View style={ui.grow}>
        <Button icon={MessageSquarePlus} disabled={pending || !online} onPress={() => {
          const position = playback.current?.pauseAtFrame();
          if (!text.trim()) mark(position);
          edit(true);
        }}>{text.trim() ? "继续写意见" : "提修改意见"}</Button>
      </View>
      <Button icon={Check} kind={accepted ? "selected" : "primary"}
        disabled={pending || !online || accepted} onPress={() => decide("accept")}>{accepted ? "已采纳" : "采纳此版"}</Button>
    </View>}
  </View>;
}

function Task({ job, props }: { job: Job; props: Props }) {
  const [show, toggle] = useState(false);
  const [saved, setSaved] = useState("");
  const { session, run, operator, online, busy, transfer, p } = props;
  if (operator && online && job.status === "waiting" && job.approval)
    return <Approval job={job} session={session} run={run} p={p}/>;
  const qa = job.result?.qa;
  const detail = qa && qualityDetails(qa);
  const report = job.result?.document;
  const save = (to: "album" | "file" | "captions" | "share") => transfer(report ? "保存文件" : to === "captions" ? "保存字幕" : "保存成片", async flow => {
    setSaved("");
    setSaved(await saveDelivery(session, job, flow, to));
  });
  return <View style={ui.message}>
    <View style={ui.row}>
      <Text numberOfLines={2} style={[ui.text, ui.grow]}>{job.label} · v{job.version}</Text>
      <Status value={job.status}/>
    </View>
    {job.status !== "succeeded" && <Text style={job.error ? ui.error : ui.small}>{job.error || job.step}</Text>}
    {detail && <View>
      <Text style={ui.small}>{detail.summary}</Text>
      {detail.lines.length > 0 && <Button kind="link" onPress={() => toggle(!show)}>
        {show ? "收起复查详情" : "查看复查详情"}
      </Button>}
      {show && detail.lines.map(line => <Text selectable style={ui.mono} key={line}>{line}</Text>)}
    </View>}
    {operator && !terminal(job.status) && <Button disabled={!online} kind="danger"
      onPress={() => run(() => session.call("job.cancel", { job: job.id }))}>停止任务</Button>}
    {report && job.status === "succeeded" && job.approval?.granted && <>
      <Text style={ui.small}>文件结构已检查 · {size(job.result!.blob.bytes)}</Text>
      {linkedDocument(report.format) && <Text style={ui.small}>不含素材，接收端请重连 ../media/ 中的文件。</Text>}
      {report.warnings.length > 0 && <Button kind="link" onPress={() => toggle(!show)}>
        {show ? "收起转换提示" : "查看转换提示（" + report.warnings.length + "）"}
      </Button>}
      {show && report.warnings.map((warning, i) => <Text key={i} selectable style={ui.small}>{warning}</Text>)}
      {report.format === "fcproj" ? <Text style={ui.small}>仅工作站可下载工程副本</Text>
        : operator && <Button disabled={!online || busy} onPress={() => save("file")}>{"保存 " + report.format.toUpperCase() + " 到文件夹"}</Button>}
      {saved && <Text accessibilityLiveRegion="polite" selectable style={ui.small}>{saved}</Text>}
    </>}
    {operator && job.input.kind === "export" && job.status === "succeeded" && job.approval?.granted && qa && <>
      <View style={ui.wrap}>
        {qa.video && <Button disabled={!online || busy} onPress={() => save("album")}>保存到相册</Button>}
        <Button disabled={!online || busy} onPress={() => save("file")}>保存到文件夹</Button>
        {qa.video && <Button disabled={!online || busy} onPress={() => save("share")}>分享成片</Button>}
        {job.result?.sidecar && <Button disabled={!online || busy} onPress={() => save("captions")}>
          {`保存字幕 · ${job.result.sidecar.format.toUpperCase()} · ${job.result.sidecar.cues} 条`}
        </Button>}
        <Text style={ui.small}>{job.input.options.format.toUpperCase()} · {size(job.result!.blob.bytes)}
          {job.input.options.burnCaptions === undefined ? "" : job.input.options.burnCaptions ? " · 嵌入字幕" : " · 不嵌入字幕"}</Text>
      </View>
      {saved && <Text accessibilityLiveRegion="polite" selectable style={ui.small}>{saved}</Text>}
    </>}
  </View>;
}

const toolNames: Record<string, string> = {
  media_inspect: "分析素材", filmcraft_inspect: "检查时间线", filmcraft_run: "执行剪辑",
  vision_gen: "处理画面和声音", pixelweave: "检查画面细节",
  read: "读取文件", write: "写入文件", edit: "修改文件", bash: "运行命令",
};

function ClipPlayer({ uri, close, quote }: { uri: string; close(): void; quote?: (seconds: number) => void }) {
  const player = useVideoPlayer(uri);
  const [error, fail] = useState(false);
  useEventListener(player, "statusChange", event => fail(event.status === "error"));
  return <Modal animationType="slide" onRequestClose={close}>
    <View style={ui.page}>
      <View style={ui.bar}>
        <IconButton icon={X} label="关闭视频" onPress={close}/>
        <Text style={[ui.heading, ui.grow]}>视频消息</Text>
        {quote && !error && <Button kind="link" onPress={() => {
          player.pause();
          quote(player.currentTime);
        }}>引用此刻</Button>}
      </View>
      {error ? <Text style={ui.error}>该视频无法播放，请在电脑端检查文件</Text> :
        <VideoView style={ui.grow} player={player} nativeControls contentFit="contain"/>}
    </View>
  </Modal>;
}

function Message({ message, children }: { message: ChatMessage; children?: ReactNode }) {
  const [expand, toggle] = useState(false);
  const tool = message.kind === "tool";
  const user = message.kind === "user";
  const Toggle = expand ? ChevronDown : ChevronRight;
  const detail = <>
    {message.elapsedMs !== undefined && <Text style={ui.mono}>{(message.elapsedMs / 1000).toFixed(1)} s</Text>}
    {(tool || message.status !== "succeeded") && <Status value={message.status}/>}
  </>;
  return <View style={[ui.message, tool && styles.tool, user && styles.bubble]}>
    {tool ? <Pressable style={styles.trace} accessibilityRole="button"
      accessibilityState={{ expanded: expand }} onPress={() => toggle(!expand)}>
      <Wrench size={15} color={theme.secondary}/>
      <Text style={[ui.small, ui.grow]} numberOfLines={1}>{toolNames[message.tool ?? ""] || "工具调用"}</Text>
      {detail}
      <Toggle size={16} color={theme.secondary}/>
    </Pressable> : (!user || message.status || message.elapsedMs !== undefined) && <View style={ui.wrap}>
      <Text style={ui.small}>{roles[message.kind]}</Text>
      {detail}
    </View>}
    {(!tool || expand) && <>
      {tool && !!message.tool && <Text selectable style={ui.mono}>{message.tool}</Text>}
      {!!message.text && <Text selectable style={tool ? ui.small : ui.text}>{message.text}</Text>}
      {!!message.frames?.length && <Text style={ui.mono}>{"查看帧 " + message.frames.join(" · ")}</Text>}
      {children}
    </>}
  </View>;
}

function Evidence({ review, children }: { review: Review; children?: ReactNode }) {
  const [show, setShow] = useState(false);
  const result = { watch: "回看", pass: "通过", refine: "继续精修" }[review.verdict];
  return <View style={ui.message}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: show }} onPress={() => setShow(!show)} style={ui.line}>
      <Text style={ui.text}>第 {review.round} 轮自审 · {result} · {review.frames.length} 帧</Text>
    </Pressable>
    {show && <>
      <Text style={ui.mono}>{review.frames.join(" · ")}</Text>
      {children}
      {review.notes && Object.values(review.notes).map((note, i) => <Text key={i} style={ui.small}>
        {["节奏", "连续性", "光影", "字幕", "声音"][i]} · {note}
      </Text>)}
    </>}
  </View>;
}

type Section = "对话" | "审片" | "任务";
type Item = { key: string } & ({ change: Change } | { review: Review });

export function ReviewScreen(props: Props) {
  const { state, session, p, operator, busy, run, transfer, online, leave, host } = props;
  const { conversation, jobs } = state;
  const [clip, setClip] = useState<{ uri: string; name: string }>();
  const [quote, setQuote] = useState("");
  function videoMessage(item: ChatMessage) {
    const { sourceVideo: source, preview } = item;
    if (!source && !preview) return null;
    const name = source?.name ?? (preview?.delivery ? "导出成片" : "修改版") + " v" + preview?.version;
    const proxy = source && jobs.find(j => j.project === p.id && j.input.kind === "proxy" &&
      j.input.asset === source.asset && (j.status === "succeeded" || !terminal(j.status)));
    const cached = proxy ?? jobs.find(j => j.id === preview?.job);
    const play = () => transfer("加载视频消息", async flow => {
      let job = cached;
      if (!job && preview) job = await session.call("job.get", { job: preview.job });
      if (!job && source && operator) job = await session.call("job.proxy", { ...versionOf(p), asset: source.asset });
      if (!job || job.project !== p.id || (preview && (job.revision !== preview.revision ||
          (preview.delivery ? job.input.kind !== "export" : job.input.kind !== "preview"))))
        throw new Error("无法获取视频，请让电脑端生成预览");
      session.library.includeJob(job);
      if (!terminal(job.status)) return;
      if (!job.result || job.status !== "succeeded" || (preview?.delivery && !isVideoDelivery(job)))
        throw new Error(job.error || "该视频尚不可用，请查看任务中心");
      const file = await fetchMedia(session, { kind: "job", id: job.id }, job.result.blob, flow);
      if (!flow.signal?.aborted) setClip({ uri: file.uri, name });
    });
    return <Button icon={Play} disabled={busy || !online || (!!cached && !terminal(cached.status))}
      onPress={play}>{cached && !terminal(cached.status) ? cached.step : source && !proxy && operator ? "生成预览 · " + name : name}</Button>;
  }
  const waiting = jobs.filter(j => j.status === "waiting");
  const [section, select] = useState<Section>("对话");
  const [returnTo, setReturnTo] = useState<Section>("对话");
  const playback = useRef<Playback | null>(null);
  const chat = useRef<FlatList<ChatMessage>>(null);
  const changes = useRef<FlatList<Item>>(null);
  const bottom = useRef(true);
  const [atEnd, setAtEnd] = useState(true);
  const [sheet, setSheet] = useState<OpenSheet>();
  const [scrolled, setScrolled] = useState(false);
  const height = useRef(0);
  const items: Item[] = [
    ...p.changes.map((change, i) => ({ change, key: "change-" + i })),
    ...state.reviews.filter(r => r.revision === p.revision).map(review => ({ review, key: review.id })),
  ];
  const branch = p.branches.find(b => b.id === p.activeBranch)?.name;
  const isChat = section === "对话";
  const isReview = section === "审片";
  const taskCount = waiting.length;
  const subtitle = [p.name, branch, "v" + p.version, host];
  if (!operator) subtitle.push("只读");

  function back() {
    Keyboard.dismiss();
    if (isChat) leave();
    else select(isReview ? "对话" : returnTo);
  }
  useEffect(() => {
    const listener = BackHandler.addEventListener("hardwareBackPress", () => {
      if (props.drawer) return false;
      back();
      return true;
    });
    return () => listener.remove();
  }, [section, returnTo, leave, props.drawer]);

  function review(frame?: number) {
    Keyboard.dismiss();
    select("审片");
    if (frame !== undefined) playback.current?.seek(frame);
    changes.current?.scrollToOffset({ offset: 0, animated: false });
    setScrolled(false);
  }

  function sheetButton(evidence?: ReviewEvidence) {
    if (!evidence) return;
    const { id, thumbnail } = evidence;
    const open = () => transfer("读取自审拼图", async flow => {
      const file = await fetchMedia(session, { kind: "review", id }, thumbnail, flow);
      if (!flow.signal?.aborted) setSheet({ uri: file.uri, evidence });
    });
    return <Button disabled={busy || !online} onPress={open}>
      {"查看拼图 · " + Math.ceil(Number(thumbnail.bytes) / 1024) + " KB"}
    </Button>;
  }

  function latest() {
    bottom.current = true;
    setAtEnd(true);
    chat.current?.scrollToEnd({ animated: false });
  }
  const time = timecode(p.timeline.frames, p.timeline.fps).slice(0, -3).replace(/^00:/, "");
  const reviewSummary = [p.timeline.frames ? time : "", p.changes.length ? p.changes.length + " 处改动" : "",
    p.selfReview && selfReviewText[p.selfReview]].filter(Boolean).join("  ·  ");
  const taskLabel = taskCount ? taskCount + " 项待审批" : "任务";
  return <>
    <View style={ui.bar}>
      <IconButton icon={section === "任务" ? ChevronLeft : Menu} label={section === "任务" ? "返回" : "打开项目栏"}
        onPress={section === "任务" ? back : leave}/>
      <View style={[ui.grow, { alignItems: "center" }]}>
        {section === "任务" ? <Text style={ui.heading}>任务中心</Text> : <View style={styles.tabs}>
          {(["对话", "审片"] as const).map(tab => <Pressable key={tab} accessibilityRole="tab"
            accessibilityState={{ selected: section === tab }} style={[styles.tab, section === tab && styles.active]}
            onPress={() => tab === "对话" ? select(tab) : review()}>
            <Text style={section === tab ? ui.heading : ui.text}>{tab}</Text>
          </Pressable>)}
        </View>}
      </View>
      {section === "任务" ? <IconButton icon={Clapperboard} label="打开审片" onPress={() => review()}/> :
        <View><IconButton icon={ListChecks} label={taskLabel} onPress={() => {
          Keyboard.dismiss(); setReturnTo(section); select("任务");
        }}/>
        {(!!taskCount || jobs.some(j => !terminal(j.status))) && <View pointerEvents="none"
          style={[styles.dot, { backgroundColor: taskCount ? theme.warn : theme.ok }]}/>}</View>}
    </View>
    <Text style={[ui.small, styles.caption]} numberOfLines={1}>{subtitle.filter(Boolean).join(" · ")}</Text>
    {clip && <ClipPlayer uri={clip.uri} close={() => setClip(undefined)} quote={!operator ? undefined : seconds => {
      setQuote("「" + clip.name + " · " + seconds.toFixed(2) + " 秒」");
      setClip(undefined);
    }}/>}
    {sheet && <Sheet value={sheet} close={() => setSheet(undefined)}
      jump={sheet.evidence.revision === p.revision && !busy ? review : undefined}/>}
    <View style={isChat ? ui.grow : styles.hidden}>
      <FlatList ref={chat} data={conversation.messages} keyExtractor={message => message.id}
        keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" style={ui.grow}
        contentContainerStyle={styles.thread}
        onScroll={event => {
          if (!isChat) return;
          const n = event.nativeEvent;
          bottom.current = n.contentOffset.y + n.layoutMeasurement.height >= n.contentSize.height - 56;
          setAtEnd(bottom.current);
        }}
        onLayout={() => { if (isChat && bottom.current) latest(); }}
        onContentSizeChange={() => { if (isChat && bottom.current) latest(); }}
        ListHeaderComponent={conversation.more ? <Button kind="link" onPress={() => run(() => session.library.more("chat"))}>
          加载早前对话
        </Button> : undefined}
        renderItem={({ item }) => <View style={{ gap: 3 }}><Message message={item}>{sheetButton(reviewEvidence(item, state.reviews))}</Message>{videoMessage(item)}</View>}
        ListEmptyComponent={<View style={ui.center}>
          <Text style={ui.heading}>{operator ? "想怎么剪这段视频？" : "还没有对话"}</Text>
          {operator && <Text style={ui.small}>{p.timeline.frames ? "可以先让 AVE 看看哪些镜头适合做开场。" : "点下方加号，从相册添加素材或直接拍摄。"}</Text>}
        </View>}/>
      {!atEnd && <View style={styles.latest}>
        <IconButton icon={ArrowDown} label="回到最新消息" onPress={latest}/>
      </View>}
    </View>
    <View style={isReview ? ui.grow : styles.hidden}>
      <FlatList ref={changes} data={items} keyExtractor={item => item.key} style={ui.grow}
        keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" removeClippedSubviews={false}
        onScroll={event => setScrolled(event.nativeEvent.contentOffset.y >= Math.max(height.current - 8, 1))}
        ListHeaderComponent={<View>
          <View onLayout={e => { height.current = e.nativeEvent.layout.height; }}>
            <Monitor {...props} key={p.revision} playback={playback} onScreen={isReview && !props.drawer && !scrolled && !sheet}/>
          </View>
          <View style={styles.summary}>
            <Text style={[ui.heading, ui.grow]}>剪辑改动 · {p.changes.length}</Text>
            {p.selfReview && <Text style={p.selfReview === "pass" ? ui.small : ui.warning}>{selfReviewText[p.selfReview]}</Text>}
          </View>
          {!operator && state.decision && <Text style={[ui.small, styles.feedback]}>
            {state.decision.choice === "accept" ? "已采纳此版" : "已提出修改意见"}
          </Text>}
          {!!state.decision?.feedback && <Text style={[ui.small, styles.feedback]}>{state.decision.feedback}</Text>}
        </View>}
        renderItem={({ item }) => {
          if ("review" in item) return <Evidence review={item.review}>{sheetButton(item.review)}</Evidence>;
          const { change } = item;
          return <Pressable accessibilityRole="button" accessibilityHint="查看这个位置的画面" style={[ui.message, ui.row]}
            disabled={busy} onPress={() => review(change.start)}>
            <View style={ui.grow}>
              <Text numberOfLines={2} style={ui.text}>{kinds[change.type]} · {change.name}</Text>
              <Text style={ui.mono}>{change.track}  {timecode(change.start, p.timeline.fps)} – {timecode(change.end, p.timeline.fps)}</Text>
            </View>
            <ChevronRight size={17} color={theme.secondary}/>
          </Pressable>;
        }}
        ListEmptyComponent={<Text style={[ui.small, styles.feedback]}>这一版还没有改动</Text>}
        ListFooterComponent={state.moreReviews ? <Button onPress={() => run(() => session.library.more("reviews"))}>加载更多自审</Button> : undefined}/>
      <Decision key={p.revision} {...props} playback={playback} onSent={() => { select("对话"); latest(); }}/>
    </View>
    {section === "任务" && <FlatList data={[...waiting, ...jobs.filter(j => j.status !== "waiting")]}
      keyExtractor={job => job.id} renderItem={({ item }) => <Task job={item} props={props}/>}
      ListEmptyComponent={<View style={ui.center}><Text style={ui.small}>还没有后台任务</Text></View>}
      ListFooterComponent={state.moreJobs ? <Button onPress={() => run(() => session.library.more("jobs"))}>加载更多任务</Button> : undefined}/>}
    {isChat && !!taskCount && <Button kind="link" icon={ListChecks} onPress={() => {
      Keyboard.dismiss(); setReturnTo("对话"); select("任务");
    }}>{taskCount + (operator ? " 项任务等待你审批" : " 项任务待审批")}</Button>}
    {isChat && conversation.turn && (!terminal(conversation.turn.status) || conversation.turn.error) && <View style={[ui.message, ui.row]}>
      <Status value={conversation.turn.status}/>
      <Text numberOfLines={1} style={[ui.small, ui.grow]}>{conversation.turn.error || (conversation.turn.mode === "plan" ? "拟定方案" : "剪辑")}</Text>
    </View>}
    {isChat && (!!p.timeline.frames || items.length > 0) &&
      <Pressable accessibilityRole="button" accessibilityLabel="审片与改动" onPress={() => review()}
        style={({ pressed }) => [styles.review, pressed && ui.selected]}>
        <Clapperboard size={18} color={theme.accent}/>
        <Text style={styles.reviewTitle}>审片</Text>
        <Text style={[ui.small, ui.grow]} numberOfLines={1}>{reviewSummary}</Text>
        <ChevronRight size={17} color={theme.secondary}/>
      </Pressable>}
    {operator && <Composer quote={quote} clearQuote={() => setQuote("")} visible={isChat} p={p} session={session} turn={conversation.turn} run={run}
      transfer={transfer} busy={busy} drafts={props.drafts} draftKey={props.draftKey} online={online}/>}
  </>;
}

const styles = StyleSheet.create({
  tabs: { flexDirection: "row", borderRadius: 26, padding: 3, backgroundColor: theme.raised },
  tab: { minHeight: 42, paddingHorizontal: 19, justifyContent: "center", borderRadius: 22 },
  active: { backgroundColor: theme.rail },
  dot: { width: 9, height: 9, borderRadius: 5, position: "absolute", top: 8, right: 6 },
  caption: { textAlign: "center", marginHorizontal: 15, marginBottom: 8 },
  hidden: { display: "none" },
  thread: { flexGrow: 1, paddingTop: 10, paddingBottom: 16 },
  bubble: { alignSelf: "flex-end", marginRight: 16, marginVertical: 10, maxWidth: "85%", backgroundColor: theme.raised,
    borderRadius: 19, borderBottomRightRadius: 6, paddingHorizontal: 15, paddingVertical: 10 },
  tool: { paddingVertical: 0 },
  trace: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 46 },
  tasks: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 8, minHeight: 48 },
  latest: { position: "absolute", alignSelf: "center", bottom: 8, borderRadius: 24, backgroundColor: theme.raised },
  viewOption: { minHeight: 48, justifyContent: "center" },
  viewText: { color: theme.secondary, fontSize: 14, paddingVertical: 6, paddingHorizontal: 10, borderRadius: 10, overflow: "hidden" },
  currentView: { color: theme.accent, backgroundColor: theme.selected },
  review: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 48,
    marginHorizontal: 12, marginBottom: 6, paddingHorizontal: 12, borderRadius: 14 },
  reviewTitle: { color: theme.accent, fontSize: 15, fontWeight: "500" },
  unloaded: { backgroundColor: theme.panel, minHeight: 128, padding: 16, gap: 12, borderRadius: 16,
    alignItems: "center", justifyContent: "center" },
  summary: { flexDirection: "row", gap: 10, alignItems: "center", paddingHorizontal: 18, paddingTop: 22, paddingBottom: 6 },
  feedback: { marginHorizontal: 18, marginVertical: 10 },
  decision: { gap: 6, paddingHorizontal: 14, paddingVertical: 10, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.line },
  pin: { flexDirection: "row", gap: 7, minHeight: 44, alignItems: "center" },
});
