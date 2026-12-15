import { useEffect, useRef, useState, type RefObject, type ReactNode } from "react";
import { FlatList, Image, Keyboard, Platform, Pressable, StyleSheet, Text, TextInput, View, useWindowDimensions } from "react-native";
import { ArrowDown, ChevronDown, ChevronRight, Clapperboard, Play, Terminal } from "lucide-react-native";
import { IconButton } from "./surface.js";
import { useEventListener } from "expo";
import { VideoView, useVideoPlayer } from "expo-video";
import {
  linkedDocument, terminal, type Change, type ChatMessage, type Job, type Project, type Review,
} from "@ave/contracts";
import { qualityDetails, reviewEvidence, seekSeconds, timecode, versionOf, selfReviewText, type LibraryState, type ReviewEvidence } from "@ave/client-sdk";
import { Sheet, type OpenSheet } from "./sheet.js";
import { fetchMedia, saveDelivery } from "./media.js";
import { programAt, targetAt, type TargetFrame } from "./monitor.js";
import { Approval, Button, Composer, Status, type Run, type Session, type Transfer } from "./controls.js";
import { theme, ui } from "./theme.js";

interface Props {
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
const seekTime = (seconds: number) => seekSeconds(seconds, Platform.OS === "android" ? 1000 : 1_000_000);
const clamp = (p: Project, frame: number) => Math.max(0, Math.min(frame, p.timeline.frames - 1));

function Monitor({ p, state, session, operator, online, busy, run, transfer, seek, onScreen }: Props & {
  onScreen: boolean;
  seek: RefObject<((frame: number) => void) | null>;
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
  function switchView(original: boolean, jump?: number) {
    player.pause();
    const position = jump !== undefined ? clamp(p, jump) : loaded && visible
      ? programAt(p, player.currentTime, loaded.clip, loaded.range, loaded.still ? frame : undefined) : frame;
    const next = targetAt(p, state.jobs, position, original);
    setFrame(position);
    setSource(original);
    if (loaded && next?.job?.id === loaded.job?.id && failure !== loaded.job?.id && next) {
      if (!loaded.imageUri) player.currentTime = seekTime(next.seconds);
      setLoaded({ ...next, imageUri: loaded.imageUri });
    } else if (next?.job?.result && online && !busy) open(next);
  }
  useEffect(() => {
    seek.current = position => switchView(false, position);
    return () => { seek.current = null; };
  });
  function request(retry = false) {
    const asset = target?.asset;
    run(async () => {
      const response = asset ? await session.call("job.proxy", { ...versionOf(p), asset })
        : await session.call("job.preview", { ...versionOf(p), range: retry ? target?.range : undefined });
      session.library.includeJob(response);
      if (retry && response.id === job?.id && target && alive.current) open(target);
    });
  }
  const { height } = useWindowDimensions();
  const none = !p.timeline.frames ? "时间线为空" : !target ? "这里没有可对齐的原片" : undefined;
  return <View style={ui.monitor}>
    <View style={[ui.frame, { maxHeight: Math.max(150, height * .36) }]}>
      {visible && !failed && loaded.imageUri ? <Image source={{ uri: loaded.imageUri }} resizeMode="contain"
        accessibilityLabel="原片照片" style={{ width: "100%", height: "100%" }} onError={() => setFailure(job?.id)}/>
        : visible && !failed ? <VideoView player={player} style={{ width: "100%", height: "100%" }}
        nativeControls contentFit="contain" />
        : none ? <Text style={ui.small}>{none}</Text>
        : job?.result ? <>
          {failed && <Text style={ui.warning}>预览读取或播放失败</Text>}
          <Button icon={Play} disabled={busy || !online} onPress={() => failed && operator ? request(true) : open(target!)}>
            {(failed ? "重试" : "加载") + (source ? "原片代理" : target?.range ? "局部预览" : "成片预览") + "  ·  " + size(job.result.blob.bytes)}
          </Button>
        </> : job ? <View style={ui.row}><Status value={job.status}/><Text style={ui.small}>{job.step}</Text></View>
        : operator ? <Button icon={Clapperboard} disabled={busy || !online} onPress={() => request()}>{source ? "生成原片代理" : "渲染成片预览"}</Button>
        : <Text style={ui.small}>等待工作站生成预览</Text>}
    </View>
    <View style={ui.wrap}>
      {(["成片", "原片代理"] as const).map(label => {
        const original = label === "原片代理";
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

function Decision({ state, p, session, operator, online, run }: Props) {
  const [editing, edit] = useState(false);
  const [text, change] = useState("");
  const [pending, wait] = useState(false);
  const turn = state.conversation.turn;
  const decide = (choice: "accept" | "revise") => run(async () => {
    wait(true);
    try {
      const ref = versionOf(p);
      await session.call("review.decide", { ...ref, choice, feedback: choice === "accept" ? "" : text.trim() });
      if (choice === "revise" && text.trim()) {
        if (turn && !terminal(turn.status)) await session.call("chat.steer", { turn: turn.id, text });
        else await session.call("chat.ask", { ...ref, prompt: { text, mode: "edit" } });
      }
      change(""); edit(false);
    } finally { wait(false); }
  });
  if (!p.timeline.frames) return null;
  const choice = state.decision?.choice;
  return <View style={styles.decision}>
    {editing && <TextInput style={ui.input} placeholder="哪里需要再改？" placeholderTextColor={theme.secondary}
      multiline maxLength={16_000} value={text} onChangeText={change} accessibilityLabel="重修意见"/>}
    {operator ? <View style={ui.wrap}>
      <Button kind={choice === "accept" ? "selected" : "primary"}
        disabled={!online || pending || choice === "accept"} onPress={() => decide("accept")}>
        {choice === "accept" ? "已采纳" : "采纳此版"}
      </Button>
      {editing ? <>
        <Button kind="selected" disabled={!online || pending || !text.trim()} onPress={() => decide("revise")}>发送意见</Button>
        <Button kind="link" onPress={() => edit(false)}>取消</Button>
      </> : <Button disabled={!online} onPress={() => edit(true)}>{choice === "revise" ? "补充重修意见" : "回炉重修"}</Button>}
    </View> : choice && <Text style={ui.small}>{choice === "accept" ? "已采纳" : "已要求重修"}</Text>}
    {state.decision?.feedback && <Text style={ui.text}>{state.decision.feedback}</Text>}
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
  const save = (to: "album" | "file" | "captions") => transfer(report ? "保存文件" : to === "captions" ? "保存字幕" : "保存成片", async flow => {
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

function Message({ message, children }: { message: ChatMessage; children?: ReactNode }) {
  const [expand, toggle] = useState(false);
  const tool = message.kind === "tool";
  const user = message.kind === "user";
  const Toggle = expand ? ChevronDown : ChevronRight;
  const detail = <>
    {message.elapsedMs !== undefined && <Text style={ui.mono}>{(message.elapsedMs / 1000).toFixed(1)} s</Text>}
    <Status value={message.status}/>
  </>;
  return <View style={[ui.message, tool && styles.tool, user && styles.bubble]}>
    {tool ? <Pressable style={styles.trace} accessibilityRole="button"
      accessibilityState={{ expanded: expand }} onPress={() => toggle(!expand)}>
      <Terminal size={15} color={theme.secondary}/>
      <Text style={[ui.small, ui.grow]} numberOfLines={1}>{message.tool || roles.tool}</Text>
      {detail}
      <Toggle size={16} color={theme.secondary}/>
    </Pressable> : (!user || message.status || message.elapsedMs !== undefined) && <View style={ui.wrap}>
      <Text style={ui.small}>{roles[message.kind]}</Text>
      {detail}
    </View>}
    {(!tool || expand) && <>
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

type Section = "改动" | "对话" | "任务";
type Item = { key: string } & ({ message: ChatMessage } | { job: Job } | { change: Change } | { review: Review });

export function ReviewScreen(props: Props) {
  const { state, session, p, operator, busy, run, transfer, online } = props;
  const { conversation, jobs } = state;
  const waiting = jobs.filter(j => j.status === "waiting");
  const [section, select] = useState<Section>(waiting.length ? "任务" : "对话");
  const seek = useRef<((frame: number) => void) | null>(null);
  const list = useRef<FlatList<Item>>(null);
  const bottom = useRef(true);
  const items: Item[] = section === "对话" ? conversation.messages.map(message => ({ message, key: message.id }))
    : section === "任务" ? [...waiting, ...jobs.filter(j => j.status !== "waiting")].map(job => ({ job, key: job.id }))
    : [...p.changes.map((change, i) => ({ change, key: "change-" + i })),
       ...state.reviews.filter(r => r.revision === p.revision).map(review => ({ review, key: review.id }))];
  const more = section === "任务" && state.moreJobs ? "jobs" : section === "改动" && state.moreReviews ? "reviews" : undefined;
  const [monitor, showMonitor] = useState(!!p.timeline.frames && !waiting.length);
  const [atEnd, setAtEnd] = useState(true);
  const height = useRef(0);
  const [scrolled, setScrolled] = useState(false);
  const [sheet, setSheet] = useState<OpenSheet>();
  const empty = {
    对话: operator && online ? "发送第一条剪辑指令，或点下方加号补充素材。" : "还没有对话",
    任务: "还没有后台任务",
    改动: "此版本没有时间线改动",
  };
  function jump(frame: number) {
    Keyboard.dismiss();
    showMonitor(true);
    seek.current?.(frame);
    top();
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
    list.current?.scrollToEnd({ animated: false });
  }
  function top() {
    bottom.current = false;
    setScrolled(false);
    list.current?.scrollToOffset({ offset: 0, animated: false });
  }
  useEffect(() => {
    if (section !== "对话") top();
    else latest();
  }, [section]);
  return <>
    <View style={ui.sectionBar}>
      {(["对话", "改动", "任务"] as const).map(name => {
        const selected = section === name;
        return <Pressable key={name} accessibilityRole="tab" accessibilityState={{ selected }}
          style={[ui.sectionButton, selected && ui.activeTab]}
          onPress={() => {
            Keyboard.dismiss();
            if (selected) return name === "对话" ? latest() : top();
            select(name);
            if (name === "任务") showMonitor(false);
            if (name === "改动") showMonitor(!!p.timeline.frames);
          }}>
          <Text style={selected ? ui.heading : ui.buttonText}>{name}</Text>
          {name === "任务" && waiting.length > 0 && <Text style={ui.warning}
            accessibilityLabel={waiting.length + " 项待审批"}>{waiting.length}</Text>}
        </Pressable>;
      })}
      <View style={ui.grow}/>
      <IconButton icon={Clapperboard} selected={monitor && !scrolled}
        label={monitor && !scrolled ? "收起预览" : "查看预览"}
        onPress={() => { Keyboard.dismiss(); showMonitor(!monitor || scrolled); top(); }}/>
    </View>
    {sheet && <Sheet value={sheet} close={() => setSheet(undefined)}
      jump={sheet.evidence.revision === p.revision && !busy ? jump : undefined}/>}
    <View style={ui.grow}>
      <FlatList ref={list} data={items} keyExtractor={i => i.key} initialNumToRender={9}
        keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" style={ui.grow}
        removeClippedSubviews={false}
        onScroll={event => {
          const n = event.nativeEvent;
          setScrolled(n.contentOffset.y >= Math.max(height.current - 8, 1));
          bottom.current = n.contentOffset.y + n.layoutMeasurement.height >= n.contentSize.height - 56;
          setAtEnd(bottom.current);
        }}
        onLayout={() => { if (section === "对话" && bottom.current) latest(); }}
        onContentSizeChange={() => { if (section === "对话" && bottom.current) list.current?.scrollToEnd({ animated: false }); }}
        ListHeaderComponent={<View>
          <View style={!monitor && { display: "none" }} onLayout={e => { height.current = e.nativeEvent.layout.height; }}>
            <Monitor {...props} key={p.revision} seek={seek} onScreen={monitor && !scrolled && !sheet}/>
          </View>
          {section === "改动" && <View style={ui.pad}>
            {p.selfReview && <Text style={p.selfReview === "pass" ? ui.small : ui.warning}>
              版本 {p.version} · {selfReviewText[p.selfReview]}
            </Text>}
            <Decision key={p.revision} {...props}/>
            <Text style={ui.heading}>时间线改动 · {p.changes.length}</Text>
          </View>}
          {section === "对话" && conversation.more && <Button onPress={() => run(() => session.library.more("chat"))}>加载早前对话</Button>}
        </View>}
        renderItem={({ item }) => {
          if ("job" in item) return <Task job={item.job} props={props}/>;
          if ("message" in item) return <Message message={item.message}>
            {sheetButton(reviewEvidence(item.message, state.reviews))}
          </Message>;
          if ("review" in item) return <Evidence review={item.review}>{sheetButton(item.review)}</Evidence>;
          const { change } = item;
          return <Pressable accessibilityRole="button" accessibilityHint="定位到成片对应位置" style={ui.message}
            disabled={busy} onPress={() => jump(change.start)}>
            <Text style={ui.text}>{kinds[change.type]} · {change.name}</Text>
            <Text style={ui.mono}>{change.track}  {timecode(change.start, p.timeline.fps)} — {timecode(change.end, p.timeline.fps)}</Text>
          </Pressable>;
        }}
        ListEmptyComponent={<View style={ui.pad}><Text style={ui.small}>
          {empty[section]}
        </Text></View>}
        ListFooterComponent={more && <Button onPress={() => run(() => session.library.more(more))}>加载更多</Button>}/>
      {section === "对话" && !atEnd && <View style={styles.latest}>
        <IconButton icon={ArrowDown} label="回到最新消息" onPress={latest}/>
      </View>}
    </View>
    {section === "对话" && conversation.turn && (!terminal(conversation.turn.status) || conversation.turn.error) && <View style={[ui.message, ui.row]}>
      <Status value={conversation.turn.status}/>
      <Text numberOfLines={1} style={[ui.small, ui.grow]}>{conversation.turn.error || (conversation.turn.mode === "plan" ? "方案" : "剪辑")}</Text>
    </View>}
    {operator && online && <Composer visible={section === "对话"} p={p} session={session} turn={conversation.turn} run={run} transfer={transfer} busy={busy}/>}
  </>;
}

const styles = StyleSheet.create({
  bubble: { alignSelf: "flex-end", marginRight: 16, marginVertical: 10, maxWidth: "85%", backgroundColor: theme.raised,
    borderRadius: 19, borderBottomRightRadius: 6, paddingHorizontal: 15, paddingVertical: 10 },
  tool: { paddingVertical: 0 },
  trace: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 46 },
  latest: { position: "absolute", alignSelf: "center", bottom: 8, borderRadius: 24, backgroundColor: theme.raised },
  viewOption: { minHeight: 48, justifyContent: "center" },
  viewText: { color: theme.secondary, fontSize: 14, paddingVertical: 6, paddingHorizontal: 10, borderRadius: 10, overflow: "hidden" },
  currentView: { color: theme.accent, backgroundColor: theme.selected },
  decision: { gap: 8 },
});
